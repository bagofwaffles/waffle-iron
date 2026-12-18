// Checks the preview's reading of AIFF and WAV, and the WAV it makes of an AIFF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAiff, parseWav, toWav, peaks, makeAiff } from '../docs/audio.js';

test('an AIFF is read: its shape, its rate, its samples', () => {
	const aiff = makeAiff(2, 44100, [0, 0.5, -1, 1, 0.25, -0.25]);
	const s = parseAiff(aiff);
	assert.deepEqual([s.channels, s.rate, s.bits, s.frames, s.width, s.big], [2, 44100, 16, 3, 2, true]);
	assert.equal(parseAiff(makeAiff(1, 48000, [0])).rate, 48000);
	assert.equal(parseAiff(makeAiff(1, 22050, [0])).rate, 22050);
	assert.equal(parseAiff(aiff.subarray(0, 20)), null);
	assert.equal(parseAiff(new Uint8Array(100)), null);
});

test('the WAV made of an AIFF reads back as the same sound, low byte first', () => {
	const s = parseAiff(makeAiff(1, 44100, [0, 0.5, -1, 1]));
	const wav = toWav(s);
	assert.equal(wav.length, 44 + 8);
	assert.deepEqual([...wav.subarray(44)], [0, 0, 0x00, 0x40, 0x01, 0x80, 0xFF, 0x7F]);
	const back = parseWav(wav);
	assert.deepEqual([back.channels, back.rate, back.bits, back.frames, back.big], [1, 44100, 16, 4, false]);
	assert.deepEqual([...peaks(back, 4)].map((p) => Math.round(p * 100)), [0, 50, 100, 100]);
});

test('a little-endian AIFC is taken as it is, and a compressed one is not taken', () => {
	const plain = makeAiff(1, 44100, [0.5, -0.5]);
	// The same file as AIFC: four more bytes of COMM, naming the codec.
	const aifc = (codec) => {
		const out = new Uint8Array(plain.length + 4);
		out.set(plain.subarray(0, 38));
		out.set(plain.subarray(38), 42);
		out.set([...'AIFC'].map((c) => c.charCodeAt(0)), 8);
		out.set([...codec].map((c) => c.charCodeAt(0)), 38);
		new DataView(out.buffer).setUint32(16, 22);
		return out;
	};
	const s = parseAiff(aifc('sowt'));
	assert.equal(s.big, false);
	assert.deepEqual([...toWav(s).subarray(44)], [...plain.subarray(54)]);
	assert.equal(parseAiff(aifc('ima4')), null);
});

test('peaks cover the whole sound in the stretches asked for', () => {
	const frames = Array.from({ length: 1000 }, (_, k) => (k < 500 ? 0.1 : 0.8));
	const p = peaks(parseAiff(makeAiff(1, 44100, frames)), 10);
	assert.ok(p.slice(0, 5).every((x) => Math.abs(x - 0.1) < 0.01));
	assert.ok(p.slice(5).every((x) => Math.abs(x - 0.8) < 0.01));
	// More stretches than frames: each still has a value.
	assert.equal(peaks(parseAiff(makeAiff(1, 44100, [1, 1])), 8).length, 8);
});
