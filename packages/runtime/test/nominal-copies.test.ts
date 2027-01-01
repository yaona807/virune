import assert from 'node:assert/strict';
import test from 'node:test';
import {
	Err, None, Ok, Some, ViruneMap, ViruneSet, cloneValue, encodeFfiValue, makeRecord, makeVariant, mapGet,
	updateRecord, validateFfiValue, viruneEquals, viruneHash,
} from '../src/index.js';

test('updated records are interchangeable with freshly built keys of the same declaration', () => {
	const key = (id: number, type = 'a#Key') => makeRecord({ id, label: 'token' }, type);
	const original = Object.freeze(key(1));
	const updated = updateRecord(original, { id: 2 });
	const expected = key(2);
	assert.equal(viruneEquals(updated, expected), true);
	assert.equal(viruneHash(updated), viruneHash(expected));
	assert.deepEqual(mapGet(new ViruneMap([[updated, 42]]), expected), Some(42));
	assert.equal(new ViruneSet([expected, updated]).size, 1);
	assert.equal(viruneEquals(updated, updateRecord(key(1, 'b#Key'), { id: 2 })), false);
	assert.equal(viruneEquals(updated, makeRecord({ id: 2, label: 'token' })), false);
	assert.equal(viruneEquals(updateRecord(updated, { id: 1 }), original), true);
	assert.equal(original.id, 1);
	assert.equal(Object.getPrototypeOf(updated), null);
	assert.deepEqual(Object.keys(updated), ['id', 'label']);
	assert.deepEqual(Object.getOwnPropertyDescriptor(updated, '$type'), Object.getOwnPropertyDescriptor(expected, '$type'));
});

test('deep clones preserve both variant and record identities without sharing their payloads', () => {
	const item = makeRecord({ id: 1 }, 'a#Key');
	const source = makeVariant('Item', [item] as const, 'a#Entry');
	const copy = cloneValue(source);
	assert.notEqual(copy, source);
	assert.notEqual(copy.$values, source.$values);
	assert.notEqual(copy.$values[0], item);
	assert.equal(viruneEquals(copy, source), true);
	assert.equal(viruneHash(copy), viruneHash(source));
	assert.equal(viruneEquals(copy, makeVariant('Item', [item], 'b#Entry')), false);
	assert.equal(viruneEquals(copy.$values[0], makeRecord({ id: 1 }, 'b#Key')), false);
	assert.equal(JSON.stringify(copy), JSON.stringify(source));
});

test('copying only carries hidden own nominal metadata', () => {
	const plain = makeRecord({ id: 1 });
	assert.equal(Object.hasOwn(updateRecord(plain, {}), '$type'), false);
	const fields = { $type: 'ordinary field', id: 1 };
	assert.deepEqual(Object.keys(updateRecord(fields, { $type: 'changed' })), ['$type', 'id']);
	assert.equal(updateRecord(fields, { $type: 'changed' }).$type, 'changed');
	assert.deepEqual(cloneValue(fields), fields);
	const inherited = Object.create({ get $type() { throw new Error('inherited property'); } });
	inherited.id = 1;
	assert.equal(Object.hasOwn(updateRecord(inherited, {}), '$type'), false);
	assert.equal(Object.hasOwn(cloneValue(inherited), '$type'), false);
});

test('FFI options and results remain interchangeable with native collection keys', () => {
	const int = { kind: 'int' } as const;
	const option = { kind: 'option', value: int } as const;
	const result = { kind: 'result', value: option, error: { kind: 'string' } } as const;
	for (const [native, descriptor] of [
		[Some(42), option],
		[None, option],
		[Ok(Some(42)), result],
		[Ok(None), result],
		[Err('missing'), result],
	] as const) {
		const encoded = encodeFfiValue(native, descriptor);
		const decoded = validateFfiValue(encoded, descriptor);
		assert.equal(viruneEquals(decoded, native), true, JSON.stringify(native));
		assert.equal(viruneHash(decoded), viruneHash(native));
		assert.deepEqual(mapGet(new ViruneMap<unknown, number>([[decoded, 42]]), native), Some(42));
		assert.equal(new ViruneSet<unknown>([native, decoded]).size, 1);
		assert.deepEqual(encodeFfiValue(decoded, descriptor), encoded);
	}

	const tagged = validateFfiValue({ $tag: 'Some', $values: [42] }, {
		kind: 'enum', name: 'Status', typeId: 'test:Status', variants: { Some: [int] },
	});
	assert.equal(viruneEquals(tagged, makeVariant('Some', [42], 'test:Status')), true);
	assert.equal(viruneEquals(tagged, Some(42)), false);
});

test('an omitted optional FFI field has the same identity as an explicit None', () => {
	const descriptor = {
		kind: 'record', name: 'Item', typeId: 'test:Item',
		fields: { id: { type: { kind: 'option', value: { kind: 'int' } }, missingAsNone: true, omitWhenNone: true } },
	} as const;
	const native = makeRecord({ id: None }, 'test:Item');
	const omitted = validateFfiValue({}, descriptor);
	const explicit = validateFfiValue({ id: null }, descriptor);
	assert.equal(viruneEquals(omitted, native), true);
	assert.equal(viruneEquals(omitted, explicit), true);
	assert.equal(viruneHash(omitted), viruneHash(native));
	assert.equal(new ViruneSet<unknown>([native, omitted, explicit]).size, 1);
	assert.deepEqual(encodeFfiValue(omitted, descriptor), {});
	assert.equal(viruneEquals(omitted, makeRecord({ id: None }, 'other:Item')), false);
});
