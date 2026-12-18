// SPDX-License-Identifier: GPL-2.0-or-later
//
// Just enough of AIFF and WAV for the file explorer's preview: what a file's sound is, a WAV the
// browser can play made from an AIFF it cannot, and the peaks to draw. Plain PCM only: whole-byte
// integers, and 32-bit floats.
//
// A sound is { channels, rate, bits, frames, width, big, float, unsigned, data }: width is a
// sample's bytes, big its byte order, data the sample bytes alone.

const tag = (b, at) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

// The 80-bit float an AIFF writes its sample rate in.
function extended(v, at) {
	const exp = (v.getUint16(at) & 0x7FFF) - 16383;
	return (v.getUint32(at + 2) * 2 ** -31 + v.getUint32(at + 6) * 2 ** -63) * 2 ** exp;
}

function sound(s) {
	s.width = Math.ceil(s.bits / 8);
	if (!s.data || !s.channels || !s.rate || s.width < 1 || s.width > 4 || (s.float && s.width !== 4))
		return null;
	s.frames = Math.min(s.frames, Math.floor(s.data.length / (s.width * s.channels)));
	return s.frames ? s : null;
}

export function parseAiff(b) {
	if (b.length < 12 || tag(b, 0) !== 'FORM' || !['AIFF', 'AIFC'].includes(tag(b, 8)))
		return null;
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const s = { big: true, float: false, unsigned: false, data: null };
	for (let at = 12; at + 8 <= b.length;) {
		const id = tag(b, at), n = v.getUint32(at + 4), body = at + 8;
		if (id === 'COMM' && n >= 18 && body + 18 <= b.length) {
			Object.assign(s, { channels: v.getUint16(body), frames: v.getUint32(body + 2), bits: v.getUint16(body + 6),
				rate: extended(v, body + 8) });
			const codec = n >= 22 && body + 22 <= b.length ? tag(b, body + 18) : 'NONE';
			if (codec === 'sowt')
				s.big = false;
			else if (codec.toLowerCase() === 'fl32')
				s.float = true;
			else if (codec !== 'NONE' && codec !== 'twos')
				return null;
		} else if (id === 'SSND' && n >= 8 && body + 8 <= b.length) {
			s.data = b.subarray(body + 8 + v.getUint32(body), Math.min(body + n, b.length));
		}
		at = body + n + (n & 1);
	}
	return sound(s);
}

export function parseWav(b) {
	if (b.length < 12 || tag(b, 0) !== 'RIFF' || tag(b, 8) !== 'WAVE')
		return null;
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const s = { big: false, float: false, unsigned: false, data: null, frames: Infinity };
	for (let at = 12; at + 8 <= b.length;) {
		const id = tag(b, at), n = v.getUint32(at + 4, true), body = at + 8;
		if (id === 'fmt ' && n >= 16 && body + 16 <= b.length) {
			let format = v.getUint16(body, true);
			if (format === 0xFFFE && n >= 26 && body + 26 <= b.length)
				format = v.getUint16(body + 24, true);
			if (format !== 1 && format !== 3)
				return null;
			Object.assign(s, { float: format === 3, channels: v.getUint16(body + 2, true), rate: v.getUint32(body + 4, true),
				bits: v.getUint16(body + 14, true) });
			s.unsigned = s.bits <= 8;
		} else if (id === 'data') {
			s.data = b.subarray(body, Math.min(body + n, b.length));
		}
		at = body + n + (n & 1);
	}
	return sound(s);
}

// The sound as a WAV file.
export function toWav(s) {
	const size = s.frames * s.channels * s.width;
	const out = new Uint8Array(44 + size);
	const v = new DataView(out.buffer);
	const text = (at, t) => [...t].forEach((c, k) => { out[at + k] = c.charCodeAt(0); });
	text(0, 'RIFF');
	v.setUint32(4, 36 + size, true);
	text(8, 'WAVEfmt ');
	v.setUint32(16, 16, true);
	v.setUint16(20, s.float ? 3 : 1, true);
	v.setUint16(22, s.channels, true);
	v.setUint32(24, Math.round(s.rate), true);
	v.setUint32(28, Math.round(s.rate) * s.channels * s.width, true);
	v.setUint16(32, s.channels * s.width, true);
	v.setUint16(34, s.width * 8, true);
	text(36, 'data');
	v.setUint32(40, size, true);
	const w = s.width, d = s.data;
	// A WAV's bytes are low first, and its 8-bit samples are unsigned.
	const flip = w === 1 && !s.unsigned ? 0x80 : 0;
	for (let i = 0; i < size; i += w)
		for (let k = 0; k < w; k++)
			out[44 + i + k] = d[i + (s.big ? w - 1 - k : k)] ^ flip;
	return out;
}

// One sample, as -1..1.
function sample(s, v, i) {
	const at = i * s.width, lo = !s.big;
	if (s.float)
		return v.getFloat32(at, lo);
	if (s.width === 1)
		return s.unsigned ? (v.getUint8(at) - 128) / 128 : v.getInt8(at) / 128;
	if (s.width === 2)
		return v.getInt16(at, lo) / 32768;
	if (s.width === 4)
		return v.getInt32(at, lo) / 2 ** 31;
	const b = [v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2)];
	const n = lo ? b[0] | (b[1] << 8) | (b[2] << 16) : b[2] | (b[1] << 8) | (b[0] << 16);
	return ((n << 8) >> 8) / 2 ** 23;
}

// The loudest of the first channel in each of n stretches, 0..1. A long stretch is sampled, not
// read through.
export function peaks(s, n) {
	const v = new DataView(s.data.buffer, s.data.byteOffset, s.data.byteLength);
	const out = new Float32Array(n);
	const per = s.frames / n, step = Math.max(1, Math.floor(per / 128));
	for (let k = 0; k < n; k++) {
		const end = Math.min(s.frames, Math.max(Math.floor(k * per) + 1, Math.floor((k + 1) * per)));
		for (let f = Math.floor(k * per); f < end; f += step)
			out[k] = Math.max(out[k], Math.min(1, Math.abs(sample(s, v, f * s.channels))));
	}
	return out;
}

// A 16-bit AIFF of the given frames per channel, for the stand-in unit and the tests.
export function makeAiff(channels, rate, frames) {
	const size = frames.length * 2;
	const out = new Uint8Array(54 + size);
	const v = new DataView(out.buffer);
	const text = (at, t) => [...t].forEach((c, k) => { out[at + k] = c.charCodeAt(0); });
	text(0, 'FORM');
	v.setUint32(4, 46 + size);
	text(8, 'AIFFCOMM');
	v.setUint32(16, 18);
	v.setUint16(20, channels);
	v.setUint32(22, frames.length / channels);
	v.setUint16(26, 16);
	const exp = Math.floor(Math.log2(rate));
	v.setUint16(28, 16383 + exp);
	v.setUint32(30, Math.round(rate * 2 ** (31 - exp)));
	text(38, 'SSND');
	v.setUint32(42, 8 + size);
	frames.forEach((f, k) => v.setInt16(54 + 2 * k, Math.round(f * 32767)));
	return out;
}
