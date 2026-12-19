// SPDX-License-Identifier: GPL-2.0-or-later
//
// The page asks for MIDI on its own and watches for the unit's port. With a unit found, the user
// chooses to install waffle-boot, to set developer mode, or to browse the unit's files over MTP. Installing restarts the unit into the
// bootloader's upload screen as a USB disk, and the page makes the firmware.zip to copy there.
// Developer mode is written from the boot menu, which the page restarts the unit into before and
// after. What the page sends and hears is logged in the browser's console; the serial number is
// never shown or logged, and neither is a message that carries it. On localhost, ?demo=NAME stands
// in for a unit without touching real MIDI.

import { parseCarrier, fsnRequest, devRequest, rebootToBootMenu, rebootToUpload, CMD, DEVICE } from './devmode.js';
import { Mtp, putFile, openUnit, findMtpInterface, sha256Hex, mtpDate } from './mtp.js';
import { Session, PREPARE } from './browse.js';
import { Explorer } from './explorer.js';
import { makeAiff } from './audio.js';
import { h, link } from './dom.js';
import { allowed } from './support.js';
import { TE_SYSEX_GREET, decodeTeGreetReply, unitDetailsFromGreet } from './greet.js';
import { FakeUnit } from './mtpfake.js';
import { INSTALLER, RELEASES, latestRelease, commitOf, publishedCopy, identify } from './release.js';
import { firmwareZip, versionLine } from './fwzip.js';

const UNITS = {
	'op-xy': { name: 'OP-XY', boot: 'com', ferret: 'https://bagofwaffles.github.io/ferret/op-xy/', disk: 'OP-XY',
		tfw: ['https://teenage.engineering/_software/op-xy/opxy_content_miikesnow_1_0_0.tfw', 'Download the .tfw'] },
	'op-1-field': { name: 'OP-1 Field', boot: 'com', ferret: 'https://bagofwaffles.github.io/ferret/op-1f/', disk: 'OP-1',
		tfw: ['https://teenage.engineering/_software/op-1/field/op1_field_firmware_1_7_3+1.tfw', 'Download the .tfw'],
		more: ['https://teenage.engineering/downloads/op-1/field', 'pick another from Teenage Engineering’s downloads'] },
};
// Which unit a MIDI port names.
function unitOf(name) {
	if (/op.?1/i.test(name))
		return 'op-1-field';
	if (/op.?xy/i.test(name))
		return 'op-xy';
	return null;
}
// The device byte the unit in hand answers to; an unnamed one is tried as an OP-XY.
const devByte = () => DEVICE[state.unit] || DEVICE['op-xy'];
const isUnit = (p) => /op.?xy|op.?1|teenage/i.test(p.name + ' ' + (p.manufacturer || ''));
// The USB product IDs a unit presents in MTP mode.
const MTP_PIDS = { 0x0021: 'op-xy', 0x0102: 'op-1-field' };
const usbUnit = (d) => MTP_PIDS[d.productId] ||
	unitOf((d.productName || '') + ' ' + (d.manufacturerName || ''));

const hex = (n, w) => (n === undefined || n === null ? '?'.repeat(w) : n.toString(16).padStart(w, '0'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const bytesHex = (b) => Array.from(b, (x) => hex(x, 2)).join(' ');
const bytesText = (b) => Array.from(b, (x) => (x >= 0x20 && x < 0x7F ? String.fromCharCode(x) : '.')).join('');

// ---- the page scaffolding ----

const $ = (id) => document.getElementById(id);

// The log goes to the browser's own console.
function log(text) {
	console.log(new Date().toTimeString().slice(0, 8) + '  ' + text);
}

const art = { svg: {} };
function unitDrawing(unit) {
	const box = h('figure');
	box.innerHTML = art.svg[unit] || '';
	return box;
}

// ---- stand-in states, for localhost ----

const demoDetails = (product, productLabel, version, hwRev) => ({
	product, productLabel, osVersion: version, mode: 'normal', hwRev,
});
const DEMOS = {
	none: { phase: 'no-unit' },
	present: { phase: 'present', unit: 'op-xy', details: demoDetails('OP-XY', 'OP-XY', '1.2.6', '0') },
	field: { phase: 'present', unit: 'op-1-field',
		details: demoDetails('OP-1', 'OP-1 Field', '1.7.6', '0') },
	boot: { phase: 'boot', unit: 'op-xy' },
	'field-boot': { phase: 'boot', unit: 'op-1-field' },
	nomidi: { phase: 'nomidi' },
	files: { phase: 'present', unit: 'op-xy', mode: 'files' },
	mtp: { phase: 'no-unit', mtp: 'op-xy' },
};
const demo = ['localhost', '127.0.0.1'].includes(location.hostname) &&
	DEMOS[new URLSearchParams(location.search).get('demo')];

// ---- MIDI: find the unit, see whether it is in the boot menu, restart it ----

const state = { phase: 'init', unit: null, busy: false, note: '', step: 1, focus: false,
	mode: null,          // what the user chose to do with the unit: 'install' or 'files'
	details: null,       // the unit's greet details: product, OS, mode, hw_rev
	mtp: null,           // a USB/MTP device the browser already lets the page see, and its unit
	flip: false,         // the developer mode key is turned over, showing on and off
	files: { stage: 'idle' },   // the file explorer: { stage, session, explorer, text, asked, notChosen }
	release: null,       // the latest release, once GitHub has answered
	own: false,          // firmware.zip is made from the user's own .ldr, not the release
	zip: {},             // firmware.zip for the upload disk: { url, size, version, text }
	inst: {},            // the installer to copy: { bytes, sha256, title, text, link, bad, looking }
	copy: {} };          // the copy to the unit: { busy, text, done, total, failed, changed, ok }
// Move on to a step, and have the next render put the focus on its heading.
function goStep(n) {
	state.step = n;
	state.focus = true;
	if (n >= 2 && !state.own && !state.inst.bytes && !state.inst.looking)
		findInstaller();
}
let midi = null;         // the MIDIAccess
let scanning = 0;        // guards overlapping scans
const pending = [];      // waiters for a reply of a given command id
const GREET_REPLY = 'greet';

function resolvePending(id, value) {
	for (let i = pending.length - 1; i >= 0; i--)
		if (pending[i].id === id) {
			pending[i].resolve(value);
			pending.splice(i, 1);
		}
}

// Every matching input routes here: log it, and wake any waiter for that reply.
function onMidi(m) {
	if (m.data[0] !== 0xF0)
		return;
	const greet = decodeTeGreetReply(m.data);
	if (greet) {
		log('MIDI in: unit details (serial not shown).');
		resolvePending(GREET_REPLY, greet);
		return;
	}
	// A reply from the unit's OS can carry its serial number, so only its size is logged.
	if (m.data[5] === 0x40) {
		log('MIDI in: a reply from the unit’s OS, ' + m.data.length + ' bytes, not shown.');
		return;
	}
	const p = parseCarrier(m.data);
	log('MIDI in: ' + (p && p.id === CMD.FSN_REPLY ? 'the serial number, not shown' : bytesHex(m.data)) +
		(p ? '  (id ' + hex(p.id, 2) + ', ' + p.payload.length + ' bytes)' : ''));
	if (!p)
		return;
	resolvePending(p.id, p);
}
function expect(id, ms) {
	return new Promise((resolve) => {
		const w = { id, resolve };
		pending.push(w);
		setTimeout(() => {
			const i = pending.indexOf(w);
			if (i >= 0) {
				pending.splice(i, 1);
				resolve(null);
			}
		}, ms);
	});
}
function unitPorts() {
	const list = (map) => [...map.values()].filter(isUnit);
	return { ins: list(midi.inputs), outs: list(midi.outputs) };
}
function send(outs, bytes, what, secret = false) {
	log('MIDI out' + (what ? ' (' + what + ')' : '') + ': ' + (secret ? bytes.length + ' bytes, not shown' : bytesHex(bytes)));
	for (const p of outs)
		p.send(Array.from(bytes));
}

// Look for a unit already presenting an MTP interface over USB. WebUSB only lists devices the
// browser already lets the page use; the Browse files key still asks for one when none is listed.
async function scanUsb() {
	if (demo || !navigator.usb)
		return;
	let found = null;
	try {
		const device = (await navigator.usb.getDevices()).find((d) => findMtpInterface(d));
		if (device)
			found = usbUnit(device) || 'unit';
	} catch {
		// Permission or the USB list may not be ready yet; keep the last state.
	}
	if (found !== state.mtp) {
		state.mtp = found;
		render();
	}
}

async function startMidi() {
	if (!navigator.requestMIDIAccess) {
		state.phase = 'nomidi';
		state.note = 'This browser has no Web MIDI. Use Chrome or Edge on a computer.';
		render();
		return;
	}
	try {
		log('Asking the browser for MIDI with system-exclusive messages.');
		midi = await navigator.requestMIDIAccess({ sysex: true });
	} catch (e) {
		state.phase = 'nomidi';
		state.note = 'MIDI access was declined. Allow it to look for the unit.';
		log('MIDI: ' + (e && e.message ? e.message : e));
		render();
		return;
	}
	midi.onstatechange = (e) => {
		log('MIDI port ' + e.port.state + ': ' + e.port.type + ' "' + e.port.name + '".');
		scan();
	};
	scan();
}

// Look for the unit's port; if it is there, ask whether it is in the boot menu and read its details.
async function scan() {
	if (demo || state.busy)
		return;
	const run = ++scanning;
	const { ins, outs } = unitPorts();
	for (const p of [...midi.inputs.values()])
		p.onmidimessage = isUnit(p) ? onMidi : null;
	await Promise.all(ins.map((p) => p.open().catch(() => {})));

	if (!ins.length || !outs.length) {
		state.phase = 'no-unit';
		state.details = null;
		if (state.step === 1 && state.mode !== 'files')
			state.unit = null;              // the rest keep it: the upload disk and MTP have no MIDI port
		render();
		scanUsb();
		return;
	}
	const named = unitOf(ins.concat(outs).map((p) => p.name).join(' ')) || state.unit;
	if (named !== state.unit)
		state.details = null;
	state.unit = named;
	// The greet gives the unit's product, OS and mode; the serial read is answered only in the
	// boot menu (held mode). Neither is logged with the serial number.
	send(outs, TE_SYSEX_GREET, 'detect unit and OS version');
	send(outs, fsnRequest(0, devByte()), 'read serial number');
	const [greet, got] = await Promise.all([
		expect(GREET_REPLY, 1500),
		expect(CMD.FSN_REPLY, 1500),
	]);
	if (run !== scanning)
		return;                                   // a newer scan took over
	if (greet) {
		const details = unitDetailsFromGreet(greet);
		state.details = details;
		if (greet.fields.product === 'OP-XY')
			state.unit = 'op-xy';
		else if (greet.fields.product === 'OP-1')
			state.unit = 'op-1-field';
		log('Detected ' + details.productLabel + ' OS ' + (details.osVersion || 'unknown') +
			(details.mode ? ', mode ' + details.mode : '') +
			(details.hwRev ? ', hw rev ' + details.hwRev : '') + '.');
	}
	if (got && got.payload.length === 16) {
		state.phase = 'boot';
		log('The unit is in the boot menu (serial number read, 16 bytes, not shown).');
	} else {
		state.phase = 'present';
	}
	if (state.mode === 'files')
		askForFiles();                      // the unit came up in its OS while the page waited for it
	render();
	scanUsb();
}

// The restarts the page can ask for over the unit's USB MIDI port: [what the log calls it, the message].
const RESTART = {
	disk: ['the upload screen as a USB disk', () => rebootToUpload(true, 0, devByte())],
};
// Ask the unit to restart into one of them. The boot menu takes
// this; whether the OS does is what the button is there to find out. Anything the unit answers is
// logged by onMidi.
async function restart(kind) {
	const [how, message] = RESTART[kind];
	const from = state.phase === 'boot' ? 'the boot menu' : 'its OS';
	if (demo) {
		log('Demo: would ask for a restart into ' + how + ' while the unit is in ' + from + '.');
		state.note = 'Demo: nothing was sent.';
		if (kind === 'disk') {
			state.note = '';
			goStep(2);
		}
		render();
		return;
	}
	state.busy = true;
	state.note = '';
	render();
	try {
		const { ins, outs } = unitPorts();
		if (!outs.length)
			throw new Error('the unit’s MIDI port is not here.');
		for (const p of ins)
			p.onmidimessage = onMidi;
		await Promise.all(ins.map((p) => p.open().catch(() => {})));
		log('Restart into ' + how + ' asked while the unit is in ' + from + ', device byte ' + hex(devByte(), 2) + '.');
		send(outs, message(), 'restart into ' + how);
		await wait(500);
		state.note = 'The restart command was sent while the unit was in ' + from + '. If the unit took it, it ' +
			'restarts into ' + how + '. If nothing happens on the unit, it did not take the command.';
		if (kind === 'disk') {
			state.note = '';
			goStep(2);
		}
	} catch (e) {
		log('Restart: ' + (e && e.name ? e.name + ': ' : '') + (e && e.message ? e.message : e));
		state.note = 'The restart command was not sent: ' + (e && e.message ? e.message : e);
	}
	state.busy = false;
	render();
	scan();
}

// The unit's serial number, which only the boot menu gives: 16 bytes, or null.
async function readSerial() {
	const { ins, outs } = unitPorts();
	if (!ins.length || !outs.length)
		return null;
	for (const p of ins)
		p.onmidimessage = onMidi;
	await Promise.all(ins.map((p) => p.open().catch(() => {})));
	send(outs, fsnRequest(0, devByte()), 'read serial number');
	const got = await expect(CMD.FSN_REPLY, 1500);
	return got && got.payload.length === 16 ? got.payload : null;
}

// Turn developer mode on or off. The boot menu takes the change, so the unit is restarted into it
// first when it is not there, and again afterwards so its screen shows the new state.
async function setDev(on) {
	const word = on ? 'on' : 'off';
	if (demo) {
		log('Demo: would turn developer mode ' + word + ' and restart into the boot menu.');
		state.note = 'Demo: nothing was sent.';
		render();
		return;
	}
	state.busy = true;
	state.note = 'Turning developer mode ' + word + '.';
	render();
	try {
		let fsn = await readSerial();
		if (!fsn) {
			const { outs } = unitPorts();
			if (!outs.length)
				throw new Error('the unit’s MIDI port is not here.');
			send(outs, rebootToBootMenu(0, devByte()), 'restart into the boot menu');
			state.note = 'Restarting the unit into its boot menu.';
			render();
			for (const end = Date.now() + 40000; !fsn && Date.now() < end;) {
				await wait(1000);
				fsn = await readSerial();
			}
			if (!fsn)
				throw new Error('the unit did not come back in its boot menu.');
		}
		log('The unit is in the boot menu (serial number read, 16 bytes, not shown).');
		const { outs } = unitPorts();
		send(outs, devRequest(fsn, on, 0, devByte()), 'developer mode ' + word, true);
		await wait(500);
		send(outs, rebootToBootMenu(0, devByte()), 'restart into the boot menu');
		await wait(500);
		state.note = 'Developer mode is ' + word + '. The unit restarts into its boot menu.';
	} catch (e) {
		log('Developer mode: ' + (e && e.message ? e.message : e));
		state.note = 'Developer mode was not changed: ' + (e && e.message ? e.message : e);
	}
	state.busy = false;
	render();
	scan();
}

// ---- the installer: the latest release's, or the user's own file ----

const count = (n) => n.toLocaleString('en-US');

async function findInstaller() {
	const name = INSTALLER;
	state.inst = { looking: true };
	render();
	let rel = null, copy = null;
	try {
		rel = await latestRelease();
		log('The latest waffle-boot release is ' + rel.tag + '.');
	} catch (e) {
		log('Release lookup: ' + (e && e.message ? e.message : e));
	}
	state.release = rel;
	try {
		copy = await publishedCopy(name);
	} catch (e) {
		log('Published installer: ' + (e && e.message ? e.message : e));
	}
	if (state.inst.bytes || state.own)
		return;                                   // the user chose their own file meanwhile
	const want = rel && rel.assets[name];
	if (copy && want && want.sha256 === copy.sha256) {
		state.inst = { bytes: copy.bytes, sha256: copy.sha256, title: name + ' from release ' + rel.tag,
			text: 'Its SHA-256 is the one GitHub lists for the release.' };
	} else {
		state.inst = want ?
			{ text: 'The page could not get ' + name + ' of release ' + rel.tag + ' by itself. Download it, ' +
				'then choose the file.', link: [want.url, 'Download ' + name + ' (' + rel.tag + ')'] } :
			{ text: 'The latest release' + (rel ? ' (' + rel.tag + ')' : '') + ' has no ' + name +
				'. Download one from an earlier waffle-boot release, then choose the file.', link: [RELEASES, 'waffle-boot releases'] };
	}
	await makeZip(async () => {
		return versionLine(rel.tag, ((await commitOf(rel.tag)) || '').slice(0, 8));
	}, (version) => 'The waffle-boot installer (v' + version.split('+')[0] + ')');
	log(state.inst.bytes ? 'Installer: ' + state.inst.title + ', ' + state.inst.bytes.length + ' bytes, sha256 ' +
		state.inst.sha256 + '.' : 'Installer: waffle-boot does not publish one the page can read for the latest release.');
	render();
}

// What the packager names an image of no known release.
const OWN_VERSION = '0.0.1+0@50bc4cef';

// firmware.zip from the installer the page holds. version() gives its version line; label(version)
// is what the page says the zip holds.
async function makeZip(version, label) {
	if (state.zip.url)
		URL.revokeObjectURL(state.zip.url);
	state.zip = {};
	if (!state.inst.bytes) {
		state.zip = { text: state.inst.text || 'The page has no copy of the latest installer, so it cannot make firmware.zip.' };
		return;
	}
	if (state.inst.bad) {
		state.zip = { text: state.inst.text };
		return;
	}
	try {
		version = await version();
		const bytes = await firmwareZip(state.inst.bytes, version);
		state.zip = { url: URL.createObjectURL(new Blob([bytes], { type: 'application/zip' })), size: bytes.length,
			version, label: label(version) };
		log('firmware.zip: ' + bytes.length + ' bytes, version ' + version + ', os.ldr sha256 ' + state.inst.sha256 + '.');
	} catch (e) {
		log('firmware.zip: ' + (e && e.message ? e.message : e));
		state.zip = { text: 'firmware.zip could not be made: ' + (e && e.message ? e.message : e) };
	}
}

// Which image firmware.zip is made from: the latest release's, or a file the user gives.
function setOwn(own) {
	if (state.own === own)
		return;
	state.own = own;
	if (state.zip.url)
		URL.revokeObjectURL(state.zip.url);
	state.inst = {};
	state.zip = own ? { text: 'choose a .ldr file.', label: 'Your own file' } : {};
	if (own)
		render();
	else
		findInstaller();
}
// One choice of several, as a row of buttons: [label, chosen, onclick] each.
const seg = (...options) => h('span.seg', options.map(([label, on, onclick]) =>
	h('button', { type: 'button', 'aria-pressed': on ? 'true' : 'false', onclick }, label)));

async function takeFile(file) {
	const bytes = new Uint8Array(await file.arrayBuffer());
	if (!bytes.length) {
		state.inst = { bad: true, text: file.name + ' is empty.' };
		state.zip = { text: state.inst.text };
		render();
		return;
	}
	const sha256 = await sha256Hex(bytes);
	const id = identify(state.release, sha256);
	state.inst = { bytes, sha256, modified: new Date(file.lastModified),
		title: id ? id.name + ' from release ' + id.tag : file.name + ', your own file',
		text: id ? 'Its SHA-256 is the one GitHub lists for the release.' :
			'This is not a file of the latest release' + (state.release ? ' (' + state.release.tag + ')' : '') +
			'. It is copied as it is.' };
	if (id && id.name !== INSTALLER) {
		state.inst.bad = true;
		state.inst.text = 'This is ' + id.name + ' of release ' + id.tag + ', not the installer. Choose ' + INSTALLER + '.';
	}
	state.copy = {};
	log('Installer: ' + state.inst.title + ', ' + bytes.length + ' bytes, sha256 ' + sha256 + '.');
	await makeZip(async () => (id ? versionLine(id.tag, (await commitOf(id.tag)).slice(0, 8)) : OWN_VERSION),
		(version) => (id ? 'The waffle-boot installer (v' + version.split('+')[0] + ')' : 'Your own file, ' + file.name));
	render();
}
const pick = h('input', { type: 'file', accept: '.ldr', hidden: true, onchange: (e) => {
	if (e.target.files[0])
		takeFile(e.target.files[0]);
	e.target.value = '';
} });

// Copy the installer to the unit as /os.ldr and read it back. On localhost ?demo= copies to a stand-in.
async function copyInstaller(every = false) {
	const { bytes, modified } = state.inst;
	state.copy = { busy: true, text: 'Connecting to the unit' };
	render();
	let unit = null;
	try {
		unit = demo ? new FakeUnit({ files: { 'os.ldr': new Uint8Array(4096) }, delay: 40 }) : await openUnit(navigator.usb, (t) => log('USB: ' + t), every);
		const mtp = new Mtp(unit);
		mtp.onProgress = (what, done, total) => {
			state.copy = { busy: true, text: what === 'upload' ? 'Copying to the unit' : 'Reading it back', done, total };
			render();
		};
		state.copy = { busy: true, text: 'Looking at the unit’s volume' };
		render();
		const r = await putFile(mtp, 'os.ldr', bytes, mtpDate(modified || new Date()), (t) => log('MTP: ' + t));
		state.copy = { ok: true, text: '/os.ldr on the unit is ' + state.inst.title + ': ' + count(r.size) +
			' bytes read back, identical.' };
		state.note = '';
		goStep(4);
	} catch (e) {
		log('MTP: ' + (e && e.name ? e.name + ': ' : '') + (e && e.message ? e.message : e));
		state.copy = { failed: true, changed: !!(e && e.changed), notChosen: !!(e && e.notChosen),
			text: e && e.message ? e.message : String(e) };
	}
	if (unit)
		await unit.close();
	render();
}

function stepCopy(name) {
	const { inst, copy } = state;
	const out = [h('h1', 'Copy the installer'),
		h('p.lead', 'The page copies the installer to ' + name + ' as /os.ldr, replacing the one there, and ' +
			'reads it back to check it.')];
	if (state.unit === 'op-1-field')
		return out.concat(h('div.do.bad', h('p', 'An OP-1 Field needs its volume arranged before the copy, and ' +
			'this page does not do that yet. Use waffle-boot’s tools/mtpcp.py prepare-1f.')));
	if (!navigator.usb && !demo)
		return out.concat(h('div.do.bad', h('p', 'This browser has no WebUSB. Use Chrome or Edge on a computer.')));

	out.push(h('div.do' + (inst.bad ? '.bad' : ''), h('h2', 'The installer'),
		inst.looking ? h('p', 'Looking up the latest release.') : null,
		inst.title ? h('p.big', inst.title) : null,
		inst.bytes ? h('p.sha', count(inst.bytes.length) + ' bytes, SHA-256 ' + inst.sha256) : null,
		inst.text ? h('p', inst.text) : null,
		inst.link ? h('p', link(...inst.link)) : null,
		h('p', h('button.text', { onclick: () => pick.click(), disabled: !!copy.busy },
			inst.bytes ? 'Use your own file instead' : 'Choose a file'))));

	// The MTP device has no MIDI port, so a unit still on MIDI has not switched to file transfer.
	if (!demo && (state.phase === 'boot' || state.phase === 'present'))
		out.push(h('div.do.bad', h('h2', 'Not in file transfer yet'), h('p', name + ' is still showing its MIDI ' +
			'port, so MTP file transfer is not on. On the unit press ', h('kbd', '3. dev menu'), ', then ',
			h('kbd', '2. mtp file transfer (mac)'), '.')));
	if (copy.busy)
		out.push(h('p.note', copy.text + (copy.total ? ', ' + Math.floor(100 * copy.done / copy.total) + '%' : '') + '.'),
			copy.total ? h('progress', { value: copy.done, max: copy.total }) : null);
	if (copy.failed)
		out.push(h('div.do.bad', h('h2', 'Not copied'), h('p', copy.text),
			copy.changed ? h('p', h('b', '/os.ldr on the unit is not a good copy now. Do not write it to the boot ' +
				'partition: copy again first.')) : null));
	out.push(h('div.actions',
		h('button.go.amber', { onclick: () => copyInstaller(), disabled: !inst.bytes || !!inst.bad || !!copy.busy },
			copy.failed ? 'Copy again' : 'Copy to the unit'),
		copy.notChosen ? h('button.text', { onclick: () => copyInstaller(true), disabled: !inst.bytes || !!inst.bad },
			'Show every USB device') : null));
	return out;
}


// ---- the file explorer: the unit's volume over MTP ----

// What the stand-in unit holds: sounds to play, text to read, and bytes that are neither.
function demoTree() {
	const tone = (hz, secs, channels = 1) => makeAiff(channels, 44100, Array.from({ length: Math.floor(44100 * secs) * channels },
		(_, k) => Math.sin(2 * Math.PI * hz * Math.floor(k / channels) / 44100) * Math.exp(-4 * k / channels / 44100 / secs) * 0.9));
	const text = (t) => new TextEncoder().encode(t);
	const noise = (n) => Uint8Array.from({ length: n }, (_, k) => (k * 2654435761) >>> 24);
	return { projects: { 'first light': { 'project.xy': noise(48213), 'notes.txt': text('tempo 92\nkey: d minor\n') },
		'late bus': { 'project.xy': noise(51020) } },
		samples: { drums: { 'kick.aif': tone(55, 0.5), 'snare.aif': tone(180, 0.3), 'hat.aif': tone(6000, 0.12) },
			'field notes.aif': tone(220, 2.5, 2) },
		presets: {}, 'cover.svg': text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><rect width="80" height="40" ' +
			'fill="#ffc93f"/><circle cx="40" cy="20" r="12" fill="#a14a0d"/></svg>\n'),
		'settings.json': text(JSON.stringify({ brightness: 7, metronome: false, swing: 54 }, null, 2) + '\n') };
}

const problem = (e) => (e && e.message ? e.message : String(e));

// Windows needs the WinUSB driver on the unit's USB/MTP interface for WebUSB to see and open it.
const onWindows = /Windows/i.test(navigator.userAgent || '');
function windowsUsbHelp(name) {
	if (!onWindows)
		return null;
	return h('div.do', h('h2', 'On Windows: install the WinUSB driver'),
		h('p', 'Windows does not give WebUSB access to the unit’s USB/MTP device until it has the WinUSB driver. ' +
			'If the unit does not appear in the browser’s USB list, or the page cannot open it, install the driver ' +
			'with ', link('https://zadig.akeo.ie', 'Zadig'), ':'),
		h('ol',
			h('li', 'Quit any file explorer or other app using the unit, then open Zadig and choose ',
				h('b', 'Options → List All Devices'), '.'),
			h('li', 'Pick the ', h('b', name), ' device from the list, set the target driver to ', h('b', 'WinUSB'),
				', and click ', h('b', 'Replace Driver'), ' (or ', h('b', 'Install Driver'), ').'),
			h('li', 'Reconnect the unit, reload this page, and try again.')),
		h('p.note', 'Do this only for the unit’s USB/MTP device. Windows may list it by its unit name or a ' +
			'generic MTP name.'));
}

// The unit's OS opens file transfer when asked over MIDI. The boot menu is sent the same message,
// to see whether it takes it; its own keys open file transfer if it does not.
function askForFiles() {
	const run = state.files;
	if (demo || !midi || run.stage !== 'waiting' || run.asked || !['present', 'boot'].includes(state.phase))
		return;
	log('Asking for MTP file transfer while the unit is in ' + (state.phase === 'boot' ? 'the boot menu' : 'its OS') + '.');
	const { outs } = unitPorts();
	if (!outs.length)
		return;
	send(outs, PREPARE, 'open MTP file transfer');
	run.asked = true;
}

// Bring up file transfer and wait for the unit to come back on USB as an MTP device. One the
// browser already has leave to use is opened by itself; a new one waits for the user to pick it.
async function connectFiles() {
	const run = state.files = { stage: 'waiting', boot: state.phase === 'boot' };
	if (demo && !run.boot)
		return openFiles();
	askForFiles();
	render();
	for (; !demo && state.files === run; await wait(500))
		if ((await navigator.usb.getDevices()).some((d) => findMtpInterface(d)))
			return openFiles();
}

async function openFiles(every = false) {
	if (state.files.stage === 'opening')
		return;
	const run = state.files = { stage: 'opening' };
	render();
	let unit = null;
	try {
		unit = demo ? new FakeUnit({ tree: demoTree(), delay: 15 }) :
			await openUnit(navigator.usb, (t) => log('USB: ' + t), every);
		const session = new Session(unit);
		await session.open();
		log('MTP: ' + session.info.manufacturer + ' ' + session.info.model + ', version ' + session.info.version +
			', ' + session.space.free + ' bytes free of ' + session.space.total + '.');
		if (state.files !== run)
			return session.close();                 // the user left meanwhile
		const explorer = new Explorer(session, { name: state.unit ? UNITS[state.unit].name : session.info.model,
			log, onClose: startOver });      // disconnecting leads back to the first screen
		state.files = { stage: 'open', session, explorer };
	} catch (e) {
		log('MTP: ' + problem(e));
		if (unit)
			await unit.close();
		if (state.files === run)
			state.files = { stage: 'failed', text: problem(e), notChosen: !!(e && e.notChosen) };
	}
	render();
}

// End the session, which has the unit leave file transfer.
async function closeFiles() {
	const { session, explorer } = state.files;
	state.files = { stage: 'idle' };
	if (explorer)
		await explorer.close();
	if (session)
		await session.close().catch(() => {});
}

function filesView(name) {
	const f = state.files;
	if (f.stage === 'open')
		return [f.explorer.el];
	const out = [h('h1', 'Browse files')];
	if (!navigator.usb && !demo)
		return out.concat(h('div.do.bad', h('p', 'This browser has no WebUSB. Use Chrome or Edge on a computer.')));

	if (f.stage === 'idle')
		out.push(h('p.lead', 'The page asks ' + name + ' to open MTP file transfer, then shows what is on it: ' +
				'look through its folders, preview and download files, upload new ones, make folders and remove things.'),
			h('div.actions', h('button.go.amber', { onclick: connectFiles }, 'Connect')));
	else if (f.stage === 'waiting')
		out.push(h('p.status', h('span.dot', { 'aria-hidden': 'true' }), f.asked ?
				'Asked ' + name + ' to open MTP file transfer.' : 'Waiting for ' + name + ' to show MTP file transfer.'),
			f.boot ? h('div.do', h('h2', 'If the unit’s screen does not change'), h('p', name + ' is in its boot menu, ' +
					'which may not take that message. Its own keys open file transfer: press ', h('kbd', '3. dev menu'),
					', then ', h('kbd', '2. mtp file transfer (mac)'), '.')) :
				f.asked ? null : h('p.lead', 'Plug it in over USB and turn it on, or put it on its MTP file transfer screen.'),
			h('p.lead', 'When its screen shows file transfer, choose it in the browser’s list.'),
			h('div.actions', h('button.go.amber', { onclick: () => openFiles() }, 'Choose the unit')));
	else if (f.stage === 'opening')
		out.push(h('p.status', h('span.dot', { 'aria-hidden': 'true' }), 'Reading the unit’s volume.'));
	else if (f.stage === 'failed') {
		out.push(h('div.do.bad', h('h2', 'Not connected'), h('p', f.text)),
			h('div.actions',
				f.notChosen ? h('button.go.amber', { onclick: () => openFiles() }, 'Choose the unit') :
					h('button.go.amber', { onclick: connectFiles }, 'Try again'),
				f.notChosen ? h('button.text', { onclick: () => openFiles(true) }, 'Show every USB device') : null),
			windowsUsbHelp(name));
	}
	return out;
}

// Back to the first screen, as if the page had just been opened: nothing chosen, nothing made.
async function startOver() {
	await closeFiles();
	if (state.zip.url)
		URL.revokeObjectURL(state.zip.url);
	Object.assign(state, { step: 1, mode: null, flip: false, note: '', own: false, zip: {}, inst: {}, copy: {},
		focus: true });
	render();
	scan();
}

// ---- rendering ----

// The things to do with a unit, drawn as keys: a line glyph, a name, and what it does.
const GLYPH = {
	// A chip with an arrow going into it: writing the bootloader onto the unit.
	install: '<rect x="7" y="7" width="18" height="18" rx="3"/><path d="M12.5 3v4M19.5 3v4M12.5 25v4M19.5 25v4' +
		'M3 12.5h4M3 19.5h4M25 12.5h4M25 19.5h4"/><path d="M16 10.5v10M12 16.5l4 4 4-4"/>',
	// Code brackets: the unit's developer features.
	dev: '<path d="M10.5 9 3.5 16l7 7M21.5 9l7 7-7 7M18.5 6l-5 20"/>',
	// A folder: the files on the unit.
	files: '<path d="M4 9.5A2.5 2.5 0 0 1 6.5 7h6l3 3.5h10A2.5 2.5 0 0 1 28 13v10.5a2.5 2.5 0 0 1-2.5 2.5h-19' +
		'A2.5 2.5 0 0 1 4 23.5z"/>',
};
function choice(kind, title, text, onclick) {
	const glyph = h('span.glyph');
	glyph.innerHTML = '<svg viewBox="0 0 32 32" width="36" height="36" aria-hidden="true">' + GLYPH[kind] + '</svg>';
	return h('button.choice.' + kind, { type: 'button', onclick, disabled: !onclick, 'aria-labelledby': 'choice-' + kind,
		'aria-describedby': 'choice-' + kind + '-what' }, glyph,
		h('span.name', { id: 'choice-' + kind }, title), h('span.what', { id: 'choice-' + kind + '-what' }, text));
}

// Whether the unit's running OS takes a job, and what its key says when it does not. In the boot
// menu the OS is not running, so nothing is held back there.
const worksOn = (job) => state.phase !== 'present' || !state.details ||
	allowed(state.unit, job, state.details.osVersion);
const notOn = () => 'Not available on OS ' + state.details.osVersion + '.';

// Developer mode is two presses, so its key does it in place: pressed, it turns over to show on
// and off, and turns back when one is picked.
function devKey(found) {
	const front = choice('dev', 'Manage Dev Mode', worksOn('dev') ? 'Enable or disable developer mode in the boot menu.' :
		notOn(), found && worksOn('dev') && !state.busy ? () => turn(true) : null);
	const set = (on) => async () => {
		turn(false);
		await wait(matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 420);
		setDev(on);
	};
	const back = h('div.back', h('span.name', 'Developer mode'),
		h('button.text', { type: 'button', onclick: () => turn(false) }, 'Back'),
		h('div.pair', h('button.go.amber', { type: 'button', onclick: set(true), disabled: state.busy }, 'Enable'),
			h('button.go', { type: 'button', onclick: set(false), disabled: state.busy }, 'Disable')));
	const key = h('div.flip', { onkeydown: (e) => {
		if (e.key === 'Escape' && state.flip)
			turn(false);
	} }, h('div.faces', front, back));
	// The face turned away takes no presses and no focus.
	function turn(over, focus = true) {
		state.flip = over;
		key.classList.toggle('over', over);
		front.inert = over;
		back.inert = !over;
		if (focus)
			(over ? back.querySelector('button.go') : front).focus({ preventScroll: true });
	}
	turn(found && worksOn('dev') && state.flip, false);
	return key;
}

// The choices. Browsing files needs only USB; the other jobs wait for a unit over MIDI.
function choices(found) {
	const pick = (mode) => () => {
		state.mode = mode;
		state.note = '';
		state.focus = true;
		render();
		if (mode === 'files')
			connectFiles();                 // file transfer is brought up without another press
	};
	return h('div.choices',
		choice('files', 'Browse files', 'Look through the unit’s files: preview, download, upload and remove.',
			pick('files')),
		devKey(found),
		choice('install', 'Install waffle-boot', worksOn('install') ?
			'A developer focused bootloader replacement, you don’t need this.' : notOn(),
			found && worksOn('install') ? pick('install') : null));
}

function render() {
	const { phase, unit } = state;
	// The explorer takes the page's width, and is left as it stands: a redraw would stop its preview.
	const exploring = state.mode === 'files' && state.files.stage === 'open';
	document.body.classList.toggle('exploring', exploring);
	if (exploring && $('panel').contains(state.files.explorer.el))
		return;
	// Both units stay drawn; with one found, the other fades back.
	const box = $('device');
	if (!box.children.length && art.svg['op-xy'])
		box.replaceChildren(...Object.keys(UNITS).map((u) => {
			const drawing = unitDrawing(u);
			drawing.dataset.unit = u;
			return drawing;
		}));
	const mtpUnit = state.mtp && state.mtp !== 'unit' ? state.mtp : null;
	const present = unit || mtpUnit;
	const shown = present && (phase !== 'no-unit' || state.step > 1 || state.mode === 'files' || !!state.mtp) ?
		present : null;
	for (const drawing of box.children)
		drawing.classList.toggle('away', !!shown && drawing.dataset.unit !== shown);
	const name = unit ? UNITS[unit].name : mtpUnit ? UNITS[mtpUnit].name : 'your unit';
	const found = state.step === 1 && (phase === 'present' || phase === 'boot');
	const mtp = state.step === 1 && !found && !!state.mtp;
	const out = [state.step > 1 || (found && state.mode === 'install') ? h('p.tag', 'Step ' + state.step) : null];
	const landing = state.step === 1 && !found && !mtp;

	if (state.mode === 'files') {
		out.push(...filesView(name));
	} else if (state.step === 2) {
		const u = UNITS[unit || 'op-xy'];
		out.push(h('h1', 'Copy two files to the disk'),
			h('p.lead', 'A disk named ', h('b', u.disk), ' appears. Copy both files onto it.'),
			h('div.do', h('h2', 'Onto the ' + u.disk + ' disk'), h('ol',
				h('li', link(u.tfw[0], 'Teenage Engineering .tfw'),
					u.more ? [' (', link(u.more[0], 'other versions'), ')'] : null,
					h('span.sub', 'Used only to open door for update, not installed.')),
				h('li', state.zip.url ? h('a', { href: state.zip.url, download: 'firmware.zip' }, 'firmware.zip') :
					['firmware.zip: ', state.inst.looking ? 'looking up the latest release.' : state.zip.text || ''],
					h('span.sub', state.zip.label || 'The waffle-boot installer'),
					h('span.from', seg(['Latest release', !state.own, () => setOwn(false)],
						['Your own .ldr', state.own, () => setOwn(true)]),
						state.own ? h('button.alt.small', { onclick: () => pick.click() },
							state.inst.bytes ? 'Choose another file' : 'Choose file') : null))),
				h('p', h('b', 'Both files must be copied, firmware.zip must be named exactly that.'))),
			state.zip.text && state.inst.link ? h('p.note', link(...state.inst.link)) : null,
			h('p.tag', 'Step 3'),
			h('h1', 'Eject and restart'),
			h('div.do', h('ol',
				h('li', 'Eject the ' + u.disk + ' disk.'),
				h('li', 'Wait for the install on the unit.'),
				h('li', 'Power cycle the unit.'),
				h('li', 'Follow the installer’s instructions on the unit.'))));
	} else if (state.step === 3) {
		out.push(...stepCopy(name));
	} else if (state.step === 4) {
		out.push(h('h1', 'Write it and restart'),
			state.copy.ok ? h('div.do.ok', h('h2', 'Copied'), h('p', state.copy.text)) : null,
			h('p.lead', 'The installer is on ' + name + '. The unit writes it itself, from its own menu.'),
			h('div.do', h('h2', 'On the unit'), h('ol',
				h('li', 'Press ', h('kbd', '2. exit'), '.'),
				h('li', 'Press ', h('kbd', '5. write os to boot partition'), '.'),
				h('li', 'Wait until it says ', h('b', 'firmware written ok!'), ', then press ', h('kbd', '2'), '.'),
				h('li', 'Press ', h('kbd', '6. reset'), '.'))));
	} else if (landing) {
		if (phase === 'nomidi')
			out.push(h('div.do.bad', h('p', state.note || 'This browser cannot reach the unit over MIDI.'),
				h('p', 'Web MIDI needs Chrome or Edge on a computer, over https or on localhost.')));
		else
			// The same heading and line as with a unit found, so that nothing moves when one arrives.
			out.push(h('h1', 'Connect your device'), h('p.status', h('span.dot', { 'aria-hidden': 'true' }), phase === 'init' ?
				'Allow MIDI when the browser asks, so the page can look for your unit.' :
				'Plug in your OP-XY or OP-1 Field over USB and turn it on.'));
		out.push(choices(false));
	} else if (mtp) {
		out.push(h('h1', mtpUnit ? 'This is an ' + UNITS[mtpUnit].name : 'Unit in MTP mode'),
			h('p.status.on', h('span.dot', { 'aria-hidden': 'true' }),
				'Found in MTP mode. Choose what to do.'),
			choices(false));
	} else if (phase === 'present' || phase === 'boot') {
		if (state.mode === 'install')
			out.push(h('h1', 'Install waffle-boot'),
				h('div.actions', h('button.go.amber', { onclick: () => restart('disk'), disabled: state.busy },
					'Restart to the Upload Menu')));
		else
			out.push(h('h1', 'This is an ' + name, state.details && state.details.osVersion ?
				h('small', 'OS ' + state.details.osVersion) : null), h('p.status.on', h('span.dot', { 'aria-hidden': 'true' }),
				'Found over USB. Choose what to do.'),
				choices(true));
	}

	if (state.note && phase !== 'nomidi')
		out.push(h('p.note', state.note));

	// Away from the first screen, one way back to it, set apart below the steps.
	if (state.step > 1 || state.mode)
		out.push(h('div.restart', h('button.alt', { onclick: startOver,
			disabled: !!state.busy || !!state.copy.busy }, 'Back to Main')));
	// A step's heading takes the focus when the step opens, and keeps it through redraws.
	const held = document.activeElement && document.activeElement === $('panel').querySelector('h1');
	$('panel').replaceChildren(...out.filter(Boolean));
	if (state.focus || held) {
		const head = $('panel').querySelector('h1');
		if (head) {
			head.tabIndex = -1;
			head.focus({ preventScroll: !state.focus });
			if (state.focus)
				head.scrollIntoView({ block: 'nearest' });
		}
		state.focus = false;
	}
}

async function start() {
	document.body.append(pick);
	// The title leads back to the first screen, ending whatever is open on the way.
	for (const id of ['home', 'logo'])
		$(id).addEventListener('click', (e) => {
			e.preventDefault();
			if (!state.busy && !state.copy.busy)
				startOver();
		});
	log('Page loaded. Web MIDI ' + (navigator.requestMIDIAccess ? 'yes' : 'NO') + ', secure page ' +
		(window.isSecureContext ? 'yes' : 'NO') + (demo ? ', a stand-in unit (?demo)' : '') + '.');
	log(navigator.userAgent);

	const text = (n) => fetch(new URL('devices/' + n, import.meta.url)).then((x) => x.text());
	[art.svg['op-xy'], art.svg['op-1-field']] = await Promise.all([text('op-xy.svg'), text('op-1-field.svg')]);

	if (navigator.usb) {
		navigator.usb.addEventListener('connect', () => scanUsb());
		navigator.usb.addEventListener('disconnect', (e) => {
			const { session } = state.files;
			if (session && session.t.dev === e.device) {
				log('USB: the unit left.');
				state.files = { stage: 'failed', text: 'The unit left USB, so file transfer has ended.' };
				render();
			}
			scanUsb();
		});
	}

	if (demo) {
		Object.assign(state, demo);
		log('Demo: standing in as "' + new URLSearchParams(location.search).get('demo') + '".');
		render();
		if (state.mode === 'files')
			connectFiles();
		return;
	}
	render();
	scanUsb();
	startMidi();
}

start();
