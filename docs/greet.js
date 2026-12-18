// SPDX-License-Identifier: GPL-2.0-or-later
//
// The TE SysEx greet over the unit's USB MIDI port: a request frame, a 7-bit packed reply
// carrying key:value text, and the unit details the page may show (never serial numbers).

export const TE_SYSEX_GREET = new Uint8Array([
	0xf0, 0x00, 0x20, 0x76, 0x21, 0x40, 0x40, 0x00, 0x01, 0xf7,
]);

export function unpackTe7(data) {
	const bytes = data instanceof Uint8Array ? data : Uint8Array.from(data);
	const out = [];
	for (let offset = 0; offset < bytes.length; offset += 8) {
		const group = bytes.subarray(offset, offset + 8);
		if (group.length < 2)
			break;
		const msb = group[0];
		for (let i = 1; i < group.length; i++)
			out.push((group[i] & 0x7f) | (((msb >> (i - 1)) & 1) << 7));
	}
	return new Uint8Array(out);
}

// F0 00 20 76 <device> 40 <req-hi> <req-lo> <cmd> <status> <packed payload> F7
export function parseTeSysExFrame(data) {
	const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
	if (bytes.length < 11 || bytes[0] !== 0xf0 || bytes[bytes.length - 1] !== 0xf7 ||
		bytes[1] !== 0x00 || bytes[2] !== 0x20 || bytes[3] !== 0x76)
		return null;
	return {
		device: bytes[4],
		cmd: bytes[8],
		status: bytes[9],
		payload: unpackTe7(bytes.subarray(10, bytes.length - 1)),
	};
}

export function parseTeInfoText(text) {
	const fields = {};
	for (const part of String(text).split(';')) {
		const colon = part.indexOf(':');
		if (colon > 0)
			fields[part.slice(0, colon)] = part.slice(colon + 1);
	}
	return fields;
}

export function decodeTeGreetReply(data) {
	const frame = parseTeSysExFrame(data);
	if (!frame || frame.cmd !== 0x01 || frame.status !== 0x00)
		return null;
	const text = new TextDecoder('utf-8').decode(frame.payload);
	const fields = parseTeInfoText(text);
	if (!fields.product)
		return null;
	const productLabel = fields.product === 'OP-XY' ? 'OP-XY' :
		fields.product === 'OP-1' ? 'OP-1 Field' : fields.product;
	return {
		frame,
		text,
		fields,
		productLabel,
		// sw_version is the running OS release.
		osVersion: fields.sw_version || '',
	};
}

// What the page may show of the greet reply. Serial fields are left out on purpose.
export function unitDetailsFromGreet(reply) {
	const fields = reply && reply.fields ? reply.fields : {};
	return {
		product: fields.product || '',
		productLabel: reply.productLabel || fields.product || '',
		osVersion: reply.osVersion || fields.sw_version || '',
		mode: fields.mode || '',
		hwRev: fields.hw_rev === undefined ? '' : String(fields.hw_rev),
	};
}
