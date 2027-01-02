import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { Err, None, Ok, Some, encodeFfiValue, intAdd, intDivide, listAll, listAny, listFilter, listFind, listFlatMap, listFold, listGet, listMap, parallelTry, rootTaskContext, validateFfiValue, viruneEquals } from '../src/index.js';

test('Int checks safe arithmetic', () => {
	assert.equal(intAdd(1, 2), 3);
	assert.throws(() => intDivide(1, 0), /division by zero/);
});

test('List access returns Option', () => {
	assert.deepEqual(listGet([1], 0), Some(1));
	assert.equal(listGet([1], 2).$tag, 'None');
});

test('List callbacks receive only the values in their Virune signatures', () => {
	const input = Object.freeze([1, 2, 3]);
	const calls: number[][] = [];
	const matches = (...args: number[]) => {
		calls.push(args);
		return args[0] === 2;
	};
	assert.deepEqual(listFilter(input, matches), [2]);
	assert.deepEqual(calls.splice(0), [[1], [2], [3]]);
	assert.equal(listAny(input, matches), true);
	assert.deepEqual(calls.splice(0), [[1], [2]]);
	assert.equal(listAll(input, matches), false);
	assert.deepEqual(calls.splice(0), [[1]]);
	assert.deepEqual(listFind(input, matches), Some(2));
	assert.deepEqual(calls.splice(0), [[1], [2]]);
	assert.deepEqual(listFlatMap(input, (...args) => args), [1, 2, 3]);
	assert.equal(listFold(input, 0, (total, n, scale = 2) => total + n * scale), 12);
});

test('List.map does not supply array indices as an optional radix', () => {
	assert.deepEqual(listMap(['11', '12', '13', '14'], Number.parseInt), [11, 12, 13, 14]);
});

test('List.map and List.flatMap visit present indices once and retain the initial range', () => {
	const input = [1, 2, 3];
	delete input[1];
	const indices: number[] = [];
	const mapped = listMap(input, value => {
		indices.push(value);
		if (value === 1) input.push(4);
		return value * 2;
	});
	assert.deepEqual(indices, [1, 3]);
	assert.equal(mapped.length, 3);
	assert.equal(1 in mapped, false);
	assert.equal(mapped[0], 2);
	assert.equal(mapped[2], 6);

	const nested = [1, 2, 3];
	delete nested[1];
	const flatInput = [2, 4, 6];
	delete flatInput[1];
	assert.deepEqual(listFlatMap(flatInput, value => {
		if (value === 2) flatInput.push(5);
		return value === 2 ? nested : [value];
	}), [1, 3, 6]);
});

test('List.find distinguishes a matching Unit from no match', () => {
	const units = [undefined, undefined] as const;
	assert.deepEqual(listFind(units, () => true), Some(undefined));
	assert.deepEqual(listFind(units, () => false), None);
	assert.deepEqual(listFind([], () => assert.fail('empty list')), None);
	assert.deepEqual(listFind([None], () => true), Some(None));
});

test('List.find keeps its initial range and the value seen by the predicate', () => {
	const values = [1, 2];
	const result = listFind(values, value => {
		if (value === 1) values.push(3);
		return value === 3;
	});
	assert.equal(result, None);
	assert.deepEqual(listFind(values, value => {
		values[0] = 4;
		return value === 1;
	}), Some(1));
});

test('List.find calls its predicate in order and stops at the first match', () => {
	const visited: (number | undefined)[] = [];
	const values = [1, 2, undefined, 3];
	const found = listFind(values, value => {
		visited.push(value);
		return value === undefined || value === 3;
	});
	assert.deepEqual(visited, [1, 2, undefined]);
	assert.deepEqual(found, Some(undefined));
	assert.throws(() => listFind(values, () => { throw new Error('stop'); }), /stop/);
});

test('equality preserves primitive identity before structural comparison', () => {
	const values = [null, undefined, true, false, 0, -0, NaN, 1, '1', '', Symbol('a'), Symbol('a'), () => 1, () => 1];
	for (const left of values) {
		for (const right of values) {
			assert.equal(viruneEquals(left, right), Object.is(left, right));
			assert.equal(viruneEquals([left], [right]), Object.is(left, right));
		}
		assert.equal(viruneEquals(left, {}), false);
		assert.equal(viruneEquals({}, left), false);
	}
});

test('deep equality supports records and lists', () => {
	assert.equal(viruneEquals({ a: [1, 2] }, { a: [1, 2] }), true);
});

test('parallelTry returns Err(NaN) after a sibling observes cancellation', async () => {
	const { durationMilliseconds, sleep } = await import('../src/index.js');
	const result = await parallelTry(rootTaskContext(), {
		sibling: async child => {
			await sleep(child, durationMilliseconds(200));
			assert.fail('the sibling should be cancelled');
		},
		failure: async () => Err(Number.NaN),
	});
	assert.deepEqual(result, Err(Number.NaN));
});

test('mapParallel matches NaN cancellation and keeps distinct signed zero rejections', async () => {
	const { mapParallel, TaskCancelledError } = await import('../src/index.js');
	const parent = new AbortController();
	await assert.rejects(mapParallel(rootTaskContext(parent.signal), [1], 1, async (_value, _index, child) => {
		parent.abort(Number.NaN);
		throw child.signal.reason;
	}), error => error instanceof TaskCancelledError && Number.isNaN(error.reason));

	const other = new AbortController();
	await assert.rejects(mapParallel(rootTaskContext(other.signal), [1], 1, async () => {
		other.abort(-0);
		throw 0;
	}), error => Object.is(error, 0));
});

test('parallelTry selects leftmost source error', async () => {
	const result = await parallelTry(rootTaskContext(), {
		first: async () => { await new Promise(resolve => setTimeout(resolve, 20)); return Err('first'); },
		second: async () => Err('second'),
		third: async () => Ok(3),
	});
	assert.deepEqual(result, Err('first'));
});


test('FFI conversion handles Option and records', () => {
	const descriptor = {
		kind: 'record' as const,
		name: 'User',
		fields: {
			name: { kind: 'string' as const },
			nickname: { kind: 'option' as const, value: { kind: 'string' as const } },
		},
	};
	const decoded = validateFfiValue({ name: 'Alice', nickname: null }, descriptor) as { name: string; nickname: { $tag: string } };
	assert.equal(Object.getPrototypeOf(decoded), null);
	assert.equal(decoded.nickname.$tag, 'None');
	assert.deepEqual(encodeFfiValue({ name: 'Alice', nickname: Some('Al') }, descriptor), { name: 'Alice', nickname: 'Al' });
	assert.deepEqual(encodeFfiValue({ name: 'Alice', nickname: None }, descriptor), { name: 'Alice', nickname: undefined });
});


test('FFI optional property metadata distinguishes missing and omitted values', () => {
	const descriptor = {
		kind: 'record' as const,
		name: 'OptionalUser',
		typeId: 'test:OptionalUser',
		fields: {
			name: { kind: 'string' as const },
			nickname: {
				type: { kind: 'option' as const, value: { kind: 'string' as const } },
				missingAsNone: true,
				omitWhenNone: true,
			},
		},
	};
	const decoded = validateFfiValue({ name: 'Alice' }, descriptor) as { nickname: { $tag: string } };
	assert.equal(decoded.nickname.$tag, 'None');
	assert.deepEqual(encodeFfiValue({ name: 'Alice', nickname: None }, descriptor), { name: 'Alice' });
});

test('List.uniqueBy keeps the first value for each structural key', async () => {
	const { listUniqueBy } = await import('../src/index.js');
	const values = [
		{ id: 1, name: 'first' },
		{ id: 1, name: 'duplicate' },
		{ id: 2, name: 'second' },
	];
	assert.deepEqual(listUniqueBy(values, value => value.id), [values[0], values[2]]);
});

test('List.uniqueBy distinguishes signed zero and keeps one Unit or NaN key', async () => {
	const { listUniqueBy } = await import('../src/index.js');
	const keys = [0, -0, undefined, NaN, -0, 0, undefined, NaN, 1, 1n, '1', true, 1n, true];
	const rows = keys.map((key, index) => ({ key, index }));
	const visits: number[] = [];
	const result = listUniqueBy(rows, row => {
		visits.push(row.index);
		return row.key;
	});
	assert.deepEqual(visits, rows.map(row => row.index));
	assert.deepEqual(result.map(row => row.index), [0, 1, 2, 3, 8, 9, 10, 11]);
});

test('List.uniqueBy preserves the first row for equal, separately allocated aggregate keys', async () => {
	const { listUniqueBy } = await import('../src/index.js');
	const rows = Array.from({ length: 256 }, (_, i) => ({ account: i % 64, visit: i }));
	const result = listUniqueBy(rows, row => ({ id: row.account, flags: [true, false] }));
	assert.deepEqual(result, rows.slice(0, 64));
	result.forEach((row, i) => assert.equal(row, rows[i]));
});

test('List.uniqueBy can distinguish keys without traversing their entire payload', async () => {
	const { listUniqueBy } = await import('../src/index.js');
	let payload: unknown = undefined;
	for (let index = 0; index < 12_000; index++) payload = [payload];
	const rows = Array.from({ length: 128 }, (_, index) => index);
	assert.deepEqual(listUniqueBy(rows, id => [id, payload]), rows);
});

test('FFI validation rejects unsafe integers', () => {
	assert.throws(() => validateFfiValue(Number.MAX_SAFE_INTEGER + 1, { kind: 'int' }), /does not match int/);
});

test('Map and Set operations return new collections', async () => {
	const { mapEmpty, mapHas, mapRemove, mapSet, mapSize, setAdd, setEmpty, setHas, setRemove, setSize } = await import('../src/index.js');
	const emptyMap = mapEmpty<string, number>();
	const map = mapSet(emptyMap, 'a', 1);
	assert.equal(mapSize(emptyMap), 0);
	assert.equal(mapSize(map), 1);
	assert.equal(mapHas(map, 'a'), true);
	assert.equal(mapHas(mapRemove(map, 'a'), 'a'), false);
	const emptySet = setEmpty<string>();
	const set = setAdd(emptySet, 'a');
	assert.equal(setSize(emptySet), 0);
	assert.equal(setSize(set), 1);
	assert.equal(setHas(set, 'a'), true);
	assert.equal(setHas(setRemove(set, 'a'), 'a'), false);
});

test('cloneValue and stringCodePoints preserve Virune value semantics', async () => {
	const { cloneValue, stringCodePoints } = await import('../src/index.js');
	const source = { nested: [1, 2] };
	const copy = cloneValue(source);
	assert.deepEqual(copy, source);
	assert.notEqual(copy, source);
	assert.notEqual(copy.nested, source.nested);
	assert.deepEqual(stringCodePoints('😀a'), ['😀', 'a']);
});

test('Option, Result and Validation collection helpers preserve source order', async () => {
	const { optionCollect, resultCollectErrors, validationCollect } = await import('../src/index.js');
	assert.deepEqual(optionCollect([Some(1), Some(2)]), Some([1, 2]));
	assert.equal(optionCollect([Some(1), None]).$tag, 'None');
	assert.deepEqual(resultCollectErrors<number, string>([Ok(1), Err('a'), Err('b')]), Err(['a', 'b']));
	assert.deepEqual(validationCollect<number, string>([Ok(1), Err(['first']), Err(['second'])]), Err(['first', 'second']));
});

test('Unicode string operations use code points rather than UTF-16 code units', async () => {
	const { stringAt, stringLength, stringSlice } = await import('../src/index.js');
	assert.equal(stringLength('😀a'), 2);
	assert.deepEqual(stringAt('😀a', 0), Some('😀'));
	assert.equal(stringSlice('😀ab', 0, Some(2)), '😀a');
});

test('empty String separators split and replace at code point boundaries', async () => {
	const { stringCodePoints, stringReplace, stringSplit } = await import('../src/index.js');
	for (const value of ['', 'abc', 'éÿ', 'Ā桜', '😀', 'a😀e\u0301', '🧑‍💻', '\ud800x\udc00']) {
		const points = stringCodePoints(value);
		assert.deepEqual(stringSplit(value, ''), points);
		assert.equal(stringReplace(value, '', '|'), [...points.map(point => '|' + point), '|'].join(''));
	}
	assert.deepEqual(stringSplit('😀x😀', '😀'), ['', 'x', '']);
	assert.equal(stringReplace('😀x😀', '😀', '-'), '-x-');
	assert.equal(stringReplace('😀', '', '$$'), '$😀$');
	assert.equal(stringReplace('😀', '', '$&'), '😀');
});

test('Task timeout, retry, bounded parallelism and supervision are deterministic', async () => {
	const { durationMilliseconds, durationSeconds, taskMapParallelBuiltin, taskRetryBuiltin, taskSuperviseBuiltin, taskTimeoutBuiltin } = await import('../src/index.js');
	const context = rootTaskContext();
	const timeout = await taskTimeoutBuiltin(durationMilliseconds(5), async child => {
		await new Promise((resolve, reject) => {
			const timer = setTimeout(resolve, 50);
			child.signal.addEventListener('abort', () => { clearTimeout(timer); reject(child.signal.reason); }, { once: true });
		});
		return 1;
	}, context);
	assert.equal(timeout.$tag, 'Err');

	let attempts = 0;
	const retry = await taskRetryBuiltin<number, string>(3, durationMilliseconds(0), async () => {
		attempts++;
		return attempts < 3 ? Err('retry') : Ok(7);
	}, context);
	assert.deepEqual(retry, Ok(7));

	let active = 0;
	let maximum = 0;
	const mapped = await taskMapParallelBuiltin([1, 2, 3, 4], 2, async value => {
		active++;
		maximum = Math.max(maximum, active);
		await new Promise(resolve => setTimeout(resolve, 5));
		active--;
		return value * 2;
	}, context);
	assert.deepEqual(mapped, [2, 4, 6, 8]);
	assert.equal(maximum, 2);

	let restarts = 0;
	const supervised = await taskSuperviseBuiltin(3, durationSeconds(1), durationMilliseconds(0), async restart => {
		restarts = restart;
		if (restart < 2) throw new Error('restart');
		return 9;
	}, context);
	assert.deepEqual(supervised, Ok(9));
	assert.equal(restarts, 2);
});

test('Stream pipelines remain lazy until collected', async () => {
	const { streamCollect, streamFilter, streamFromList, streamMap, streamTake } = await import('../src/index.js');
	const stream = streamTake(streamFilter(streamMap(streamFromList([1, 2, 3, 4]), value => value * 2), value => value > 4), 1);
	assert.deepEqual(await streamCollect(stream), [6]);
});

test('resource cleanup preserves the primary failure and all cleanup failures', async () => {
	const { ResourceCleanupError, runDefers, runDefersAsync } = await import('../src/index.js');
	const primary = new Error('primary');
	assert.throws(
		() => runDefers([
			() => { throw new Error('first'); },
			() => { throw new Error('second'); },
		], primary),
		(error: unknown) => error instanceof ResourceCleanupError && error.primary === primary && error.cleanupErrors.map(String).join('|').includes('second'),
	);
	await assert.rejects(
		runDefersAsync([
			async () => { throw new Error('async'); },
		], primary),
		(error: unknown) => error instanceof ResourceCleanupError && error.primary === primary && error.cleanupErrors.length === 1,
	);
});

test('Task.race observes first settlement while Task.firstOk observes first fulfillment', async () => {
	const { taskFirstOk, taskRace } = await import('../src/index.js');
	const context = rootTaskContext();
	await assert.rejects(taskRace(context, [
		async () => { throw new Error('first failure'); },
		async () => { await new Promise(resolve => setTimeout(resolve, 10)); return 2; },
	]), /first failure/);
	assert.equal(await taskFirstOk(context, [
		async () => { throw new Error('ignored failure'); },
		async () => 3,
	]), 3);
});

test('Task.race and Task.firstOk leave the selected operation live and settle every sibling', async () => {
	const { taskFirstOk, taskRace } = await import('../src/index.js');
	for (const choose of [taskRace, taskFirstOk]) {
		const parent = new AbortController();
		const handle = { closed: false };
		const events: string[] = [];
		const result = await choose(rootTaskContext(parent.signal), [
			async child => {
				await new Promise<void>(resolve => child.signal.addEventListener('abort', () => {
					events.push('sibling cancelled');
					resolve();
				}, { once: true }));
				await Promise.resolve();
				events.push('sibling settled');
				return handle;
			},
			async child => {
				child.signal.addEventListener('abort', () => { handle.closed = true; }, { once: true });
				return handle;
			},
		]);
		assert.strictEqual(result, handle);
		assert.deepEqual(events, ['sibling cancelled', 'sibling settled']);
		assert.equal(result.closed, false);
		parent.abort();
		assert.equal(result.closed, false);
	}
});

test('Task.race preserves the first rejection without cancelling its source', async () => {
	const { taskRace } = await import('../src/index.js');
	const failure = new Error('selected rejection');
	const cancelled: number[] = [];
	await assert.rejects(taskRace(rootTaskContext(), [0, 1].map(index => async child => {
		child.signal.addEventListener('abort', () => { cancelled.push(index); }, { once: true });
		throw failure;
	})), error => error === failure);
	assert.deepEqual(cancelled, [1]);
});

test('Task.firstOk cancels earlier failures and retains aggregate failure order', async () => {
	const { taskFirstOk } = await import('../src/index.js');
	const failures = [new Error('first'), new Error('second')];
	for (const success of [true, false]) {
		const cancelled: number[] = [];
		const chosen = taskFirstOk(rootTaskContext(), failures.map((failure, index) => async child => {
			child.signal.addEventListener('abort', () => { cancelled.push(index); }, { once: true });
			if (index === 1 && success) return 42;
			throw failure;
		}));
		if (success) {
			assert.equal(await chosen, 42);
			assert.deepEqual(cancelled, [0]);
		} else {
			await assert.rejects(chosen, error => {
				assert.ok(error instanceof AggregateError);
				assert.deepEqual(error.errors, failures);
				return true;
			});
			assert.deepEqual(cancelled, [0, 1]);
		}
	}
});

test('cancelling a queued Task.race or Task.firstOk skips every operation', async () => {
	const { taskFirstOk, taskRace, TaskCancelledError } = await import('../src/index.js');
	for (const choose of [taskRace, taskFirstOk]) {
		const parent = new AbortController();
		const reason = new Error('stopped before dispatch');
		const calls: number[] = [];
		const chosen = choose(rootTaskContext(parent.signal), [0, 1, 2].map(index => async () => calls.push(index)));
		parent.abort(reason);
		await assert.rejects(chosen, error => error instanceof TaskCancelledError && error.reason === reason);
		assert.deepEqual(calls, []);
		assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
	}
});

test('Task selectors read host array accessors once and preserve cancellation during enumeration', async () => {
	const { taskRaceBuiltin, taskFirstOkBuiltin, TaskCancelledError } = await import('../src/index.js');
	for (const choose of [taskRaceBuiltin, taskFirstOkBuiltin]) {
		let reads = 0;
		const changing: (() => Promise<number>)[] = [];
		Object.defineProperty(changing, 0, { get() { const value = ++reads; return async () => value * 10; } });
		assert.equal(await choose(changing, rootTaskContext()), 10);
		assert.equal(reads, 1);
		const parent = new AbortController();
		let calls = 0;
		const aborting: (() => Promise<number>)[] = [];
		Object.defineProperty(aborting, 0, { get() { parent.abort('during enumeration'); return async () => ++calls; } });
		await assert.rejects(choose(aborting, rootTaskContext(parent.signal)), error => error instanceof TaskCancelledError && error.reason === 'during enumeration');
		assert.equal(calls, 0);
		assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
		const failed = new AbortController();
		const throwing = [async () => ++calls];
		Object.defineProperty(throwing, 1, { get() { throw new Error('cannot read operation'); } });
		await assert.rejects(choose(throwing, rootTaskContext(failed.signal)), /cannot read operation/u);
		assert.equal(calls, 0);
		assert.equal(getEventListeners(failed.signal, 'abort').length, 0);
		for (const index of [0, 1]) {
			const sparse = new Array<() => Promise<number>>(2);
			sparse[index] = async () => 17;
			assert.equal(await choose(sparse, rootTaskContext()), undefined);
		}
	}
});

test('a queued parallel try cannot replace cancellation with a child Err', async () => {
	const { TaskCancelledError } = await import('../src/index.js');
	const parent = new AbortController();
	const reason = new Error('stopped before dispatch');
	const calls: string[] = [];
	const result = parallelTry(rootTaskContext(parent.signal), {
		left: async () => Err(calls.push('left')),
		right: async () => Ok(calls.push('right')),
	});
	parent.abort(reason);
	await assert.rejects(result, error => error instanceof TaskCancelledError && error.reason === reason);
	assert.deepEqual(calls, []);
	assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
});

test('parent cancellation reaches every pending Task.race and Task.firstOk operation', async () => {
	const { taskFirstOk, taskRace } = await import('../src/index.js');
	for (const choose of [taskRace, taskFirstOk]) {
		const parent = new AbortController();
		const reason = new Error('parent stopped');
		const causes: unknown[] = [];
		const chosen = choose(rootTaskContext(parent.signal), [0, 1, 2].map(() => child => new Promise<never>((_, reject) => {
			child.signal.addEventListener('abort', () => {
				causes.push(child.signal.reason);
				reject(child.signal.reason);
			}, { once: true });
		})));
		await Promise.resolve();
		parent.abort(reason);
		await assert.rejects(chosen, error => choose === taskRace ? error === reason : error instanceof AggregateError);
		assert.equal(causes.length, 3);
		for (const cause of causes) assert.strictEqual(cause, reason);
	}
});

test('Task.parallel cancels siblings, waits for settlement, and reports the leftmost rejection', async () => {
	const { parallel } = await import('../src/index.js');
	const events: string[] = [];
	await assert.rejects(parallel(rootTaskContext(), {
		first: async child => {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => { events.push('first-failed'); reject(new Error('first')); }, 5);
				child.signal.addEventListener('abort', () => { clearTimeout(timer); events.push('first-aborted'); reject(child.signal.reason); }, { once: true });
			});
		},
		second: async child => {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => { events.push('second-complete'); resolve(); }, 100);
				child.signal.addEventListener('abort', () => { clearTimeout(timer); events.push('second-aborted'); reject(new Error('second')); }, { once: true });
			});
		},
	}), /first/);
	assert.equal(events[0], 'first-failed');
	assert.equal(events.includes('second-aborted'), true);
});

test('Task timeout and retry reject invalid timer ranges', async () => {
	const { durationMilliseconds, retry, withTimeout } = await import('../src/index.js');
	const context = rootTaskContext();
	await assert.rejects(withTimeout(context, Number.POSITIVE_INFINITY, async () => 1), /finite value/);
	await assert.rejects(retry(context, {
		attempts: 2,
		delay: durationMilliseconds(1),
		backoffFactor: Number.POSITIVE_INFINITY,
	}, async () => Err('retry')), /finite non-negative number/);
});

test('Bytes and MutableBytes support binary round-trips without aliasing', async () => {
	const {
		bytesFromHex,
		bytesReadInt32,
		bytesToHex,
		bytesWriteInt32,
		mutableBytesFromBytes,
		mutableBytesSet,
		mutableBytesToBytes,
	} = await import('../src/index.js');
	const source = bytesFromHex('00000000');
	assert.equal(source.$tag, 'Ok');
	if (source.$tag !== 'Ok') return;
	const written = bytesWriteInt32(source.$values[0], 0, 0x1020304, 'BigEndian');
	assert.equal(written.$tag, 'Ok');
	if (written.$tag !== 'Ok') return;
	assert.equal(bytesToHex(written.$values[0]), '01020304');
	assert.deepEqual(bytesReadInt32(written.$values[0], 0, 'BigEndian'), Ok(0x1020304));
	const mutable = mutableBytesFromBytes(written.$values[0]);
	assert.deepEqual(mutableBytesSet(mutable, 0, 255), Ok(undefined));
	const frozen = mutableBytesToBytes(mutable);
	assert.equal(bytesToHex(frozen), 'ff020304');
	mutable[0] = 0;
	assert.equal(bytesToHex(frozen), 'ff020304');
});

test('Unicode grapheme and normalization APIs distinguish code points from user-perceived characters', async () => {
	const { stringGraphemeLength, stringGraphemes, stringNormalizeNfc, stringNormalizeNfd } = await import('../src/index.js');
	assert.equal(stringGraphemeLength('👨‍👩‍👧‍👦'), 1);
	assert.deepEqual(stringGraphemes('e\u0301'), ['e\u0301']);
	assert.equal(stringNormalizeNfc('e\u0301'), 'é');
	assert.equal(stringNormalizeNfd('é'), 'e\u0301');
});

test('fixed-width integer constructors enforce exact ranges', async () => {
	const { int8Create, int64Create, uint8Create, uint64Create } = await import('../src/index.js');
	assert.deepEqual(int8Create(-128), Ok(-128));
	assert.equal(int8Create(128).$tag, 'Err');
	assert.deepEqual(uint8Create(255), Ok(255));
	assert.equal(uint8Create(-1).$tag, 'Err');
	assert.deepEqual(int64Create((1n << 63n) - 1n), Ok((1n << 63n) - 1n));
	assert.equal(int64Create(1n << 63n).$tag, 'Err');
	assert.deepEqual(uint64Create((1n << 64n) - 1n), Ok((1n << 64n) - 1n));
	assert.equal(uint64Create(1n << 64n).$tag, 'Err');
});

test('Virune Map and Set use structural equality and nominal type identity', async () => {
	const { makeRecord, mapGet, mapSet, mapEmpty, setFrom, setHas } = await import('../src/index.js');
	const first = makeRecord({ value: 'A' }, 'test:Key');
	const same = makeRecord({ value: 'A' }, 'test:Key');
	const otherType = makeRecord({ value: 'A' }, 'test:OtherKey');
	assert.equal(setHas(setFrom([first]), same), true);
	assert.equal(setHas(setFrom([first]), otherType), false);
	assert.deepEqual(mapGet(mapSet(mapEmpty(), first, 7), same), Some(7));
});

test('JSON and FFI preserve Bytes, collection semantics, and nominal runtime type IDs', async () => {
	const { decodeJsonValue, encodeJsonValue, validateFfiValue } = await import('../src/index.js');
	const descriptor = {
		kind: 'record' as const,
		name: 'Payload',
		typeId: 'test:Payload',
		fields: {
			data: { kind: 'bytes' as const },
			labels: { kind: 'set' as const, item: { kind: 'string' as const } },
		},
	};
	const decoded = decodeJsonValue({ data: 'QQ==', labels: ['a', 'a'] }, descriptor);
	assert.equal(decoded.$tag, 'Ok');
	if (decoded.$tag !== 'Ok') return;
	const value = decoded.$values[0] as { readonly data: Uint8Array; readonly labels: ReadonlySet<string>; readonly $type?: string };
	assert.equal(value.$type, 'test:Payload');
	assert.deepEqual([...value.data], [65]);
	assert.equal(value.labels.size, 1);
	const encoded = encodeJsonValue(value, descriptor);
	assert.equal(encoded.$tag, 'Ok');
	if (encoded.$tag === 'Ok') assert.deepEqual(JSON.parse(encoded.$values[0]), { data: 'QQ==', labels: ['a'] });
	const ffi = validateFfiValue({ data: new Uint8Array([65]), labels: new Set(['x']) }, descriptor) as { readonly $type?: string };
	assert.equal(ffi.$type, 'test:Payload');
});

test('JSON record decoders preserve own fields and nominal metadata without inheriting object properties', async () => {
	const { decodeJsonValue, decodeRecord, decodeString, makeRecord } = await import('../src/index.js');
	const fields = { ['__proto__']: 'text', constructor: 'other' };
	const plain = decodeRecord({ ['__proto__']: decodeString, constructor: decodeString })(fields);
	assert.deepEqual(plain, Ok(makeRecord(fields)));
	const descriptor = {
		kind: 'record', name: 'Names', typeId: 'model:Names',
		fields: { ['__proto__']: { kind: 'string' }, constructor: { kind: 'string' } },
	} as const;
	const result = decodeJsonValue(fields, descriptor);
	assert.equal(result.$tag, 'Ok');
	if (result.$tag === 'Ok') {
		const value = result.$values[0];
		const expected = makeRecord(fields, descriptor.typeId);
		assert.deepEqual(value, expected);
		assert.equal(Object.getPrototypeOf(value), null);
		assert.deepEqual(Object.getOwnPropertyDescriptor(value, '$type'), Object.getOwnPropertyDescriptor(expected, '$type'));
	}
	const unnamed = decodeJsonValue(fields, { kind: 'record', name: descriptor.name, fields: descriptor.fields });
	assert.equal(unnamed.$tag, 'Ok');
	if (unnamed.$tag === 'Ok') {
		const fallback = makeRecord(fields, descriptor.name);
		assert.deepEqual(Object.getOwnPropertyDescriptor(unnamed.$values[0], '$type'), Object.getOwnPropertyDescriptor(fallback, '$type'));
	}
});

test('JSON record lists enumerate only current own enumerable descriptor fields in order', async () => {
	const { decodeJsonValue } = await import('../src/index.js');
	const fields = Object.assign(Object.create({ inherited: { kind: 'string' } }), {
		label: { type: { kind: 'string' }, jsonName: 'display' },
		count: { kind: 'int' },
	});
	Object.defineProperty(fields, 'hidden', { value: { kind: 'bool' } });
	const descriptor = { kind: 'list', item: { kind: 'record', name: 'Row', strict: true, fields } } as const;
	const rows = [{ display: 'a', count: 0 }, { display: 'b', count: 1 }];
	assert.equal(decodeJsonValue(rows, descriptor).$tag, 'Ok');
	fields.enabled = { kind: 'bool' };
	const result = decodeJsonValue([rows[0], { display: false, count: 1.5, extra: true }], descriptor);
	assert.equal(result.$tag, 'Err');
	if (result.$tag === 'Err') {
		assert.deepEqual(result.$values[0].map(error => error.path), [
			'$[0].enabled', '$[1].display', '$[1].count', '$[1].enabled', '$[1].extra',
		]);
	}
});

test('JSON record decoders skip inherited getters even for renamed scalar fields', async () => {
	const { decodeJsonValue, decodeRecord, decodeString } = await import('../src/index.js');
	const source = Object.create({ get label() { throw new Error('inherited getter called'); } });
	const descriptor = {
		kind: 'record', name: 'Row', fields: { title: { type: { kind: 'string' }, jsonName: 'label' } },
	} as const;
	const direct = decodeRecord({ label: decodeString });
	for (const result of [direct(source), decodeJsonValue(source, descriptor)]) {
		assert.equal(result.$tag, 'Err');
		if (result.$tag === 'Err') assert.deepEqual(result.$values[0].map(error => error.path), ['$.label']);
	}
	Object.defineProperty(source, 'label', { value: 'own', enumerable: true });
	assert.equal(direct(source).$tag, 'Ok');
	assert.equal(decodeJsonValue(source, descriptor).$tag, 'Ok');
});

test('JSON scalar fields preserve exact values, conversion boundaries and nested errors', async () => {
	const { decodeJsonValue, makeRecord } = await import('../src/index.js');
	const row = {
		kind: 'record', name: 'Sample', fields: {
			count: { type: { kind: 'int' }, jsonName: 'n' },
			label: { kind: 'string' }, flag: { kind: 'bool' }, weight: { kind: 'float' },
			note: { kind: 'option', value: { kind: 'string' } },
		},
	} as const;
	const value = { n: Number.MAX_SAFE_INTEGER, label: '', flag: false, weight: -0, note: 'a' };
	assert.deepEqual(decodeJsonValue(value, row), Ok(makeRecord({
		count: value.n, label: '', flag: false, weight: -0, note: Some('a'),
	}, 'Sample')));
	const result = decodeJsonValue([value, {
		n: Number.MAX_SAFE_INTEGER + 1, label: null, flag: 0, weight: '1', note: false,
	}], { kind: 'list', item: row });
	assert.equal(result.$tag, 'Err');
	if (result.$tag === 'Err') {
		assert.deepEqual(result.$values[0].map(error => error.path), [
			'$[1].n', '$[1].label', '$[1].flag', '$[1].weight', '$[1].note',
		]);
	}
});

test('JSON record decoding uses the descriptors present at the start of each record', async () => {
	const { decodeJsonValue, makeRecord } = await import('../src/index.js');
	let textRead = false;
	const fields = {
		label: { kind: 'string' } as const,
		get value(): { kind: 'string' } | { kind: 'int' } {
			return textRead ? { kind: 'string' } : { kind: 'int' };
		},
	};
	const source = {
		get label() { textRead = true; return 'initial'; },
		value: 7,
	};
	const descriptor = { kind: 'record', name: 'Pair', fields } as const;
	assert.deepEqual(decodeJsonValue(source, descriptor), Ok(makeRecord({ label: 'initial', value: 7 }, 'Pair')));
});

test('JSON records preserve renamed fields, defaults, and strict diagnostic paths', async () => {
	const { decodeJsonValue, encodeJsonValue } = await import('../src/index.js');
	const descriptor = {
		kind: 'record' as const,
		name: 'Payload',
		fields: {
			label: { type: { kind: 'string' as const }, jsonName: 'display_name' },
			count: { type: { kind: 'int' as const }, hasDefault: true, defaultValue: 0 },
			active: { kind: 'bool' as const },
		},
	};
	const input = { display_name: 'test', active: false, extra: true };
	const decoded = decodeJsonValue(input, descriptor);
	assert.equal(decoded.$tag, 'Ok');
	if (decoded.$tag === 'Ok') {
		assert.deepEqual(encodeJsonValue(decoded.$values[0], descriptor), Ok('{"display_name":"test","count":0,"active":false}'));
	}
	const rejected = decodeJsonValue({ ...input, display_name: 1 }, { ...descriptor, strict: true });
	assert.equal(rejected.$tag, 'Err');
	if (rejected.$tag === 'Err') {
		assert.deepEqual(rejected.$values[0].map(error => error.path), ['$.display_name', '$.extra']);
	}
});

test('nominal runtime types remain distinct and hashed collections preserve insertion order', async () => {
	const { makeRecord, mapEmpty, mapEntries, mapGet, mapSet, viruneEquals: equals } = await import('../src/index.js');
	const leftType = makeRecord({ value: 1 }, 'test:Left');
	const rightType = makeRecord({ value: 1 }, 'test:Right');
	assert.equal(equals(leftType, rightType), false);

	const first = makeRecord({ id: 1 }, 'test:Key');
	const second = makeRecord({ id: 2 }, 'test:Key');
	const third = makeRecord({ id: 3 }, 'test:Key');
	let map = mapEmpty();
	map = mapSet(map, first, 'first');
	map = mapSet(map, second, 'second');
	map = mapSet(map, third, 'third');
	assert.deepEqual(mapEntries(map).map(([key]) => (key as { id: number }).id), [1, 2, 3]);
	assert.deepEqual(mapGet(map, makeRecord({ id: 2 }, 'test:Key')), Some('second'));
});

test('structural hashing ignores shared references in immutable values', async () => {
	const { ViruneMap, ViruneSet } = await import('../src/collections.js');
	const { makeRecord, viruneHash } = await import('../src/index.js');
	const token = () => Object.freeze(makeRecord({ value: 42 }, 'test:Token'));
	const shared = token();
	const dag = Object.freeze([shared, shared]);
	const tree = Object.freeze([token(), token()]);
	assert.equal(viruneEquals(dag, tree), true);
	assert.equal(viruneHash(dag), viruneHash(tree));

	const map = new ViruneMap([[dag, 'first']]);
	assert.equal(map.get(tree), 'first');
	const middle = Object.freeze([token()]);
	const replaced = new ViruneMap([[dag, 'first'], [middle, 'middle'], [tree, 'last']]);
	assert.equal(replaced.size, 2);
	assert.equal(replaced.get(dag), 'last');
	assert.equal(replaced.keys().next().value, tree);
	assert.deepEqual([...replaced.values()], ['last', 'middle']);

	const set = new ViruneSet([dag, middle, tree]);
	assert.equal(set.size, 2);
	assert.equal(set.has(dag), true);
	assert.equal(set.values().next().value, tree);
});

test('Map and Set construction distinguish hash collisions without reordering duplicates', async () => {
	const { ViruneMap, ViruneSet } = await import('../src/collections.js');
	const { makeRecord, viruneHash } = await import('../src/index.js');
	// These distinct string keys have the same Virune hash.
	const left = 'costarring';
	const right = 'liquid';
	assert.equal(viruneHash(left), viruneHash(right));
	const map = new ViruneMap([[left, 1], ['middle', 2], [right, 3], [left, 4]]);
	assert.deepEqual([...map], [[left, 4], ['middle', 2], [right, 3]]);
	assert.equal(map.get(left), 4);
	assert.equal(map.get(right), 3);
	assert.deepEqual([...new ViruneSet([left, 'middle', right, left])], [left, 'middle', right]);

	const first = makeRecord({ id: 1 }, 'test:Key');
	const last = makeRecord({ id: 1 }, 'test:Key');
	const other = makeRecord({ id: 1 }, 'test:OtherKey');
	const structural = new ViruneMap([[first, 1], [other, 2], [last, 3]]);
	assert.equal(structural.size, 2);
	assert.equal(structural.keys().next().value, last);
	assert.equal(structural.get(first), 3);
	assert.equal(structural.get(other), 2);
	assert.equal(new ViruneSet([first, other, last]).values().next().value, last);
});

test('Map iteration preserves distinct signed zero keys through updates and equality', async () => {
	const { ViruneMap, mapEntries, mapKeys, mapRemove, mapSet, mapValues } = await import('../src/collections.js');
	const map = new ViruneMap([[0, 12], [-0, 34]]);
	assert.equal(map.size, 2);
	assert.equal(map.get(0), 12);
	assert.equal(map.get(-0), 34);
	assert.deepEqual(mapEntries(map), [[0, 12], [-0, 34]]);
	assert.deepEqual(mapKeys(map), [0, -0]);
	assert.deepEqual(mapValues(map), [12, 34]);
	const seen: number[] = [];
	map.forEach((value, key, source) => {
		assert.equal(source, map);
		assert.equal(value, map.get(key));
		seen.push(key);
	});
	assert.deepEqual(seen, [0, -0]);
	assert.deepEqual([...mapSet(map, 1, 56)], [[0, 12], [-0, 34], [1, 56]]);
	assert.deepEqual([...mapRemove(map, 0)], [[-0, 34]]);
	assert.equal(viruneEquals(map, new ViruneMap(map)), true);
	assert.equal(viruneEquals(map, new ViruneMap([[0, 34], [-0, 12]])), false);
});

test('Set iteration retains signed zero identity and order through derived sets', async () => {
	const { setAdd, setFrom, setRemove, setToList } = await import('../src/collections.js');
	const set = setFrom([-0, 0, -0]);
	assert.equal(set.size, 2);
	assert.deepEqual(setToList(set), [-0, 0]);
	assert.deepEqual([...set.keys()], [-0, 0]);
	assert.deepEqual([...set.values()], [-0, 0]);
	assert.deepEqual([...set.entries()], [[-0, -0], [0, 0]]);
	const seen: number[] = [];
	set.forEach((value, key, source) => {
		assert.equal(source, set);
		assert.equal(value, key);
		seen.push(value);
	});
	assert.deepEqual(seen, [-0, 0]);
	assert.deepEqual([...setAdd(set, 1)], [-0, 0, 1]);
	assert.deepEqual([...setRemove(set, 0)], [-0]);
	assert.deepEqual([...setFrom([-0])], [-0]);
});

test('Task.timeout cancels and settles the child before returning', async () => {
	const { durationMilliseconds, taskTimeoutBuiltin } = await import('../src/index.js');
	let aborted = false;
	let settled = false;
	const startedAt = Date.now();
	const result = await taskTimeoutBuiltin(durationMilliseconds(5), async child => {
		await new Promise<void>((_resolve, reject) => {
			child.signal.addEventListener('abort', () => {
				aborted = true;
				setTimeout(() => {
					settled = true;
					reject(child.signal.reason);
				}, 15);
			}, { once: true });
		});
	}, rootTaskContext());
	assert.equal(result.$tag, 'Err');
	assert.equal(aborted, true);
	assert.equal(settled, true);
	assert.ok(Date.now() - startedAt >= 15);
});

test('Task.mapParallel cancels siblings and waits for their cleanup', async () => {
	const { taskMapParallelBuiltin } = await import('../src/index.js');
	let siblingAborted = false;
	let siblingSettled = false;
	await assert.rejects(taskMapParallelBuiltin([0, 1], 2, async (_value, index, child) => {
		if (index === 1) {
			await new Promise(resolve => setTimeout(resolve, 5));
			throw new Error('mapper failed');
		}
		return await new Promise<number>((_resolve, reject) => {
			child.signal.addEventListener('abort', () => {
				siblingAborted = true;
				setTimeout(() => {
					siblingSettled = true;
					reject(child.signal.reason);
				}, 15);
			}, { once: true });
		});
	}, rootTaskContext()), /mapper failed/u);
	assert.equal(siblingAborted, true);
	assert.equal(siblingSettled, true);
});

test('Task.race observes synchronous failures after starting all siblings', async () => {
	const { taskRace } = await import('../src/index.js');
	let siblingStarted = false;
	await assert.rejects(taskRace(rootTaskContext(), [
		() => { throw new Error('synchronous failure'); },
		async child => {
			siblingStarted = true;
			await new Promise<void>((_resolve, reject) => child.signal.addEventListener('abort', () => reject(child.signal.reason), { once: true }));
		},
	]), /synchronous failure/u);
	assert.equal(siblingStarted, true);
});

test('FFI decoder rejects getters, cycles, sparse arrays, and class instances', () => {
	const getter = Object.defineProperty({}, 'name', { enumerable: true, get: () => 'Alice' });
	assert.throws(() => validateFfiValue(getter, { kind: 'record', name: 'User', fields: { name: { kind: 'string' } } }), /accessor properties are not accepted/);
	const cycle: unknown[] = [];
	cycle.push(cycle);
	assert.throws(() => validateFfiValue(cycle, { kind: 'list', item: { kind: 'list', item: { kind: 'unknown' } } }), /cyclic value is not supported/);
	const sparse = new Array(2); sparse[1] = 'x';
	assert.throws(() => validateFfiValue(sparse, { kind: 'list', item: { kind: 'string' } }), /sparse arrays are not supported/);
	class User { public name = 'Alice'; }
	assert.throws(() => validateFfiValue(new User(), { kind: 'record', name: 'User', fields: { name: { kind: 'string' } } }), /does not match record/);
});

test('JSON encoding keeps own names on records, mapped fields and string maps', async () => {
	const { encodeJsonValue } = await import('../src/index.js');
	const text = { kind: 'string' } as const;
	const value = { ['__proto__']: 'own', constructor: 'name', toString: 'text' };
	const expected = Ok('{"__proto__":"own","constructor":"name","toString":"text"}');
	assert.deepEqual(encodeJsonValue(value, {
		kind: 'record', name: 'Names', fields: { ['__proto__']: text, constructor: text, toString: text },
	}), expected);
	assert.deepEqual(encodeJsonValue({ label: 'own', constructor: 'name', toString: 'text' }, {
		kind: 'record', name: 'Mapped', fields: { label: { type: text, jsonName: '__proto__' }, constructor: text, toString: text },
	}), expected);
	assert.deepEqual(encodeJsonValue(new Map(Object.entries(value)), {
		kind: 'map', key: text, value: text,
	}), expected);
});

test('FFI encoder defines __proto__ as a normal own property', () => {
	const fields = Object.create(null) as Record<string, { readonly kind: 'string' }>;
	Object.defineProperty(fields, '__proto__', { value: { kind: 'string' as const }, enumerable: true });
	const value = Object.create(null) as Record<string, unknown>;
	Object.defineProperty(value, '__proto__', { value: 'safe', enumerable: true });
	const descriptor = { kind: 'record' as const, name: 'Payload', fields };
	const encoded = encodeFfiValue(value, descriptor) as Record<string, unknown>;
	assert.equal(Object.getPrototypeOf(encoded), Object.prototype);
	assert.equal(Object.hasOwn(encoded, '__proto__'), true);
	assert.equal(encoded.__proto__, 'safe');
});

test('record decoders retain own __proto__ fields including mapped defaults', async () => {
	const { decodeJsonValue, decodeRecord, decodeString } = await import('../src/json.js');
	const source = { ['__proto__']: 'own' };
	const text = { kind: 'string' } as const;
	const direct = decodeRecord<{ __proto__: string }>({ ['__proto__']: decodeString });
	for (const result of [
		direct(source),
		decodeJsonValue(source, { kind: 'record', name: 'Names', fields: { ['__proto__']: text } }),
		decodeJsonValue({}, { kind: 'record', name: 'Names', fields: {
			['__proto__']: { type: text, jsonName: 'label', hasDefault: true, defaultValue: 'own' },
		} }),
	]) {
		assert.equal(result.$tag, 'Ok');
		const value = result.$values[0] as Record<string, unknown>;
		assert.equal(Object.getPrototypeOf(value), null);
		assert.deepEqual(Object.entries(value), [['__proto__', 'own']]);
	}
});

test('JSON record fields never promote inherited members during encoding or decoding', async () => {
	const { decodeJsonValue, decodeRecord, decodeString, decodeOption, decodeUnknown, encodeJsonValue } = await import('../src/json.js');
	const text = { kind: 'string' } as const;
	const unknown = { kind: 'unknown' } as const;
	const option = { kind: 'option', value: text } as const;
	const keys = ['__proto__', 'constructor', 'toString', 'ordinary'];
	const own = Object.fromEntries(keys.map(key => [key, 'own ' + key]));
	const inherited = Object.create(own) as Record<string, unknown>;
	const descriptor = { kind: 'record', name: 'Names' } as const;
	const fields = Object.fromEntries(keys.map(key => [key, text]));
	const direct = decodeRecord<Record<string, unknown>>(Object.fromEntries(keys.map(key => [key, decodeString])), { strict: true });
	const typeId = 'project:types#Names';
	const nominal = decodeJsonValue(own, { ...descriptor, typeId, strict: true, fields });
	for (const result of [direct(own), nominal]) {
		assert.equal(result.$tag, 'Ok');
		const value = result.$values[0] as Record<string, unknown>;
		assert.equal(Object.getPrototypeOf(value), null);
		assert.deepEqual(Object.entries(value), Object.entries(own));
	}
	assert.equal(nominal.$tag, 'Ok');
	const nominalValue = nominal.$values[0] as Record<string, unknown>;
	assert.equal(nominalValue.$type, typeId);
	assert.equal(Object.getOwnPropertyDescriptor(nominalValue, '$type')?.enumerable, false);
	const map = { kind: 'map', key: text, value: text } as const;
	const mapValue = decodeJsonValue(own, map);
	assert.equal(mapValue.$tag, 'Ok');
	assert.deepEqual(encodeJsonValue(mapValue.$values[0], map), Ok(JSON.stringify(own)));
	assert.deepEqual(encodeJsonValue(new Map(Object.entries(own)), map), Ok(JSON.stringify(own)));
	const nested = { ['__proto__']: { safe: 42 } };
	assert.deepEqual(encodeJsonValue(nested, { ...descriptor, fields: { ['__proto__']: unknown } }), Ok(JSON.stringify(nested)));
	for (const key of keys) {
		const mapped = { ...descriptor, fields: { label: { type: text, jsonName: key } } };
		const withDefault = { ...descriptor, fields: { [key]: { type: text, jsonName: 'label', hasDefault: true, defaultValue: 'default' } } };
		const directOption = decodeRecord<Record<string, unknown>>({ [key]: decodeOption(decodeUnknown) });
		const directUnknown = decodeRecord<Record<string, unknown>>({ [key]: decodeUnknown });
		const present = decodeJsonValue({ [key]: 'present' }, mapped);
		assert.equal(present.$tag, 'Ok');
		assert.equal((present.$values[0] as Record<string, unknown>).label, 'present');
		assert.deepEqual(encodeJsonValue({ label: 'present' }, mapped), Ok(JSON.stringify({ [key]: 'present' })));
		const presentOption = directOption(own);
		assert.equal(presentOption.$tag, 'Ok');
		assert.deepEqual((presentOption.$values[0] as Record<string, unknown>)[key], Some(own[key]));
		const explicitNone = decodeJsonValue({ [key]: null }, { ...descriptor, fields: { [key]: option } });
		assert.equal(explicitNone.$tag, 'Ok');
		assert.deepEqual((explicitNone.$values[0] as Record<string, unknown>)[key], None);
		for (const input of [{}, inherited]) {
			for (const rejected of [
				decodeRecord<Record<string, unknown>>({ [key]: decodeString })(input),
				decodeJsonValue(input, { ...descriptor, fields: { [key]: text } }),
				decodeJsonValue(input, mapped),
				decodeJsonValue(input, { ...descriptor, fields: { [key]: option } }),
			]) {
				if (rejected.$tag !== 'Err') assert.fail('Expected a missing member diagnostic for ' + key);
				const diagnostic = rejected.$values[0][0]!;
				assert.equal(diagnostic.path, '$.' + key);
				assert.equal(diagnostic.actual, 'undefined');
			}
			const absent = directOption(input);
			assert.equal(absent.$tag, 'Ok');
			assert.deepEqual((absent.$values[0] as Record<string, unknown>)[key], None);
			for (const result of [directUnknown(input), decodeJsonValue(input, { ...descriptor, fields: { [key]: unknown } })]) {
				assert.equal(result.$tag, 'Ok');
				assert.equal((result.$values[0] as Record<string, unknown>)[key], undefined);
			}
			assert.deepEqual(encodeJsonValue(input, { ...descriptor, fields: { [key]: unknown } }), Ok('{}'));
			assert.deepEqual(encodeJsonValue(input, { ...descriptor, fields: { [key]: { type: text, jsonName: '__proto__' } } }), Ok('{}'));
		}
		for (const [input, expected] of [[{}, 'default'], [Object.create({ label: 'inherited' }), 'default'], [{ label: 'present' }, 'present']] as const) {
			const result = decodeJsonValue(input, withDefault);
			assert.equal(result.$tag, 'Ok');
			assert.equal((result.$values[0] as Record<string, unknown>)[key], expected);
		}
	}
});

test('JSON tagged variants require own tags, payloads and declared variant names', async () => {
	const { decodeJsonValue, encodeJsonValue } = await import('../src/json.js');
	const { makeVariant } = await import('../src/core.js');
	const text = { kind: 'string' } as const;
	const descriptor = { kind: 'enum', name: 'Choice', typeId: 'test:Choice', variants: { Choice: [text] } } as const;
	const inheritedVariants = { ...descriptor, variants: Object.create({ Other: [text] }) as typeof descriptor.variants };
	const pairs = [
		[{ tag: 'constructor', values: ['value'] }, { $tag: 'constructor', $values: ['value'] }, descriptor],
		[{ tag: 'toString', values: [] }, { $tag: 'toString', $values: [] }, descriptor],
		[{ tag: 'Other', values: ['value'] }, { $tag: 'Other', $values: ['value'] }, inheritedVariants],
		[Object.assign(Object.create({ tag: 'Choice' }), { values: ['value'] }), Object.assign(Object.create({ $tag: 'Choice' }), { $values: ['value'] }), descriptor],
		[Object.assign(Object.create({ values: ['value'] }), { tag: 'Choice' }), Object.assign(Object.create({ $values: ['value'] }), { $tag: 'Choice' }), descriptor],
		[{ tag: 'Choice', values: [] }, { $tag: 'Choice', $values: [] }, descriptor],
	] as const;
	for (const [wire, native, type] of pairs) {
		const decoded = decodeJsonValue(wire, type);
		const encoded = encodeJsonValue(native, type);
		assert.equal(decoded.$tag, 'Err');
		assert.equal(encoded.$tag, 'Err');
		if (decoded.$tag === 'Err' && encoded.$tag === 'Err') {
			assert.equal(decoded.$values[0][0]?.path, '$');
			assert.equal(encoded.$values[0][0]?.path, '$');
		}
	}
	const reserved = { ...descriptor, variants: { ['__proto__']: [text], constructor: [text], toString: [] } } as const;
	for (const [tag, values] of [['__proto__', ['value']], ['constructor', ['value']], ['toString', []]] as const) {
		const value = makeVariant(tag, values, descriptor.typeId);
		const decoded = decodeJsonValue({ tag, values }, reserved);
		assert.deepEqual(decoded, Ok(value));
		assert.deepEqual(encodeJsonValue(value, reserved), Ok(JSON.stringify({ tag, values })));
	}
	const result = { kind: 'result', value: text, error: text } as const;
	assert.deepEqual(decodeJsonValue({ tag: 'Ok', values: ['value'] }, result), Ok(Ok('value')));
	assert.deepEqual(encodeJsonValue(Err('error'), result), Ok('{"tag":"Err","values":["error"]}'));
});

test('JSON tagged variant payloads and metadata must contain each positional entry', async () => {
	const { decodeJsonValue, encodeJsonValue } = await import('../src/json.js');
	const { makeVariant } = await import('../src/core.js');
	const unit = { kind: 'unit' } as const;
	const descriptor = { kind: 'enum', name: 'Choice', variants: { Choice: [unit] } } as const;
	const hole = new Array(1);
	const inherited = Object.setPrototypeOf(new Array(1), Object.assign(Object.create(Array.prototype), { 0: null }));
	const inheritedDescriptor = Object.setPrototypeOf(new Array(1), Object.assign(Object.create(Array.prototype), { 0: unit }));
	for (const values of [hole, inherited]) {
		assert.equal(decodeJsonValue({ tag: 'Choice', values }, descriptor).$tag, 'Err');
		assert.equal(encodeJsonValue({ $tag: 'Choice', $values: values }, descriptor).$tag, 'Err');
	}
	for (const fields of [new Array(1), inheritedDescriptor, { length: 1, 0: unit }, null]) {
		const malformed = { ...descriptor, variants: { Choice: fields } } as typeof descriptor;
		assert.equal(decodeJsonValue({ tag: 'Choice', values: [null] }, malformed).$tag, 'Err');
		assert.equal(encodeJsonValue({ $tag: 'Choice', $values: [undefined] }, malformed).$tag, 'Err');
	}
	const own = makeVariant('Choice', [undefined], descriptor.name);
	assert.deepEqual(decodeJsonValue({ tag: 'Choice', values: [null] }, descriptor), Ok(own));
	assert.deepEqual(encodeJsonValue(own, descriptor), Ok('{"tag":"Choice","values":[null]}'));
});

test('JSON tagged encoding does not read the payload for an invalid tag', async () => {
	const { encodeJsonValue } = await import('../src/json.js');
	const descriptor = { kind: 'enum', name: 'Choice', variants: { Choice: [] } } as const;
	let reads = 0;
	const input = { $tag: 4, get $values() { reads++; throw new Error('unexpected payload read'); } };
	assert.equal(encodeJsonValue(input, descriptor).$tag, 'Err');
	assert.equal(reads, 0);
});


test('JSON recursive descriptors handle finite records and reject cyclic raw values', async () => {
	const { decodeJsonValue, encodeJsonValue } = await import('../src/json.js');
	type Descriptor = import('../src/ffi.js').FfiTypeDescriptor;
	const fields: Record<string, Descriptor> = {};
	const descriptor: Descriptor = { kind: 'record', name: 'Node', fields };
	fields.next = { kind: 'option', value: descriptor };
	const finite = decodeJsonValue({ next: { next: null } }, descriptor);
	assert.equal(finite.$tag, 'Ok');
	assert.deepEqual(encodeJsonValue(finite.$values[0], descriptor), Ok('{"next":{"next":null}}'));
	const cyclic: { next?: unknown } = {};
	cyclic.next = cyclic;
	const rejected = decodeJsonValue(cyclic, descriptor);
	assert.equal(rejected.$tag, 'Err');
	assert.ok(rejected.$values[0][0]?.path.startsWith('$.next'));
	const cyclicTyped: { next?: unknown } = {};
	cyclicTyped.next = Some(cyclicTyped);
	const rejectedEncoding = encodeJsonValue(cyclicTyped, descriptor);
	assert.equal(rejectedEncoding.$tag, 'Err');
	assert.ok(rejectedEncoding.$values[0][0]?.path.startsWith('$.next'));
});


test('JSON direct and deep descriptor walks preserve accessor and custom array callback behavior', async () => {
	const { decodeJsonValue, encodeJsonValue } = await import('../src/json.js');
	type Descriptor = import('../src/ffi.js').FfiTypeDescriptor;
	for (const depth of [0, 80]) {
		const wrap = (descriptor: Descriptor, value: unknown) => {
			for (let i = 0; i < depth; i++) { descriptor = { kind: 'record', name: 'Outer', fields: { value: descriptor } }; value = { value }; }
			return { descriptor, value };
		};
		const unwrap = (input: unknown): unknown => {
			for (let i = 0; i < depth; i++) input = (input as { value: unknown }).value;
			return input;
		};
		const list = [1, 2];
		list.forEach = callback => callback(7, 0, list);
		for (const direction of ['decode', 'encode'] as const) {
			let reads = 0;
			const listDescriptor: Descriptor = { get kind(): 'list' { assert.equal(++reads, 1); return 'list'; }, item: { kind: 'int' } };
			const wrapped = wrap(listDescriptor, list);
			const result = direction === 'decode' ? decodeJsonValue(wrapped.value, wrapped.descriptor) : encodeJsonValue(wrapped.value, wrapped.descriptor);
			assert.equal(result.$tag, 'Ok');
			assert.equal(reads, 1);
			assert.deepEqual(unwrap(direction === 'encode' ? JSON.parse(result.$values[0] as string) : result.$values[0]), [7]);
			const tupleItems: Descriptor[] = [{ kind: 'int' }, { kind: 'int' }];
			tupleItems.forEach = callback => callback(tupleItems[1]!, 1, tupleItems);
			const tuple = wrap({ kind: 'tuple', items: tupleItems }, [10, 20]);
			const tupleResult = direction === 'decode' ? decodeJsonValue(tuple.value, tuple.descriptor) : encodeJsonValue(tuple.value, tuple.descriptor);
			assert.equal(tupleResult.$tag, 'Ok');
			assert.deepEqual(unwrap(direction === 'encode' ? JSON.parse(tupleResult.$values[0] as string) : tupleResult.$values[0]), [20]);
		}
	}
});


test('deep JSON arrays retain native forEach ToLength semantics for proxies', async () => {
	const { decodeJsonValue, encodeJsonValue } = await import('../src/json.js');
	type Descriptor = import('../src/ffi.js').FfiTypeDescriptor;
	const withLength = (length: number | bigint) => new Proxy([1, 2, 3], { get(target, key, receiver) { return key === 'length' ? length : Reflect.get(target, key, receiver); } });
	for (const depth of [0, 80]) {
		const wrap = (value: unknown) => {
			let descriptor: Descriptor = { kind: 'list', item: { kind: 'int' } };
			for (let i = 0; i < depth; i++) { descriptor = { kind: 'record', name: 'Outer', fields: { value: descriptor } }; value = { value }; }
			return { descriptor, value };
		};
		const unwrap = (input: unknown): unknown => {
			for (let i = 0; i < depth; i++) input = (input as { value: unknown }).value;
			return input;
		};
		const fraction = wrap(withLength(2.5));
		const decoded = decodeJsonValue(fraction.value, fraction.descriptor);
		assert.equal(decoded.$tag, 'Ok');
		assert.deepEqual(unwrap(decoded.$values[0]), [1, 2]);
		const encoded = encodeJsonValue(fraction.value, fraction.descriptor);
		assert.equal(encoded.$tag, 'Ok');
		assert.deepEqual(unwrap(JSON.parse(encoded.$values[0])), [1, 2]);
		const bigint = wrap(withLength(2n));
		assert.throws(() => decodeJsonValue(bigint.value, bigint.descriptor), TypeError);
		assert.throws(() => encodeJsonValue(bigint.value, bigint.descriptor), TypeError);
	}
});


test('deep JSON tuple visits a descriptor slot before reading its corresponding value', async () => {
	const { decodeJsonValue, encodeJsonValue } = await import('../src/json.js');
	type Descriptor = import('../src/ffi.js').FfiTypeDescriptor;
	for (const depth of [0, 80]) for (const direction of ['decode', 'encode'] as const) {
		const values = [1];
		const items: Descriptor[] = [];
		Object.defineProperty(items, 0, { get() { values[0] = 42; return { kind: 'int' }; } });
		let descriptor: Descriptor = { kind: 'tuple', items };
		let value: unknown = values;
		for (let i = 0; i < depth; i++) { descriptor = { kind: 'record', name: 'Outer', fields: { value: descriptor } }; value = { value }; }
		const result = direction === 'decode' ? decodeJsonValue(value, descriptor) : encodeJsonValue(value, descriptor);
		assert.equal(result.$tag, 'Ok');
		let output: unknown = direction === 'encode' ? JSON.parse(result.$values[0] as string) : result.$values[0];
		for (let i = 0; i < depth; i++) output = (output as { value: unknown }).value;
		assert.deepEqual(output, [42]);
	}
});

test('List callback wrappers preserve native Array traversal and result construction', () => {
	class Items<T> extends Array<T> {}
	const subclass = new Items(1, 2);
	assert.ok(listMap(subclass, value => value) instanceof Items);
	assert.ok(listFlatMap(subclass, value => [value]) instanceof Items);

	const truncated = new Proxy([1, 2], {
		get(target, key, receiver) {
			return key === 'length' ? 1.7 : Reflect.get(target, key, receiver);
		},
	});
	assert.deepEqual(listMap(truncated, value => value), [1]);
	assert.deepEqual(listFlatMap(truncated, value => [value]), [1]);
	assert.deepEqual(listFind(truncated, value => value === 2), None);
	assert.deepEqual(listFlatMap([1], () => truncated), [1]);
});

test('List wrappers retain receivers supplied by custom array methods', () => {
	const context = { name: 'receiver' };
	const values = [1, 2];
	const hook = new Proxy(values, {
		get(target, key, receiver) {
			const method = Reflect.get(target, key, receiver);
			if (['map', 'filter', 'some', 'every', 'find', 'flatMap'].includes(String(key))) {
				return (callback: (...args: unknown[]) => unknown) => Reflect.apply(method, target, [callback, context]);
			}
			if (key === 'reduce') {
				return (callback: (...args: unknown[]) => unknown, initial: unknown) => target.reduce((state, item, index, all) => callback.call(context, state, item, index, all), initial);
			}
			return method;
		},
	});
	function matches(this: unknown, ...args: number[]) {
		return this === context && args.length === 1;
	}
	assert.deepEqual(listMap(hook, matches), [true, true]);
	assert.deepEqual(listFilter(hook, matches), [1, 2]);
	assert.equal(listAny(hook, matches), true);
	assert.equal(listAll(hook, matches), true);
	assert.deepEqual(listFind(hook, matches), Some(1));
	assert.deepEqual(listFlatMap(hook, function(this: unknown, ...args: number[]) {
		return this === context && args.length === 1 ? args : [];
	}), [1, 2]);
	assert.equal(listFold(hook, 0, function(this: unknown, state, value) {
		assert.equal(this, context);
		assert.equal(arguments.length, 2);
		return state + value;
	}), 3);
	const customFind = new Proxy([42], {
		get(target, key, receiver) {
			return key === 'find' ? (predicate: (value: number) => boolean) => {
				assert.equal(predicate(42), true);
				return undefined;
			} : Reflect.get(target, key, receiver);
		},
	});
	assert.deepEqual(listFind(customFind, () => true), None);
});
