// Checks the file explorer's session against a stand-in unit: what it lists, where it goes, what
// it reads, and what it changes and refuses to change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session, PREPARE, fileSize, fileDate, fileType, sorted, badName, freeName } from '../docs/browse.js';
import { FakeUnit } from '../docs/mtpfake.js';
import { OP, ROOT } from '../docs/mtp.js';

const bytes = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xFF);
const tree = () => ({ 'b.txt': bytes(10), samples: { kick: { 'one.aif': bytes(70000, 3) }, 'a.aif': bytes(5) },
	'A.txt': bytes(1), projects: {} });
const names = (s) => s.entries.map((e) => e.name);
const opened = async (o = {}) => {
	const unit = new FakeUnit({ tree: tree(), ...o });
	const s = new Session(unit);
	await s.open();
	return { unit, s };
};
const named = (s, name) => s.entries.find((e) => e.name === name);

test('sizes, dates, types and names are written for reading', () => {
	assert.equal(fileSize(0), '0 bytes');
	assert.equal(fileSize(1), '1 byte');
	assert.equal(fileSize(1536), '1.5 KB');
	assert.equal(fileSize(200 * 1024 * 1024), '200 MB');
	assert.equal(fileSize(3 * 2 ** 40), '3072 GB');
	assert.equal(fileDate('20261215T120000'), '2026-12-15 12:00');
	assert.equal(fileDate(''), '');
	assert.equal(fileType({ folder: true, name: 'a.wav' }), 'Folder');
	assert.equal(fileType({ name: 'Kick.AIF' }), 'AIFF audio');
	assert.equal(fileType({ name: 'project.xy' }), 'XY file');
	assert.equal(fileType({ name: '.hidden' }), 'File');
	assert.equal(badName('ok name.txt'), '');
	assert.ok(badName('') && badName('..') && badName('a/b') && badName('x'.repeat(201)));
});

test('a listing sorts by a column, folders first', () => {
	const list = [{ name: 'b', size: 1, modified: '2' }, { name: 'z', folder: true, size: 0, modified: '' },
		{ name: 'a', size: 9, modified: '1' }].map((e) => ({ folder: false, ...e }));
	const order = (...a) => sorted(list, ...a).map((e) => e.name).join('');
	assert.equal(order(), 'zab');
	assert.equal(order('name', -1), 'zba');
	assert.equal(order('size'), 'zba');
	assert.equal(order('modified'), 'zab');
});

test('the message that opens file transfer is the one the unit takes', () => {
	assert.equal(Array.from(PREPARE, (b) => b.toString(16).padStart(2, '0')).join(' '),
		'f0 00 20 76 21 40 40 00 04 00 01 03 f7');
});

test('a folder lists its own objects, folders first, and the path goes down and back', async () => {
	const { unit, s } = await opened();
	assert.equal(s.info.manufacturer, 'teenage engineering');
	assert.deepEqual(names(s), ['projects', 'samples', 'A.txt', 'b.txt']);
	await s.enter(named(s, 'samples'));
	assert.deepEqual(names(s), ['kick', 'a.aif']);
	const steps = [];
	await s.enter(s.entries[0], (done, total) => steps.push(done + '/' + total));
	assert.deepEqual(steps, ['1/1']);
	assert.deepEqual(s.path.map((p) => p.name), ['samples', 'kick']);
	assert.deepEqual(await s.read(s.entries[0]), bytes(70000, 3));
	await s.goTo(s.path.slice(0, 1));
	assert.deepEqual(names(s), ['kick', 'a.aif']);
	await s.goTo([]);
	assert.equal(s.entries.length, 4);
	await s.close();
	// Browsing only reads.
	const reads = [OP.DEVICE_INFO, OP.OPEN, OP.CLOSE, OP.STORAGE_IDS, OP.STORAGE_INFO, OP.HANDLES, OP.OBJECT_INFO,
		OP.GET_OBJECT];
	assert.ok(unit.ops.every((op) => reads.includes(op)));
});

test('a listing is read once, and a file once', async () => {
	const { unit, s } = await opened();
	await s.enter(named(s, 'samples'));
	await s.goTo([]);
	await s.enter(named(s, 'samples'));
	assert.equal(unit.ops.filter((op) => op === OP.HANDLES).length, 2);
	const file = named(s, 'a.aif');
	assert.equal(s.cached(file.handle), null);
	await s.read(file);
	await s.read(file);
	assert.equal(unit.ops.filter((op) => op === OP.GET_OBJECT).length, 1);
	assert.deepEqual(s.cached(file.handle), bytes(5));
});

test('a folder that cannot be listed leaves the browser where it was', async () => {
	const { s } = await opened();
	s.mtp.list = async () => { throw new Error('gone'); };
	await assert.rejects(s.enter(named(s, 'samples')), /gone/);
	assert.deepEqual(s.path, []);
	assert.equal(s.entries.length, 4);
});

test('a file that reads short of its listed size fails', async () => {
	const { s } = await opened();
	await assert.rejects(s.read({ ...named(s, 'b.txt'), size: 11 }), /listed as 11 bytes, but 10 were read/);
});

test('a folder is made where it is asked for, once', async () => {
	const { s } = await opened();
	await s.makeFolder(ROOT, 'new');
	assert.ok(named(s, 'new').folder);
	await assert.rejects(s.makeFolder(ROOT, 'new'), /already in this folder/);
	await assert.rejects(s.makeFolder(ROOT, 'a/b'), /slash/);
	const samples = named(s, 'samples');
	await s.makeFolder(samples.handle, 'snare');
	await s.enter(samples);
	assert.deepEqual(names(s), ['kick', 'snare', 'a.aif']);
});

test('a file is sent into a folder, and replaces one only when told to', async () => {
	const { unit, s } = await opened();
	const samples = named(s, 'samples');
	const free = s.space.free;
	const steps = [];
	await s.upload(samples.handle, 'new.wav', bytes(100000, 7), '20261217T000000', (d, t) => steps.push(d + '/' + t));
	await s.enter(samples);
	assert.equal(named(s, 'new.wav').size, 100000);
	assert.equal(s.space.free, free - 100000);
	assert.equal(steps[steps.length - 1], '100000/100000');
	assert.deepEqual(await s.read(named(s, 'new.wav')), bytes(100000, 7));

	await assert.rejects(s.upload(samples.handle, 'a.aif', bytes(9), ''), /already in this folder: nothing was changed/);
	assert.ok(!unit.ops.includes(OP.DELETE));
	const old = named(s, 'a.aif');
	await s.read(old);
	await s.upload(samples.handle, 'a.aif', bytes(9, 2), '', null, true);
	assert.equal(names(s).filter((n) => n === 'a.aif').length, 1);
	assert.equal(s.cached(old.handle), null);
	assert.deepEqual(await s.read(named(s, 'a.aif')), bytes(9, 2));
	// The top of the volume was left alone.
	await s.goTo([]);
	assert.equal(s.entries.length, 4);
});

test('an upload that cannot go is refused before anything changes', async () => {
	const { unit, s } = await opened({ free: 100 });
	await assert.rejects(s.upload(ROOT, 'big.bin', bytes(200), ''), /does not fit/);
	await assert.rejects(s.upload(ROOT, 'none.bin', new Uint8Array(0), ''), /is empty/);
	await assert.rejects(s.upload(ROOT, 'samples', bytes(5), '', null, true), /is a folder/);
	assert.ok(!unit.ops.includes(OP.DELETE) && !unit.ops.includes(OP.SEND_INFO));
});

test('a file is removed, and a folder only when it is empty', async () => {
	const { unit, s } = await opened();
	await s.remove(ROOT, named(s, 'b.txt'));
	assert.deepEqual(names(s), ['projects', 'samples', 'A.txt']);
	await assert.rejects(s.remove(ROOT, named(s, 'samples')), /not empty/);
	assert.equal(unit.ops.filter((op) => op === OP.DELETE).length, 1);
	await s.remove(ROOT, named(s, 'projects'));
	assert.deepEqual(names(s), ['samples', 'A.txt']);
});

test('nothing is changed on a read-only store', async () => {
	const { unit, s } = await opened({ access: 1 });
	assert.ok(s.readOnly);
	await assert.rejects(s.makeFolder(ROOT, 'new'), /read-only/);
	await assert.rejects(s.upload(ROOT, 'x', bytes(5), ''), /read-only/);
	await assert.rejects(s.remove(ROOT, named(s, 'b.txt')), /read-only/);
	assert.ok(!unit.ops.includes(OP.DELETE) && !unit.ops.includes(OP.SEND_INFO));
});

test('a folder is gathered whole for a zip, its empty folders too', async () => {
	const { unit, s } = await opened();
	const said = [];
	const all = await s.gather([named(s, 'samples'), named(s, 'projects'), named(s, 'b.txt')], (p) => said.push(p));
	assert.deepEqual(all.map(([path, data]) => path + ' ' + data.length), ['samples/ 0', 'samples/kick/ 0',
		'samples/kick/one.aif 70000', 'samples/a.aif 5', 'projects/ 0', 'b.txt 10']);
	assert.deepEqual(said, ['samples/kick/one.aif', 'samples/a.aif', 'b.txt']);
	assert.ok(!unit.ops.includes(OP.DELETE) && !unit.ops.includes(OP.SEND_INFO));
});

test('a copy gets a name that is free', () => {
	assert.equal(freeName('kick.aif', ['snare.aif']), 'kick.aif');
	assert.equal(freeName('kick.aif', ['kick.aif']), 'kick copy.aif');
	assert.equal(freeName('kick.aif', ['kick.aif', 'kick copy.aif']), 'kick copy 2.aif');
	assert.equal(freeName('drums', ['drums']), 'drums copy');
});

test('a folder is copied whole into another, and beside itself under a new name', async () => {
	const { s } = await opened();
	const samples = named(s, 'samples'), projects = named(s, 'projects');
	const free = s.space.free, said = [];
	await s.copy([samples, named(s, 'b.txt')], projects.handle, [projects.handle], (t) => said.push(t));
	assert.equal(s.space.free, free - 70015);
	assert.deepEqual(said.filter((t) => t.startsWith('Writing')), ['Writing samples', 'Writing samples/kick',
		'Writing samples/kick/one.aif', 'Writing samples/a.aif', 'Writing b.txt']);
	await s.enter(projects);
	assert.deepEqual(names(s), ['samples', 'b.txt']);
	await s.enter(named(s, 'samples'));
	await s.enter(named(s, 'kick'));
	assert.deepEqual(await s.read(named(s, 'one.aif')), bytes(70000, 3));
	await s.goTo([]);
	await s.copy([named(s, 'b.txt'), named(s, 'samples')], ROOT);
	assert.deepEqual(names(s), ['projects', 'samples', 'samples copy', 'A.txt', 'b copy.txt', 'b.txt']);
});

test('a copy that cannot be made changes nothing', async () => {
	const { unit, s } = await opened({ free: 100 });
	const samples = named(s, 'samples');
	await assert.rejects(s.copy([samples], ROOT), /does not fit/);
	await s.enter(samples);
	const kick = named(s, 'kick');
	await assert.rejects(s.copy([samples], kick.handle, [samples.handle, kick.handle]), /into itself/);
	assert.ok(!unit.ops.includes(OP.SEND_INFO) && !unit.ops.includes(OP.DELETE));
});

test('a move copies, then removes what it copied, folders and all', async () => {
	const { unit, s } = await opened();
	const samples = named(s, 'samples'), projects = named(s, 'projects');
	const free = s.space.free;
	await assert.rejects(s.move([samples], ROOT, ROOT), /already/);
	await s.move([samples, named(s, 'b.txt')], ROOT, projects.handle, [projects.handle]);
	assert.deepEqual(names(s), ['projects', 'A.txt']);
	assert.equal(s.space.free, free);
	await s.enter(projects);
	assert.deepEqual(names(s), ['samples', 'b.txt']);
	assert.equal(unit.file('one.aif').length, 70000);
	assert.equal([...unit.objects.values()].filter((o) => o.name === 'one.aif').length, 1);

	// A move whose copy fails removes nothing.
	const before = unit.objects.size;
	s.mtp.sendFile = async () => { throw new Error('unplugged'); };
	await assert.rejects(s.move([named(s, 'b.txt')], projects.handle, ROOT), /unplugged/);
	assert.equal(unit.objects.size, before);
});
