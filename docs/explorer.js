// SPDX-License-Identifier: GPL-2.0-or-later
//
// The file explorer: the unit's folders as a tree on the left, the folder in view as a table in
// the middle, and the chosen file on the right, with a preview once it is read. Above them, where
// the folder is and what can be done there: upload, new folder, download, remove; the same are on
// a right click, with copy, cut and paste between the unit's folders. Several entries can be
// chosen at once, and a folder or several entries download as one zip. Files dropped on the table go into the folder in view; dropped on a folder, into
// that one.
//
// The unit does one thing at a time, so everything asked of it waits its turn in one line. The
// parts are drawn apart, so that a sound playing in the preview is not cut off by a redraw.

import { h } from './dom.js';
import { ROOT, mtpDate } from './mtp.js';
import { fileSize, fileDate, fileType, extension, sorted } from './browse.js';
import { parseAiff, parseWav, toWav, peaks } from './audio.js';
import { zip } from './fwzip.js';

const AUTO = 8 << 20;               // a larger file is read for its preview only when asked
const TEXT = 32 << 10;              // the most of a text file the preview shows

const problem = (e) => (e && e.message ? e.message : String(e));

const ICONS = {
	folder: '<path d="M2 5.2A1.2 1.2 0 0 1 3.2 4h3.3L8 5.8h4.8A1.2 1.2 0 0 1 14 7v4.8a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8z"/>',
	file: '<path d="M4 2.5h5l3 3v8H4zM9 2.5v3h3"/>',
	sound: '<path d="M2.5 6.5v3M5 4.5v7M7.5 2.5v11M10 5v6M12.5 6.5v3"/>',
};
function icon(kind) {
	const box = h('span.icon.' + kind, { 'aria-hidden': 'true' });
	box.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16">' + ICONS[kind] + '</svg>';
	return box;
}
const SOUND = { aif: 1, aiff: 1, aifc: 1, wav: 1, mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac' };
const IMAGE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp',
	svg: 'image/svg+xml' };              // drawn as an image, so nothing in it runs
const iconOf = (e) => (e.folder ? 'folder' : SOUND[extension(e.name)] ? 'sound' : 'file');

// A question in a dialog. Resolves true, or the text typed when `input` is given; null when called off.
function ask({ title, text, ok, input, danger }) {
	const field = input === undefined ? null :
		h('input', { type: 'text', value: input, maxlength: 200, required: true, 'aria-label': title });
	const box = h('dialog.ask', h('form', { method: 'dialog' }, h('h2', title), text ? h('p', text) : null, field,
		h('div.actions', h('button.go' + (danger ? '.danger' : '.amber'), { value: 'ok' }, ok),
			h('button.alt', { value: 'cancel', formnovalidate: true }, 'Cancel'))));
	document.body.append(box);
	box.showModal();
	if (field)
		field.select();
	return new Promise((resolve) => box.addEventListener('close', () => {
		box.remove();
		resolve(box.returnValue === 'ok' ? (field ? field.value.trim() : true) : null);
	}));
}

// A menu at the pointer: [label, action] items, null for a rule between them, an item with no
// action shown but not pressable. It goes at the next press, key or scroll anywhere.
function menu(x, y, items) {
	const box = h('div.menu', { role: 'menu' }, items.map((item) => (item ?
		h('button', { type: 'button', role: 'menuitem', disabled: !item[1], onclick: () => {
			shut();
			item[1]();
		} }, item[0]) : h('hr'))));
	const away = (e) => {
		if (!box.contains(e.target))
			shut();
	};
	function shut() {
		box.remove();
		for (const kind of ['pointerdown', 'wheel', 'contextmenu'])
			window.removeEventListener(kind, away, true);
		window.removeEventListener('blur', shut);
	}
	box.addEventListener('keydown', (e) => {
		const live = [...box.querySelectorAll('button:not(:disabled)')];
		const at = live.indexOf(document.activeElement);
		if (e.key === 'Escape' || e.key === 'Tab')
			shut();
		else if (e.key === 'ArrowDown' && live.length)
			live[(at + 1) % live.length].focus();
		else if (e.key === 'ArrowUp' && live.length)
			live[(at + live.length - 1) % live.length].focus();
		else
			return;
		e.preventDefault();
	});
	document.body.append(box);
	box.style.left = Math.max(4, Math.min(x, window.innerWidth - box.offsetWidth - 4)) + 'px';
	box.style.top = Math.max(4, Math.min(y, window.innerHeight - box.offsetHeight - 4)) + 'px';
	for (const kind of ['pointerdown', 'wheel', 'contextmenu'])
		window.addEventListener(kind, away, true);
	window.addEventListener('blur', shut);
	const first = box.querySelector('button:not(:disabled)');
	if (first)
		first.focus();
}

// ---- the preview of a file's bytes ----

function looksLikeText(bytes) {
	const head = bytes.subarray(0, 4096);
	if (head.some((b) => b === 0 || (b < 9) || (b > 13 && b < 32 && b !== 27)))
		return false;
	try {
		new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, head.length - 4 > 0 ? head.length - 4 : head.length));
		return true;
	} catch (e) {
		return false;
	}
}

function hexDump(bytes) {
	const rows = [];
	for (let at = 0; at < Math.min(bytes.length, 256); at += 16) {
		const row = [...bytes.subarray(at, at + 16)];
		rows.push(at.toString(16).padStart(4, '0') + '  ' + row.map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47) +
			'  ' + row.map((b) => (b >= 0x20 && b < 0x7F ? String.fromCharCode(b) : '.')).join(''));
	}
	return rows.join('\n');
}

function waveform(sound) {
	const w = 520, ht = 120, p = peaks(sound, w / 2);
	const c = h('canvas.wave', { width: w, height: ht, role: 'img', 'aria-label': 'The sound’s waveform' });
	const g = c.getContext('2d');
	g.fillStyle = '#a14a0d';
	p.forEach((v, k) => {
		const bar = Math.max(1, v * (ht - 4));
		g.fillRect(k * 2, (ht - bar) / 2, 1.4, bar);
	});
	return c;
}

// What the preview shows of a file, and the facts it found: [nodes, [[label, value]]]. A URL made
// for it goes in `urls`, for the caller to let go of.
function preview(entry, bytes, urls) {
	const ext = extension(entry.name);
	const url = (data, type) => {
		const u = URL.createObjectURL(new Blob([data], { type }));
		urls.push(u);
		return u;
	};
	const head = String.fromCharCode(...bytes.subarray(0, 4));
	const sound = head === 'FORM' ? parseAiff(bytes) : head === 'RIFF' ? parseWav(bytes) : null;
	if (sound) {
		const secs = sound.frames / sound.rate;
		return [[waveform(sound), h('audio', { controls: true, src: url(sound.big || head === 'FORM' ? toWav(sound) : bytes, 'audio/wav') })],
			[['Length', secs < 10 ? secs.toFixed(2) + ' s' : Math.floor(secs / 60) + ':' + String(Math.floor(secs % 60)).padStart(2, '0')],
				['Sound', (sound.channels === 1 ? 'mono' : sound.channels === 2 ? 'stereo' : sound.channels + ' channels') + ', ' +
					(sound.rate / 1000) + ' kHz, ' + sound.bits + '-bit' + (sound.float ? ' float' : '')]]];
	}
	if (typeof SOUND[ext] === 'string')
		return [[h('audio', { controls: true, src: url(bytes, SOUND[ext]) })], []];
	if (IMAGE[ext])
		return [[h('img', { src: url(bytes, IMAGE[ext]), alt: entry.name })], []];
	if (looksLikeText(bytes)) {
		const text = new TextDecoder().decode(bytes.subarray(0, TEXT));
		return [[h('pre', text), bytes.length > TEXT ? h('p.note', 'The first ' + fileSize(TEXT) + '.') : null], []];
	}
	return [[h('pre.hex', hexDump(bytes)), bytes.length > 256 ? h('p.note', 'The first 256 bytes.') : null], []];
}

// ---- the explorer ----

export class Explorer {
	// session is an open browse.js Session; name is what to call the unit; onClose ends the visit.
	constructor(session, { name, log = () => {}, onClose }) {
		Object.assign(this, { s: session, name, log, onClose });
		this.picked = new Set();        // the handles of the chosen entries of the folder in view
		this.anchor = null;             // where a shift-click's run starts
		this.into = ROOT;               // the folder the file picker uploads to
		this.clip = null;               // what was copied or cut: { entries, from, cut }
		this.open = new Set([ROOT]);    // the folders the tree shows the insides of
		this.sort = { key: 'name', dir: 1 };
		this.busy = null;               // { text, done, total } while the unit is at work
		this.note = '';                 // what went wrong last
		this.chain = Promise.resolve();
		this.urls = [];
		this.shown = '';
		this.marked = null;

		this.bar = h('div.bar');
		this.tree = h('nav.tree', { 'aria-label': 'Folders' });
		this.tree.addEventListener('contextmenu', (e) => this.treeMenu(e));
		this.list = h('div.list', { onclick: (e) => this.clicked(e), onkeydown: (e) => this.keyed(e),
			oncontextmenu: (e) => this.listMenu(e) });
		this.view = h('aside.view', { 'aria-label': 'Preview' });
		this.foot = h('div.foot', { 'aria-live': 'polite' });
		this.picker = h('input', { type: 'file', multiple: true, hidden: true, onchange: (e) => {
			this.upload([...e.target.files], this.into);
			e.target.value = '';
		} });
		this.el = h('div.explorer', this.bar, h('div.panes', this.tree, this.list, this.view), this.foot, this.picker);

		const files = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
		this.el.addEventListener('dragover', (e) => {
			if (!files(e))
				return;
			e.preventDefault();
			const to = this.s.readOnly ? null : this.target(e);
			this.mark(to && to.el);
			e.dataTransfer.dropEffect = to ? 'copy' : 'none';
		});
		this.el.addEventListener('dragleave', (e) => {
			if (!this.el.contains(e.relatedTarget))
				this.mark(null);
		});
		this.el.addEventListener('drop', (e) => {
			if (!files(e))
				return;
			e.preventDefault();
			const to = this.s.readOnly ? null : this.target(e);
			this.mark(null);
			if (!to)
				return;
			const items = [...e.dataTransfer.items].filter((i) => i.kind === 'file');
			const plain = items.filter((i) => !(i.webkitGetAsEntry && (i.webkitGetAsEntry() || {}).isDirectory));
			this.upload(plain.map((i) => i.getAsFile()).filter(Boolean), to.handle,
				plain.length < items.length ? 'Folders are not uploaded, only files.' : '');
		});
		this.draw();
		this.drawView();
	}

	// Where a drop would go: a folder under the pointer, or the folder in view.
	target(e) {
		const on = e.target.closest('[data-drop]');
		if (on && this.el.contains(on))
			return { el: on, handle: Number(on.dataset.drop) };
		return e.target.closest('.list') ? { el: this.list, handle: this.s.here } : null;
	}
	mark(el) {
		if (this.marked && this.marked !== el)
			this.marked.classList.remove('drop');
		if (el)
			el.classList.add('drop');
		this.marked = el;
	}

	// Put one piece of work in the line for the unit. What it throws is said under the panes.
	run(text, work) {
		const job = this.chain.then(async () => {
			this.busy = { text, done: 0, total: 0 };
			this.note = '';
			this.drawBar();
			this.drawFoot();
			try {
				await work((done, total) => {
					const b = this.busy;
					const show = done === total || !b.total || Math.floor(100 * done / total) !== Math.floor(100 * b.done / b.total);
					Object.assign(b, { done, total });
					if (show)
						this.drawFoot();
				});
			} catch (e) {
				this.note = problem(e);
				this.log('MTP: ' + this.note);
			}
			this.busy = null;
			// The choice is kept by handle, for as long as the folder in view still lists it.
			this.picked = new Set(this.chosen().map((e) => e.handle));
			this.draw();
			this.drawView();
		});
		this.chain = job;
		return job;
	}

	say(text, to = this.busy) {
		Object.assign(to, { text, done: 0, total: 0 });
		this.drawFoot();
	}

	// ---- what can be asked ----

	// The entries of the folder in view, as the table orders them; those chosen; the only one chosen.
	rows() {
		return sorted(this.s.entries, this.sort.key, this.sort.dir);
	}
	chosen() {
		return this.rows().filter((e) => this.picked.has(e.handle));
	}
	get sel() {
		const all = this.chosen();
		return all.length === 1 ? all[0] : null;
	}

	go(path) {
		for (const p of path)
			this.open.add(p.handle);
		return this.run('Reading ' + (path.length ? path[path.length - 1].name : this.name), async (step) => {
			await this.s.goTo(path, step);
			this.picked = new Set();
			this.anchor = null;
		});
	}

	toggle(handle, name) {
		if (this.open.delete(handle))
			return this.drawTree();
		this.open.add(handle);
		if (this.s.lists.has(handle))
			return this.drawTree();
		this.run('Reading ' + name, (step) => this.s.list(handle, step));
	}

	// Choose these entries and no others.
	select(entries) {
		this.picked = new Set(entries.map((e) => e.handle));
		for (const row of this.list.querySelectorAll('tr[data-handle]'))
			row.setAttribute('aria-selected', String(this.picked.has(Number(row.dataset.handle))));
		this.drawBar();
		this.drawFoot();
		this.drawView();
		const one = this.sel;
		if (one && !one.folder && one.size <= AUTO)
			this.load(one);
	}

	// Read a file for its preview, unless the choice has moved on by its turn.
	load(entry) {
		if (this.s.cached(entry.handle))
			return;
		this.run('Reading ' + entry.name, async (step) => {
			const one = this.sel;
			if (one && one.handle === entry.handle)
				await this.s.read(entry, step);
		});
	}

	activate(entry) {
		if (entry.folder)
			this.go(this.s.path.concat({ handle: entry.handle, name: entry.name }));
		else
			this.download([entry]);
	}

	save(bytes, name) {
		const url = URL.createObjectURL(new Blob([bytes]));
		h('a', { href: url, download: name }).click();
		setTimeout(() => URL.revokeObjectURL(url), 60000);
		this.log('MTP: saved ' + name + ', ' + bytes.length + ' bytes.');
	}

	// One file downloads as itself; a folder, or several entries, as one zip.
	download(entries, zipName = '') {
		if (!entries.length)
			return;
		if (entries.length === 1 && !entries[0].folder && !zipName)
			return this.run('Reading ' + entries[0].name, async (step) =>
				this.save(await this.s.read(entries[0], step), entries[0].name));
		const name = (zipName || (entries.length === 1 ? entries[0].name : this.name + ' files')) + '.zip';
		this.run('Reading for ' + name, async (step) => {
			const all = await this.s.gather(entries, (path) => this.say('Reading ' + path), step);
			this.say('Making ' + name);
			this.save(await zip(all), name);
		});
	}

	async remove(entries) {
		if (this.busy || this.s.readOnly || !entries.length)
			return;
		const here = this.s.here, one = entries.length === 1 ? entries[0] : null;
		if (!await ask({ title: 'Remove ' + (one ? one.name : entries.length + ' items') + '?', ok: 'Remove', danger: true,
			text: (one ? (one.folder ? 'The folder is' : 'The file is') : 'They are') + ' removed from ' + this.name +
				'. This cannot be undone.' }))
			return;
		this.run('Removing', async () => {
			for (const entry of entries) {
				this.say('Removing ' + entry.name);
				await this.s.remove(here, entry);
				this.log('MTP: removed ' + entry.name + '.');
			}
		});
	}

	async newFolder(parent = this.s.here) {
		if (this.busy || this.s.readOnly)
			return;
		const name = await ask({ title: 'New folder', ok: 'Make the folder', input: 'new folder' });
		if (!name)
			return;
		this.run('Making ' + name, async () => {
			await this.s.makeFolder(parent, name);
			this.log('MTP: made the folder ' + name + '.');
			if (parent === this.s.here)
				this.picked = new Set(this.s.entries.filter((e) => e.name === name).map((e) => e.handle));
		});
	}

	// Copy and cut only note what was chosen; paste does the work.
	copy(entries, cut = false) {
		if (!entries.length)
			return;
		this.clip = { entries, from: this.s.here, cut };
		this.drawList();
		this.drawFoot();
	}

	// Paste into a folder, given with the handles of the path to it.
	paste(to = this.s.here, toPath = this.s.path.map((p) => p.handle)) {
		const clip = this.clip;
		if (!clip || this.busy || this.s.readOnly)
			return;
		this.run(clip.cut ? 'Moving' : 'Copying', async (step) => {
			const say = (text) => this.say(text);
			if (clip.cut) {
				this.clip = null;
				await this.s.move(clip.entries, clip.from, to, toPath, say, step);
			} else {
				await this.s.copy(clip.entries, to, toPath, say, step);
			}
			this.log('MTP: ' + (clip.cut ? 'moved ' : 'copied ') + clip.entries.map((e) => e.name).join(', ') + '.');
		});
	}

	// Ask for files to send into a folder.
	choose(parent = this.s.here) {
		this.into = parent;
		this.picker.click();
	}

	// Send files into a folder, one after another, asking before one takes another's place.
	upload(files, parent, aside = '') {
		if (!files.length) {
			this.note = aside;
			return this.drawFoot();
		}
		this.run('Uploading', async (step) => {
			for (const [k, file] of files.entries()) {
				this.say('Uploading ' + file.name + (files.length > 1 ? ' (' + (k + 1) + ' of ' + files.length + ')' : ''));
				const there = (await this.s.list(parent)).find((e) => e.name === file.name);
				if (there && !there.folder && !await ask({ title: 'Replace ' + file.name + '?', ok: 'Replace', danger: true,
					text: 'A file of that name is already in that folder on ' + this.name + '. It is removed first.' }))
					continue;
				const bytes = new Uint8Array(await file.arrayBuffer());
				await this.s.upload(parent, file.name, bytes, mtpDate(new Date(file.lastModified || Date.now())), step, true);
				this.log('MTP: sent ' + file.name + ', ' + bytes.length + ' bytes.');
			}
			if (aside)
				throw new Error(aside);
		});
	}

	refresh() {
		const here = this.s.here;
		this.run('Reading the folder', (step) => this.s.list(here, step, true));
	}

	// ---- the table's pointer and keys ----

	entryOf(row) {
		return row ? this.s.entries.find((e) => e.handle === Number(row.dataset.handle)) : null;
	}
	// The run of rows from the anchor to an entry, for a shift-click.
	span(entry) {
		const rows = this.rows();
		const from = rows.findIndex((e) => e.handle === this.anchor), to = rows.indexOf(entry);
		return from < 0 ? [entry] : rows.slice(Math.min(from, to), Math.max(from, to) + 1);
	}
	clicked(e) {
		if (e.target.closest('th'))
			return;
		const entry = this.entryOf(e.target.closest('tr[data-handle]'));
		if (!entry) {
			this.anchor = null;
			return this.select([]);
		}
		if (e.shiftKey)
			return this.select(this.span(entry));
		this.anchor = entry.handle;
		if (e.metaKey || e.ctrlKey)
			return this.select(this.picked.has(entry.handle) ? this.chosen().filter((c) => c !== entry) :
				this.chosen().concat(entry));
		if (this.picked.size !== 1 || !this.picked.has(entry.handle))
			this.select([entry]);
		if (e.detail === 2)
			this.activate(entry);
	}
	keyed(e) {
		const combo = (e.metaKey || e.ctrlKey) && { a: () => this.select(this.rows()), c: () => this.copy(this.chosen()),
			x: () => this.s.readOnly || this.copy(this.chosen(), true), v: () => this.paste() }[e.key.toLowerCase()];
		if (combo) {
			e.preventDefault();
			return combo();
		}
		const row = e.target.closest('tr[data-handle]');
		if (!row)
			return;
		const entry = this.entryOf(row);
		const next = { ArrowDown: row.nextElementSibling, ArrowUp: row.previousElementSibling }[e.key];
		if (next) {
			next.focus();
			if (e.shiftKey) {
				this.select(this.span(this.entryOf(next)));
			} else {
				this.anchor = Number(next.dataset.handle);
				this.select([this.entryOf(next)]);
			}
		} else if (e.key === 'Enter') {
			this.activate(entry);
		} else if (e.key === ' ') {
			this.anchor = entry.handle;
			this.select([entry]);
		} else if (e.key === 'Delete' || e.key === 'Backspace') {
			this.remove(this.chosen());
		} else {
			return;
		}
		e.preventDefault();
	}

	// A right click on the table: on an entry, what can be done with the choice; then the folder's own.
	listMenu(e) {
		e.preventDefault();
		const entry = this.entryOf(e.target.closest('tr[data-handle]'));
		if (!entry) {
			this.select([]);
		} else if (!this.picked.has(entry.handle)) {
			this.anchor = entry.handle;
			this.select([entry]);
		}
		const all = this.chosen(), one = this.sel;
		const locked = !!this.busy || this.s.readOnly;
		const whole = all.length > 1 || (one && one.folder);
		const canPaste = !!this.clip && !locked;
		menu(e.clientX, e.clientY, [
			...(one && one.folder ? [['Open', () => this.activate(one)]] : []),
			...(all.length ? [[whole ? 'Download as a zip' : 'Download', () => this.download(all)],
				[all.length > 1 ? 'Remove ' + all.length + ' items' : 'Remove', locked ? null : () => this.remove(all)], null,
				['Copy', () => this.copy(all)], ['Cut', this.s.readOnly ? null : () => this.copy(all, true)]] : []),
			...(one && one.folder ? [['Paste into ' + one.name, canPaste ? () => this.paste(one.handle,
				this.s.path.map((p) => p.handle).concat(one.handle)) : null]] : []),
			['Paste here', canPaste ? () => this.paste() : null],
			null,
			...(one && one.folder ? [['Upload into ' + one.name, locked ? null : () => this.choose(one.handle)]] : []),
			['Upload here', locked ? null : () => this.choose()],
			['New folder', locked ? null : () => this.newFolder()],
			null,
			['Select all', this.s.entries.length ? () => this.select(this.rows()) : null],
			['Refresh', this.busy ? null : () => this.refresh()]]);
	}

	// A right click on a folder of the tree.
	treeMenu(e) {
		const node = e.target.closest('.node');
		if (!node)
			return;
		e.preventDefault();
		const handle = Number(node.dataset.drop), path = this.paths.get(handle) || [];
		const name = path.length ? path[path.length - 1].name : this.name;
		const locked = !!this.busy || this.s.readOnly;
		menu(e.clientX, e.clientY, [
			['Open', () => this.go(path)],
			['Download as a zip', () => this.run('Reading ' + name, async () => {
				const inside = await this.s.list(handle);
				this.download(handle === ROOT ? inside : [{ handle, name, folder: true }], handle === ROOT ? name : '');
			})],
			null,
			['Paste into ' + name, this.clip && !locked ? () => this.paste(handle, path.map((p) => p.handle)) : null],
			['Upload into ' + name, locked ? null : () => this.choose(handle)],
			['New folder in ' + name, locked ? null : () => this.newFolder(handle)]]);
	}

	// ---- drawing ----

	draw() {
		this.drawBar();
		this.drawTree();
		this.drawList();
		this.drawFoot();
	}

	drawBar() {
		const { s } = this;
		const all = this.chosen();
		const busy = !!this.busy, locked = busy || s.readOnly;
		const tool = (text, onclick, disabled, cls = 'alt') =>
			h('button.' + cls + '.small', { type: 'button', onclick, disabled: !!disabled }, text);
		const crumb = (text, depth) => (depth === s.path.length ? h('b', { 'aria-current': 'page' }, text) :
			h('button.text', { type: 'button', onclick: () => this.go(s.path.slice(0, depth)) }, text));
		this.bar.replaceChildren(
			h('nav.crumbs', { 'aria-label': 'Folder' }, crumb(this.name, 0),
				s.path.flatMap((p, k) => [h('span', { 'aria-hidden': 'true' }, '/'), crumb(p.name, k + 1)])),
			h('div.tools',
				tool('Upload', () => this.choose(), locked, 'go.amber'),
				tool('New folder', () => this.newFolder(), locked),
				tool('Download', () => this.download(all), !all.length),
				tool('Remove', () => this.remove(all), !all.length || locked),
				tool('Refresh', () => this.refresh(), busy),
				tool('Disconnect', () => this.onClose(), busy)));
	}

	drawTree() {
		const { s } = this;
		this.paths = new Map();         // a folder's handle -> the path to it
		const node = (handle, name, path) => {
			this.paths.set(handle, path);
			const inside = s.lists.get(handle);
			const folders = inside ? inside.filter((e) => e.folder) : null;
			const open = this.open.has(handle);
			const caret = folders && !folders.length ? h('span.caret') :
				h('button.caret', { type: 'button', 'aria-expanded': String(open), 'aria-label': (open ? 'Close ' : 'Open ') + name,
					onclick: () => this.toggle(handle, name) }, open ? '▾' : '▸');
			return h('li', h('div.node' + (handle === s.here ? '.on' : ''), { 'data-drop': handle }, caret,
				h('button.label', { type: 'button', onclick: () => this.go(path), 'aria-current': handle === s.here ? 'true' : null },
					icon('folder'), h('span', name))),
				open && folders && folders.length ? h('ul', folders.map((f) =>
					node(f.handle, f.name, path.concat({ handle: f.handle, name: f.name })))) : null);
		};
		this.tree.replaceChildren(h('ul', node(ROOT, this.name, [])));
	}

	drawList() {
		const { s, sort } = this;
		const held = this.list.contains(document.activeElement);
		const head = (key, text, cls) => h('th' + (cls || ''), { 'aria-sort': sort.key === key ? (sort.dir > 0 ? 'ascending' : 'descending') : null },
			h('button', { type: 'button', onclick: () => {
				this.sort = { key, dir: sort.key === key ? -sort.dir : 1 };
				this.drawList();
			} }, text + (sort.key === key ? (sort.dir > 0 ? ' ▴' : ' ▾') : '')));
		const cut = this.clip && this.clip.cut ? this.clip.entries.map((c) => c.handle) : [];
		const row = (e) => h('tr' + (cut.includes(e.handle) ? '.cut' : ''), { 'data-handle': e.handle, 'data-drop': e.folder ? e.handle : null, tabindex: 0,
			'aria-selected': String(this.picked.has(e.handle)) },
			h('td.name', icon(iconOf(e)), h('span', e.name)),
			h('td.num', e.folder ? '' : fileSize(e.size)), h('td.kind', fileType(e)), h('td.num', fileDate(e.modified)));
		const rows = this.rows();
		this.list.replaceChildren(
			h('table', h('thead', h('tr', head('name', 'Name'), head('size', 'Size', '.num'), head('type', 'Type'),
				head('modified', 'Changed', '.num'))), h('tbody', rows.map(row))),
			rows.length ? '' : h('p.empty', 'This folder is empty.' + (s.readOnly ? '' : ' Drop files here to upload them.')));
		if (held) {
			const now = this.list.querySelector('tr[aria-selected="true"]');
			if (now)
				now.focus({ preventScroll: true });
		}
	}

	drawFoot() {
		const { s, sel, busy } = this;
		const n = s.entries.length, all = this.chosen();
		const left = busy ? busy.text + (busy.total ? ', ' + Math.floor(100 * busy.done / busy.total) + '%' : '') :
			sel ? sel.name + (sel.folder ? '' : ', ' + fileSize(sel.size)) :
			all.length ? all.length + ' of ' + n + ' chosen' : n + (n === 1 ? ' item' : ' items');
		this.foot.replaceChildren(
			this.note ? h('p.oops', this.note) : '',
			h('div.state', h('span', left),
				this.clip && !busy ? h('span.clip', this.clip.entries.length + (this.clip.cut ? ' cut' : ' copied') + ', ready to paste') : null,
				busy && busy.total ? h('progress', { value: busy.done, max: busy.total }) : null,
				h('span.space', fileSize(s.space.free) + ' free of ' + fileSize(s.space.total) + (s.readOnly ? ', read-only' : ''))));
	}

	// The right pane: the chosen entry, its facts, and its preview once its bytes are here.
	drawView() {
		const { s, sel } = this;
		const bytes = sel && !sel.folder ? s.cached(sel.handle) : null;
		const waiting = sel && !sel.folder && !bytes && !!this.busy;
		const all = this.chosen();
		const key = sel ? [sel.handle, sel.size, sel.modified, !!bytes, waiting].join() :
			'none ' + s.here + ' ' + s.entries.length + ' ' + all.map((e) => e.handle).join();
		if (key === this.shown)
			return;
		this.shown = key;
		for (const u of this.urls.splice(0))
			URL.revokeObjectURL(u);
		if (all.length > 1) {
			const files = all.filter((e) => !e.folder), folders = all.length - files.length;
			return this.view.replaceChildren(h('h2', all.length + ' items chosen'),
				h('dl', h('dt', 'Files'), h('dd', files.length + (files.length ? ', ' + fileSize(files.reduce((t, e) => t + e.size, 0)) : '')),
					h('dt', 'Folders'), h('dd', String(folders))),
				h('p', h('button.alt.small', { type: 'button', onclick: () => this.download(all) }, 'Download as a zip')));
		}
		if (!sel) {
			const n = s.entries.length;
			return this.view.replaceChildren(h('p.empty', n ? 'Choose a file to see it here.' : 'Nothing is in this folder.'));
		}
		const facts = [['Type', fileType(sel)], sel.folder ? null : ['Size', fileSize(sel.size) +
			(sel.size >= 1024 ? ' (' + sel.size.toLocaleString('en-US') + ' bytes)' : '')],
			fileDate(sel.modified) ? ['Changed', fileDate(sel.modified)] : null];
		let body = [];
		if (bytes) {
			let found;
			try {
				[body, found] = preview(sel, bytes, this.urls);
			} catch (e) {
				[body, found] = [[h('p.note', 'No preview: ' + problem(e))], []];
			}
			facts.push(...found);
		} else if (waiting) {
			body = [h('p.note', 'Reading it for a preview.')];
		} else if (!sel.folder && sel.size > AUTO) {
			body = [h('p', h('button.alt.small', { type: 'button', onclick: () => this.load(sel) }, 'Read it for a preview'))];
		}
		this.view.replaceChildren(
			h('h2', icon(iconOf(sel)), h('span', sel.name)),
			h('div.show', body),
			h('dl', facts.filter(Boolean).flatMap(([k, v]) => [h('dt', k), h('dd', v)])),
			h('p.tools', sel.folder ? h('button.alt.small', { type: 'button', onclick: () => this.activate(sel) }, 'Open') : null,
				h('button.alt.small', { type: 'button', onclick: () => this.download([sel]) },
					sel.folder ? 'Download as a zip' : 'Download')));
	}

	// Let go of what the preview made. The session is the caller's to close.
	async close() {
		await this.chain;
		for (const open of document.querySelectorAll('.menu'))
			open.remove();
		for (const u of this.urls.splice(0))
			URL.revokeObjectURL(u);
		this.el.remove();
	}
}
