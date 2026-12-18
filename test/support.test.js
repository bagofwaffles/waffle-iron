// Checks which jobs an OS release is said to allow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, allowed } from '../docs/support.js';

test('versions compare by their numbers, not as text', () => {
	assert.ok(compareVersions('1.2.10', '1.2.6') > 0);
	assert.ok(compareVersions('1.2', '1.2.1') < 0);
	assert.equal(compareVersions('1.7.3', '1.7.3+1'), -1);
	assert.equal(compareVersions('1.2.6', '1.2.6'), 0);
});

test('a job is allowed unless the release is outside its known ends', () => {
	const limits = { 'op-xy': { install: { max: '1.2.6' }, dev: { min: '1.1.0', max: '1.3.0' } } };
	assert.ok(allowed('op-xy', 'install', '1.2.6', limits));
	assert.ok(!allowed('op-xy', 'install', '1.2.7', limits));
	assert.ok(!allowed('op-xy', 'dev', '1.0.9', limits));
	assert.ok(allowed('op-xy', 'dev', '1.2.0', limits));
	assert.ok(!allowed('op-xy', 'dev', '1.3.1', limits));
	// Nothing known: a unit or job not listed, or a version not read.
	assert.ok(allowed('op-1-field', 'install', '9.9.9', limits));
	assert.ok(allowed('op-xy', 'files', '9.9.9', limits));
	assert.ok(allowed('op-xy', 'install', '', limits));
	assert.ok(allowed('op-xy', 'install', '9.9.9'));
});
