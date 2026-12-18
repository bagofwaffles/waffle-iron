// Checks the TE SysEx greet reply and the details shown from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TE_SYSEX_GREET, decodeTeGreetReply, unitDetailsFromGreet } from '../docs/greet.js';

function fromHex(text) {
	return new Uint8Array(Buffer.from(text.replace(/\s+/g, ''), 'hex'));
}

const GREET_OPXY_125 = fromHex(`
  f0 00 20 76 21 40 00 00 01 00 00
  70 72 6f 64 75 63 74 00 3a 4f 50 2d 58 59 3b
  00 6d 6f 64 65 3a 6e 6f 00 72 6d 61 6c 3b 73 65
  00 72 69 61 6c 3a 58 58 00 59 57 42 31 44 5a 3b
  00 64 73 70 5f 73 65 72 00 69 61 6c 3a 3b 6f 73
  00 5f 76 65 72 73 69 6f 00 6e 3a 31 2e 32 2e 30
  00 3b 73 77 5f 76 65 72 00 73 69 6f 6e 3a 31 2e
  00 32 2e 35 3b 68 77 5f 00 72 65 76 3a 30 3b 73
  00 6b 75 3a 54 45 30 30 00 30 41 53 30 30 30
  f7
`);

test('the greet request is the TE SysEx frame', () => {
	assert.equal(Buffer.from(TE_SYSEX_GREET).toString('hex'), 'f00020762140400001f7');
});

test('a greet reply gives the unit details without exposing serial fields', () => {
	const reply = decodeTeGreetReply(GREET_OPXY_125);
	assert.equal(reply.productLabel, 'OP-XY');
	assert.equal(reply.osVersion, '1.2.5');
	const details = unitDetailsFromGreet(reply);
	assert.equal(details.productLabel, 'OP-XY');
	assert.equal(details.osVersion, '1.2.5');
	assert.equal(details.mode, 'normal');
	assert.equal(details.hwRev, '0');
	assert.equal(JSON.stringify(details).includes('XXYWB1DZ'), false);
});

function packTe7(bytes) {
	const out = [];
	for (let offset = 0; offset < bytes.length; offset += 7) {
		const group = bytes.subarray(offset, offset + 7);
		let msb = 0;
		for (let k = 0; k < group.length; k++)
			msb |= ((group[k] >> 7) & 1) << k;
		out.push(msb, ...Array.from(group, (b) => b & 0x7f));
	}
	return out;
}

test('an OP-1 greet reply is named OP-1 Field', () => {
	const text = new TextEncoder().encode('product:OP-1;sw_version:1.7.6;mode:normal');
	const reply = decodeTeGreetReply(Uint8Array.from([
		0xf0, 0x00, 0x20, 0x76, 0x21, 0x40, 0x00, 0x00, 0x01, 0x00, ...packTe7(text), 0xf7,
	]));
	assert.equal(reply.productLabel, 'OP-1 Field');
	assert.equal(reply.osVersion, '1.7.6');
	assert.equal(unitDetailsFromGreet(reply).mode, 'normal');
});
