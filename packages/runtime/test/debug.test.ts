import assert from 'node:assert/strict';
import test from 'node:test';
import { debugValue, makeRecord, Unit } from '../src/index.js';

test('Debug formatting Unit returns a String even though JSON has no top-level undefined value', () => {
	assert.equal(debugValue(Unit), 'undefined');
	assert.equal(debugValue('undefined'), '"undefined"');
});

test('Debug returns a String when a record custom toJSON returns Unit', () => {
	const plain = { toJSON: () => Unit };
	const nullPrototype = makeRecord({ toJSON: () => Unit }, 'test:CustomDebug');
	assert.equal(debugValue(plain), '[object Object]');
	assert.equal(debugValue(nullPrototype), '[object Object]');
	assert.equal(debugValue(makeRecord({ value: 3n }, 'test:BigIntDebug')), '[object Object]');
	assert.equal(debugValue({ toJSON: () => 42 }), '42');
});

// @virune-rule {"id":"runtime.debug","runner":"unit","file":"packages/runtime/test/debug.test.ts","case":"Debug formatting is stable for supported record values","kind":"positive","platform":"common"}
test('Debug formatting is stable for supported record values', () => {
	const value = makeRecord({ name: 'Alice', count: 2 }, 'test:User');
	assert.equal(debugValue(value), '{"name":"Alice","count":2}');
	assert.equal(debugValue(value), '{"name":"Alice","count":2}');
});
