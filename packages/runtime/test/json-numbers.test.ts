import assert from 'node:assert/strict';
import test from 'node:test';
import type { FfiTypeDescriptor } from '../src/ffi.js';
import {
	None, Ok, Some, ViruneSet, viruneEquals, decodeFloat, decodeJsonValue, encodeJsonValue, parseJson, type JsonError, type Result,
} from '../src/index.js';

const float = { kind: 'float' } as const;
const int = { kind: 'int' } as const;

function errors(result: Result<unknown, readonly JsonError[]>): readonly JsonError[] {
	assert.equal(result.$tag, 'Err');
	return result.$values[0];
}

test('JSON numbers reject non-finite Floats instead of encoding null', () => {
	for (const value of [NaN, Infinity, -Infinity]) {
		const issue = errors(encodeJsonValue(value, float));
		assert.deepEqual(issue, errors(decodeFloat(value)));
		assert.equal(issue.length, 1);
		assert.equal(issue[0]?.path, '$');
		assert.equal(issue[0]?.expected, 'finite Float');
		assert.ok(issue[0]?.message.includes(String(value)));
	}
	const parsed = parseJson('{"measurements":[1,1e400,-1e400]}');
	assert.equal(parsed.$tag, 'Ok');
	const decoded = decodeJsonValue(parsed.$values[0], {
		kind: 'record', name: 'Reading', fields: { measurements: { kind: 'list', item: float } },
	});
	assert.deepEqual(errors(decoded).map(issue => issue.path), ['$.measurements[1]', '$.measurements[2]']);
});

test('JSON numeric errors preserve mapped names, optional values and sibling paths', () => {
	const item = { kind: 'option', value: float } as const;
	const descriptor = {
		kind: 'record', name: 'Reading', fields: {
			samples: { type: { kind: 'list', item }, jsonName: 'readings' },
			total: int,
		},
	} as const;
	const bad = encodeJsonValue({
		samples: [None, Some(NaN), Some(0.5), Some(-Infinity)], total: Number.MAX_SAFE_INTEGER + 1,
	}, descriptor);
	assert.deepEqual(errors(bad).map(({ path, expected }) => [path, expected]), [
		['$.readings[1]', 'finite Float'], ['$.readings[3]', 'finite Float'], ['$.total', 'Int'],
	]);
	const good = { samples: [None, Some(0.5)], total: Number.MAX_SAFE_INTEGER };
	assert.deepEqual(encodeJsonValue(good, descriptor), Ok('{"readings":[null,0.5],"total":9007199254740991}'));
});

test('JSON Int and Float use the same numeric domains in both directions', () => {
	for (const value of [Number.MIN_VALUE, -Number.MAX_VALUE, 0, 1.25, Number.MAX_VALUE]) {
		assert.deepEqual(encodeJsonValue(value, float), Ok(String(value)));
		assert.deepEqual(decodeJsonValue(value, float), Ok(value));
	}
	for (const value of [Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER]) {
		assert.deepEqual(encodeJsonValue(value, int), Ok(String(value)));
	}
	for (const value of [NaN, Infinity, 0.25, Number.MIN_SAFE_INTEGER - 1, undefined, '42', null]) {
		assert.deepEqual(errors(encodeJsonValue(value, int)), errors(decodeJsonValue(value, int)));
	}
});

test('JSON round trips distinguish signed zero in numeric fields and Set keys', () => {
	for (const descriptor of [int, float]) {
		assert.deepEqual(encodeJsonValue(-0, descriptor), Ok('-0'));
		assert.deepEqual(encodeJsonValue(0, descriptor), Ok('0'));
	}
	const descriptor = { kind: 'set', item: int } as const;
	const keys = new ViruneSet([-0, 0, -1, 42]);
	const encoded = encodeJsonValue(keys, descriptor);
	assert.deepEqual(encoded, Ok('[-0,0,-1,42]'));
	assert.equal(encoded.$tag, 'Ok');
	const parsed = parseJson(encoded.$values[0]);
	assert.equal(parsed.$tag, 'Ok');
	const decoded = decodeJsonValue(parsed.$values[0], descriptor);
	assert.equal(decoded.$tag, 'Ok');
	const result = decoded.$values[0];
	assert.ok(result instanceof ViruneSet);
	assert.equal(result.size, 4);
	assert.deepEqual([...result], [-0, 0, -1, 42]);
	assert.equal(viruneEquals(result, keys), true);
});

test('hosts without raw JSON never silently merge signed zeros', () => {
	const original = Object.getOwnPropertyDescriptor(JSON, 'rawJSON');
	assert.ok(original);
	try {
		Object.defineProperty(JSON, 'rawJSON', { ...original, value: undefined });
		const issues = errors(encodeJsonValue([0, -0], { kind: 'list', item: int }));
		assert.deepEqual(issues.map(error => error.path), ['$[1]']);
		assert.match(issues[0]?.message ?? '', /-0/u);
		const nested = errors(encodeJsonValue({ items: [0, -0] }, { kind: 'unknown' }));
		assert.deepEqual(nested.map(error => error.path), ['$.items[1]']);
		assert.deepEqual(encodeJsonValue([0, -2], { kind: 'list', item: int }), Ok('[0,-2]'));
	} finally {
		Object.defineProperty(JSON, 'rawJSON', original);
	}
});

test('JSON checks untyped subtrees at serialization without re-reading getters', () => {
	let reads = 0;
	const shared = {
		get values() {
			reads += 1;
			return [0, -Infinity];
		},
	};
	const descriptor = {
		kind: 'record', name: 'Container',
		fields: { data: { type: { kind: 'list', item: { kind: 'unknown' } }, jsonName: 'payload' } },
	} as const;
	const result = encodeJsonValue({ data: [shared, shared, { toJSON: () => NaN }] }, descriptor);
	assert.equal(reads, 2);
	assert.deepEqual(errors(result).map(error => error.path), [
		'$.payload[0].values[1]', '$.payload[1].values[1]', '$.payload[2]',
	]);
	assert.deepEqual(encodeJsonValue({ data: [{ first: -0 }, [0, -0]] }, descriptor),
		Ok('{"payload":[{"first":-0},[0,-0]]}'));
});

test('JSON reports nested numeric paths after enum payloads and renamed record fields', () => {
	const descriptor = {
		kind: 'enum', name: 'Batch', variants: { Save: [
			{ kind: 'record', name: 'Data', fields: {
				group: { type: { kind: 'list', item: { kind: 'float' } }, jsonName: 'items' },
				weight: { kind: 'int' },
			} },
			{ kind: 'tuple', items: [{ kind: 'int' }, { kind: 'float' }] },
		] },
	} as const;
	const batch = { $tag: 'Save', $values: [{ group: [42, NaN], weight: 0.25 }, [Infinity, -Infinity]] };
	assert.deepEqual(errors(encodeJsonValue(batch, descriptor)).map(error => error.path), [
		'$.values[0].items[1]', '$.values[0].weight', '$.values[1][0]', '$.values[1][1]',
	]);
});

test('unknown numbers keep native getter order and paths through toJSON', () => {
	const reads: string[] = [];
	const descriptor = { kind: 'unknown' } as const;
	const source = {
		get first() {
			reads.push('first');
			return { toJSON(key: string) { reads.push('toJSON ' + key); return { items: [1, -0] }; } };
		},
		get second() {
			reads.push('second');
			assert.equal(encodeJsonValue(NaN, float).$tag, 'Err');
			return 42;
		},
	};
	assert.deepEqual(encodeJsonValue(source, descriptor), Ok('{"first":{"items":[1,-0]},"second":42}'));
	assert.deepEqual(reads, ['first', 'toJSON first', 'second']);
	const loop: unknown[] = [];
	loop.push(loop);
	assert.equal(encodeJsonValue(loop, descriptor).$tag, 'Err');
});

test('a parsed JSON number that overflowed cannot be re-encoded as null through Unknown', () => {
	const descriptor = { kind: 'unknown' } as const;
	const parsed = parseJson('1e400');
	assert.equal(parsed.$tag, 'Ok');
	assert.deepEqual(errors(encodeJsonValue(parsed.$values[0], descriptor)).map(error => error.path), ['$']);
	assert.deepEqual(encodeJsonValue(-0, descriptor), Ok('-0'));
	assert.deepEqual(encodeJsonValue({ value: null }, descriptor), Ok('{"value":null}'));
	assert.equal(encodeJsonValue(undefined, descriptor).$tag, 'Err');
});

test('unknown numbers report direct and nested failures in serialization order', () => {
	const values = [Infinity, { points: [NaN, 1, -Infinity] }, NaN];
	const descriptor = { kind: 'list', item: { kind: 'unknown' } } as const;
	assert.deepEqual(errors(encodeJsonValue(values, descriptor)).map(error => error.path), [
		'$[0]', '$[1].points[0]', '$[1].points[2]', '$[2]',
	]);
});

test('unknown numeric wrappers use JavaScript number conversion exactly once', () => {
	const descriptor = { kind: 'unknown' } as const;
	const reads: string[] = [];
	const sample = Object.assign(new Number(1), {
		[Symbol.toPrimitive](hint: string) {
			reads.push(hint);
			return -0;
		},
	});
	const data = {
		get value() {
			reads.push('value');
			return { toJSON: () => sample };
		},
	};
	assert.deepEqual(encodeJsonValue(data, descriptor), Ok('{"value":-0}'));
	assert.deepEqual(reads, ['value', 'number']);
	assert.deepEqual(errors(encodeJsonValue([new Number(NaN), new Number(Infinity)], descriptor)).map(error => error.path), ['$[0]', '$[1]']);
	const tag = { get() { throw new Error('unrelated tag'); } };
	const ordinary = Object.defineProperty({ amount: -0 }, Symbol.toStringTag, tag);
	const boxed = Object.defineProperty(new Number(-0), Symbol.toStringTag, tag);
	assert.deepEqual(encodeJsonValue([ordinary, boxed], descriptor), Ok('[{"amount":-0},-0]'));
});

test('an encoding reads each numeric descriptor kind once', () => {
	let reads = 0;
	const descriptor = { get kind(): 'int' | 'float' { return ++reads === 1 ? 'int' : 'float'; } };
	assert.equal(encodeJsonValue(0.5, descriptor).$tag, 'Err');
	assert.equal(reads, 1);
});

test('numeric validation and signed zero cross the deep descriptor walk boundary', () => {
	type Descriptor = import('../src/ffi.js').FfiTypeDescriptor;
	for (const depth of [0, 63, 64, 65, 80]) {
		const wrap = (value: unknown) => {
			let descriptor: Descriptor = { kind: 'record', name: 'Reading', fields: { samples: { kind: 'list', item: float }, opaque: { kind: 'unknown' } } };
			for (let i = 0; i < depth; i++) { descriptor = { kind: 'record', name: 'Outer', fields: { value: descriptor } }; value = { value }; }
			return { descriptor, value };
		};
		const prefix = '$' + '.value'.repeat(depth);
		const good = wrap({ samples: [-0, 0], opaque: { amount: -0 } });
		const encoded = encodeJsonValue(good.value, good.descriptor);
		assert.equal(encoded.$tag, 'Ok');
		assert.match(encoded.$values[0], /"samples":\[-0,0\],"opaque":\{"amount":-0\}/u);
		const bad = wrap({ samples: [1, Infinity, -Infinity], opaque: { amount: 1 } });
		assert.deepEqual(errors(encodeJsonValue(bad.value, bad.descriptor)).map(issue => issue.path), [prefix + '.samples[1]', prefix + '.samples[2]']);
		assert.deepEqual(errors(decodeJsonValue(bad.value, bad.descriptor)).map(issue => issue.path), [prefix + '.samples[1]', prefix + '.samples[2]']);
		const opaque = wrap({ samples: [1], opaque: { amount: NaN } });
		assert.deepEqual(errors(encodeJsonValue(opaque.value, opaque.descriptor)).map(issue => issue.path), [prefix + '.opaque.amount']);
	}
});

test('Unknown numeric checking does not probe unrelated Proxy metadata', () => {
	const reads: string[] = [];
	const target = { x: -0 };
	const value = new Proxy(target, {
		has(raw, key) { reads.push(`has ${String(key)}`); if (key === Symbol.toStringTag) raw.x = 42; return Reflect.has(raw, key); },
		get(raw, key, receiver) { if (key === Symbol.toStringTag) reads.push('get tag'); return Reflect.get(raw, key, receiver); },
	});
	assert.deepEqual(encodeJsonValue(value, { kind: 'unknown' }), Ok('{"x":-0}'));
	assert.deepEqual(reads, []);
});

test('shallow and deep custom array callbacks preserve index coercion and bracket paths', () => {
	type Descriptor = import('../src/ffi.js').FfiTypeDescriptor;
	for (const depth of [0, 80]) {
		const reads: string[] = [];
		const input = [1];
		const index = { toString() { reads.push('index'); return 'custom'; } };
		input.forEach = callback => Reflect.apply(callback, undefined, [NaN, index, input]);
		let descriptor: Descriptor = { kind: 'list', item: float };
		let value: unknown = input;
		for (let i = 0; i < depth; i++) { descriptor = { kind: 'record', name: 'Outer', fields: { value: descriptor } }; value = { value }; }
		assert.deepEqual(errors(encodeJsonValue(value, descriptor)).map(error => error.path), ['$' + '.value'.repeat(depth) + '[custom]']);
		assert.deepEqual(reads, ['index']);
	}
});

test('a late Unknown does not force boxed-number probes on earlier typed records', t => {
	const items = { kind: 'list', item: { kind: 'record', name: 'Item', fields: { n: int } } } as const;
	const descriptor = { kind: 'record', name: 'Batch', fields: { items, extra: { kind: 'unknown' } } } as const;
	const extra = new Number(Infinity);
	const apply = t.mock.method(Reflect, 'apply');
	const result = encodeJsonValue({ items: [{ n: 1 }, { n: 2 }], extra }, descriptor);
	const probes = apply.mock.calls.filter(call => call.arguments[0] === Number.prototype.valueOf);
	assert.deepEqual(errors(result).map(issue => issue.path), ['$.extra']);
	assert.ok(probes.every(call => call.arguments[1] === extra));
});

test('a late opaque getter cannot introduce array iteration during number checking', () => {
	const items = { kind: 'list', item: { kind: 'record', name: 'Item', fields: { n: int } } } as const;
	const descriptor = { kind: 'record', name: 'Batch', fields: { items, extra: { kind: 'unknown' } } } as const;
	const original = Array.prototype[Symbol.iterator];
	let calls = 0;
	let result: ReturnType<typeof encodeJsonValue>;
	try {
		result = encodeJsonValue({
			items: [{ n: 1 }],
			get extra() {
				Array.prototype[Symbol.iterator] = function () {
					calls++;
					throw new Error('unexpected iterator');
				};
				return { value: 42 };
			},
		}, descriptor);
	} finally {
		Array.prototype[Symbol.iterator] = original;
	}
	assert.equal(calls, 0);
	assert.deepEqual(result, { $tag: 'Ok', $values: ['{"items":[{"n":1}],"extra":{"value":42}}'] });
});

test('cached NumberData brands never cache or duplicate numeric conversion', () => {
	const descriptor = { kind: 'unknown' } as const;
	const original = Number.prototype.valueOf;
	let conversions = 0;
	const boxed = new Number(-0);
	try {
		Number.prototype.valueOf = function () { conversions++; return Reflect.apply(original, this, []); };
		assert.deepEqual(encodeJsonValue(boxed, descriptor), Ok('-0'));
		assert.deepEqual(encodeJsonValue(boxed, descriptor), Ok('-0'));
		assert.equal(conversions, 2);
	} finally { Number.prototype.valueOf = original; }
});

test('typed encoding errors do not write failed members or trigger inherited setters', () => {
	type Descriptor = import('../src/ffi.js').FfiTypeDescriptor;
	const key = '__viruneTestInvalidJsonField';
	let writes = 0;
	Object.defineProperty(Object.prototype, key, { configurable: true, set() { writes++; throw new Error('invalid field was written'); } });
	try {
		for (const depth of [0, 80]) for (const kind of ['record', 'map'] as const) {
			let descriptor: Descriptor = kind === 'record' ? { kind, name: 'Payload', fields: { [key]: { kind: 'bigint' } } } : { kind, key: { kind: 'string' }, value: { kind: 'bigint' } };
			let value: unknown = kind === 'record' ? { [key]: 1n } : new Map([[key, 1n]]);
			for (let i = 0; i < depth; i++) { descriptor = { kind: 'record', name: 'Outer', fields: { value: descriptor } }; value = { value }; }
			assert.deepEqual(errors(encodeJsonValue(value, descriptor)).map(error => error.path), ['$' + '.value'.repeat(depth) + '.' + key]);
		}
		assert.equal(writes, 0);
	} finally { Reflect.deleteProperty(Object.prototype, key); }
});

test('shallow and deep custom forEach callbacks return undefined', () => {
	type Descriptor = import('../src/ffi.js').FfiTypeDescriptor;
	for (const depth of [0, 80]) for (const kind of ['list', 'tuple'] as const) {
		const input = [1, 2];
		const items = [int, int];
		const owner = kind === 'list' ? input : items;
		Object.defineProperty(owner, 'forEach', { value(callback: (item: unknown, index: number, array: unknown) => unknown) {
			if (callback(owner[0], 0, owner) === undefined) callback(owner[1], 1, owner);
		} });
		let descriptor: Descriptor = kind === 'list' ? { kind, item: int } : { kind, items };
		let value: unknown = input;
		for (let i = 0; i < depth; i++) { descriptor = { kind: 'record', name: 'Outer', fields: { value: descriptor } }; value = { value }; }
		const encoded = encodeJsonValue(value, descriptor);
		assert.equal(encoded.$tag, 'Ok');
		let output: unknown = JSON.parse(encoded.$values[0]);
		for (let i = 0; i < depth; i++) output = (output as { value: unknown }).value;
		assert.deepEqual(output, [1, 2]);
	}
});

test('nested options preserve numeric validation across both descriptor traversals', () => {
	function nest(value: unknown, type: FfiTypeDescriptor, depth: number) {
		for (let i = 0; i < depth; i++) {
			value = Some(value);
			type = { kind: 'option', value: type };
		}
		return { value, type };
	}
	for (const depth of [0, 63, 64, 96, 2048]) {
		const item = nest(-0, float, depth);
		assert.deepEqual(encodeJsonValue(item.value, item.type), Ok('-0'));
		const list = nest([0.5, 1, Infinity], { kind: 'list', item: int }, depth);
		const descriptor = {
			kind: 'record', name: 'Sample', fields: {
				first: float, counts: { type: list.type, jsonName: 'sizes' }, last: float,
			},
		} as const;
		const invalid = encodeJsonValue({ first: NaN, counts: list.value, last: -Infinity }, descriptor);
		assert.deepEqual(errors(invalid).map(({ path, expected }) => [path, expected]), [
			['$.first', 'finite Float'], ['$.sizes[0]', 'Int'], ['$.sizes[2]', 'Int'], ['$.last', 'finite Float'],
		]);
		let calls = 0;
		const opaque = nest({ toJSON() { calls++; return { values: [-0, Infinity] }; } }, { kind: 'unknown' }, depth);
		assert.deepEqual(errors(encodeJsonValue(opaque.value, opaque.type)).map(issue => issue.path), ['$.values[1]']);
		assert.equal(calls, 1);
	}
});
