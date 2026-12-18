// SPDX-License-Identifier: GPL-2.0-or-later
//
// The unit's volume over MTP, for the file explorer: one open session, the listings read so far,
// the folder in view, and the things done to it. A file is read or sent whole. Removing takes one
// file, or one folder that is empty; a file is replaced only when the caller says so; nothing is
// changed on a read-only store. A copy is read whole from the unit and sent back to its new
// place; a move is a copy, and then the removal of what was copied. The page draws it; the tests run it against the stand-in unit in
// mtpfake.js.

import { Mtp, Failure, ROOT, mtpDate } from './mtp.js';

// The message, over the unit's USB MIDI port, that has its OS open the MTP file transfer screen.
// The unit then leaves USB and comes back as an MTP device.
export const PREPARE = Uint8Array.of(0xF0, 0x00, 0x20, 0x76, 0x21, 0x40, 0x40, 0x00, 0x04, 0x00, 0x01, 0x03, 0xF7);

// 1536 -> "1.5 KB"
export function fileSize(n) {
	if (n < 1024)
		return n + (n === 1 ? ' byte' : ' bytes');
	const units = ['KB', 'MB', 'GB'];
	let k = -1;
	do {
		n /= 1024;
		k++;
	} while (n >= 1024 && k < units.length - 1);
	return n.toFixed(n < 100 ? 1 : 0) + ' ' + units[k];
}

// An MTP date, YYYYMMDDTHHMMSS, as "YYYY-MM-DD HH:MM"; anything else as nothing.
export function fileDate(text) {
	const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)/.exec(text || '');
	return m ? m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] : '';
}

// "kick.AIF" -> "aif"
export function extension(name) {
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

const TYPES = { aif: 'AIFF audio', aiff: 'AIFF audio', aifc: 'AIFF audio', wav: 'WAV audio', mp3: 'MP3 audio',
	json: 'JSON', txt: 'Text', xml: 'XML', png: 'PNG image', jpg: 'JPEG image', jpeg: 'JPEG image' };
export function fileType(entry) {
	if (entry.folder)
		return 'Folder';
	const ext = extension(entry.name);
	return TYPES[ext] || (ext ? ext.toUpperCase() + ' file' : 'File');
}

const byName = (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' });
// Folders first, then by a column: 'name', 'size', 'type' or 'modified'; dir -1 turns it around.
export function sorted(objects, key = 'name', dir = 1) {
	const by = { name: byName, size: (a, b) => a.size - b.size,
		type: (a, b) => fileType(a).localeCompare(fileType(b)),
		modified: (a, b) => a.modified.localeCompare(b.modified) }[key];
	return objects.slice().sort((a, b) => (b.folder - a.folder) || dir * by(a, b) || byName(a, b));
}

// Why a name cannot be given to a new object, or nothing.
export function badName(name) {
	if (!name || name === '.' || name === '..')
		return 'give it a name';
	if (/[\/\\\0]/.test(name))
		return 'a name cannot hold a slash';
	if (name.length > 200)
		return 'that name is too long';
	return '';
}

// A name like `name` that is not among `taken`: "kick.aif", then "kick copy.aif", "kick copy 2.aif".
export function freeName(name, taken) {
	const dot = name.lastIndexOf('.');
	const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
	for (let n = 1, now = name; ; n++, now = stem + ' copy' + (n > 2 ? ' ' + (n - 1) : '') + ext)
		if (!taken.includes(now))
			return now;
}

const KEEP = 64 << 20;              // the bytes of files read, kept for the preview and the download

export class Session {
	constructor(transport) {
		this.t = transport;
		this.mtp = new Mtp(transport);
		this.path = [];                 // the folders entered, outermost first: { handle, name }
		this.lists = new Map();         // a folder's handle, or ROOT -> what it holds
		this.read_ = new Map();         // a file's handle -> its bytes
		this.info = null;               // { manufacturer, model, version }
		this.space = null;              // { access, total, free }
	}

	get here() {
		return this.path.length ? this.path[this.path.length - 1].handle : ROOT;
	}
	get entries() {
		return this.lists.get(this.here) || [];
	}
	get readOnly() {
		return this.space.access !== 0;
	}

	async open(onStep) {
		await this.mtp.drain();
		this.info = await this.mtp.deviceInfo();
		await this.mtp.openSession();
		this.storage = await this.mtp.storage();
		this.space = await this.mtp.storageInfo(this.storage);
		await this.list(ROOT, onStep);
	}

	// What a folder holds: as read before, or read now when it was not, or when `fresh`.
	async list(handle, onStep = null, fresh = false) {
		if (fresh || !this.lists.has(handle))
			this.lists.set(handle, sorted(await this.mtp.list(this.storage, handle, onStep)));
		return this.lists.get(handle);
	}

	// Go to a folder by its path. A listing that fails leaves the browser where it was.
	async goTo(path, onStep) {
		await this.list(path.length ? path[path.length - 1].handle : ROOT, onStep);
		this.path = path.slice();
	}

	enter(entry, onStep) {
		return this.goTo(this.path.concat({ handle: entry.handle, name: entry.name }), onStep);
	}

	cached(handle) {
		return this.read_.get(handle) || null;
	}

	// A file's bytes, read whole. The count is checked against the listing.
	async read(entry, onProgress) {
		if (this.read_.has(entry.handle))
			return this.read_.get(entry.handle);
		this.mtp.onProgress = onProgress ? (what, done, total) => onProgress(done, total) : null;
		let bytes;
		try {
			bytes = await this.mtp.getObject(entry.handle, 'read');
		} finally {
			this.mtp.onProgress = null;
		}
		if (bytes.length !== entry.size)
			throw new Failure(entry.name + ' is listed as ' + entry.size + ' bytes, but ' + bytes.length + ' were read');
		this.read_.set(entry.handle, bytes);
		let kept = 0;
		for (const b of this.read_.values())
			kept += b.length;
		for (const [h, b] of this.read_) {
			if (kept <= KEEP || h === entry.handle)
				break;
			this.read_.delete(h);
			kept -= b.length;
		}
		return bytes;
	}

	// Everything in `entries`, with folders walked through: [path, bytes, date] each, a folder's
	// own entry ending in a slash. say(path) is called as each file's turn comes.
	async gather(entries, say = null, onProgress = null, prefix = '') {
		const out = [];
		for (const e of entries) {
			const path = prefix + e.name;
			if (e.folder) {
				out.push([path + '/', new Uint8Array(0), e.modified]);
				out.push(...await this.gather(await this.list(e.handle), say, onProgress, path + '/'));
			} else {
				if (say)
					say(path);
				out.push([path, await this.read(e, onProgress), e.modified]);
			}
		}
		return out;
	}

	writable() {
		if (this.readOnly)
			throw new Failure('the unit’s volume is read-only: nothing was changed');
	}

	// After a change: the folder as it is now, and the space left.
	async settle(parent) {
		const now = await this.list(parent, null, true);
		this.space = await this.mtp.storageInfo(this.storage);
		return now;
	}

	async makeFolder(parent, name) {
		this.writable();
		if (badName(name))
			throw new Failure(badName(name));
		if ((await this.list(parent)).some((e) => e.name === name))
			throw new Failure(name + ' is already in this folder');
		await this.mtp.makeFolder(this.storage, parent, name, mtpDate(new Date()));
		if (!(await this.settle(parent)).some((e) => e.name === name && e.folder))
			throw new Failure('the unit took the new folder but does not list it');
	}

	// Remove one file, or one folder with nothing in it.
	async remove(parent, entry) {
		this.writable();
		if (entry.folder && (await this.list(entry.handle, null, true)).length)
			throw new Failure(entry.name + ' is not empty. Remove what is in it first.');
		await this.mtp.deleteObject(entry.handle);
		this.lists.delete(entry.handle);
		this.read_.delete(entry.handle);
		if ((await this.settle(parent)).some((e) => e.handle === entry.handle))
			throw new Failure(entry.name + ' is still listed after its removal');
	}

	// Send a file into a folder. One of that name there is removed first, when `replace` says so.
	async upload(parent, name, bytes, modified, onProgress, replace = false) {
		this.writable();
		if (badName(name))
			throw new Failure(badName(name));
		if (!bytes.length)
			throw new Failure(name + ' is empty: nothing was changed');
		if (bytes.length >= 2 ** 32)
			throw new Failure(name + ' is too large for MTP');
		const old = (await this.list(parent, null, true)).filter((e) => e.name === name);
		if (old.some((e) => e.folder))
			throw new Failure(name + ' is a folder on the unit: nothing was changed');
		if (old.length && !replace)
			throw new Failure(name + ' is already in this folder: nothing was changed');
		this.space = await this.mtp.storageInfo(this.storage);
		if (bytes.length > this.space.free + old.reduce((n, e) => n + e.size, 0))
			throw new Failure(name + ' does not fit: ' + fileSize(bytes.length) + ', with ' +
				fileSize(this.space.free) + ' free. Nothing was changed.');
		for (const e of old) {
			await this.mtp.deleteObject(e.handle);
			this.read_.delete(e.handle);
		}
		this.mtp.onProgress = onProgress ? (what, done, total) => onProgress(done, total) : null;
		try {
			await this.mtp.sendFile(this.storage, name, bytes, modified, parent);
		} finally {
			this.mtp.onProgress = null;
			await this.settle(parent).catch(() => {});
		}
		const sent = (this.lists.get(parent) || []).filter((e) => e.name === name);
		if (sent.length !== 1 || sent[0].size !== bytes.length)
			throw new Failure(name + ' was sent, but the unit does not list it at ' + bytes.length + ' bytes');
	}

	// Copy entries into the folder `to`, which lies at the end of the handles `toPath`. All of it
	// is read before any of it is written. A name taken there gets " copy" added.
	async copy(entries, to, toPath = [], say = () => {}, onProgress = null) {
		this.writable();
		if (entries.some((e) => e.folder && toPath.includes(e.handle)))
			throw new Failure('a folder cannot go into itself: nothing was changed');
		const all = await this.gather(entries, (path) => say('Reading ' + path), onProgress);
		const empty = all.find(([path, bytes]) => !path.endsWith('/') && !bytes.length);
		if (empty)
			throw new Failure(empty[0] + ' is empty, which cannot be sent: nothing was changed');
		const size = all.reduce((n, [, bytes]) => n + bytes.length, 0);
		this.space = await this.mtp.storageInfo(this.storage);
		if (size > this.space.free)
			throw new Failure('the copy does not fit: ' + fileSize(size) + ', with ' + fileSize(this.space.free) +
				' free. Nothing was changed.');
		const taken = (await this.list(to, null, true)).map((e) => e.name);
		const tops = new Map();             // an entry's name -> the name its copy gets
		for (const e of entries) {
			tops.set(e.name, freeName(e.name, taken));
			taken.push(tops.get(e.name));
		}
		const made = new Map();             // a folder's path, as copied -> its new handle
		this.mtp.onProgress = onProgress ? (what, done, total) => onProgress(done, total) : null;
		try {
			for (const [path, bytes, date] of all) {
				const parts = path.replace(/\/$/, '').split('/');
				parts[0] = tops.get(parts[0]);
				const name = parts.pop(), parent = parts.length ? made.get(parts.join('/')) : to;
				say('Writing ' + parts.concat(name).join('/'));
				if (!path.endsWith('/')) {
					await this.mtp.sendFile(this.storage, name, bytes, date || mtpDate(new Date()), parent);
					continue;
				}
				let handle = await this.mtp.makeFolder(this.storage, parent, name, date || mtpDate(new Date()));
				if (!handle)
					handle = ((await this.list(parent, null, true)).find((e) => e.name === name && e.folder) || {}).handle;
				if (!handle)
					throw new Failure('the unit took the folder ' + name + ' but does not list it');
				made.set(parts.concat(name).join('/'), handle);
			}
		} finally {
			this.mtp.onProgress = null;
			await this.settle(to).catch(() => {});
		}
		for (const [name, bytes] of all.filter(([path]) => !path.includes('/')))
			if (!(this.lists.get(to) || []).some((e) => e.name === tops.get(name) && e.size === bytes.length))
				throw new Failure(name + ' was sent, but the unit does not list its copy at ' + bytes.length + ' bytes');
	}

	// Remove an entry and, for a folder, all that is in it, innermost first.
	async removeTree(entry) {
		if (entry.folder)
			for (const inside of await this.list(entry.handle, null, true))
				await this.removeTree(inside);
		await this.mtp.deleteObject(entry.handle);
		this.lists.delete(entry.handle);
		this.read_.delete(entry.handle);
	}

	// Move entries from the folder `from` into `to`: copied first, and only then removed.
	async move(entries, from, to, toPath = [], say = () => {}, onProgress = null) {
		if (from === to)
			throw new Failure('that is where ' + (entries.length === 1 ? 'it is' : 'they are') + ' already');
		await this.copy(entries, to, toPath, say, onProgress);
		try {
			for (const e of entries) {
				say('Removing ' + e.name);
				await this.removeTree(e);
			}
		} finally {
			await this.settle(from).catch(() => {});
		}
	}

	// Closing the session has the unit leave file transfer.
	async close() {
		await this.mtp.closeSession().catch(() => {});
		await this.t.close();
	}
}
