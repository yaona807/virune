import assert from 'node:assert/strict';
import test from 'node:test';
import { streamCollect, streamFilter, streamMap, streamTake } from '@virune/runtime';
import * as stdlib from '../src/stream.js';

const runtime = { collect: streamCollect, filter: streamFilter, map: streamMap, take: streamTake };

for (const [name, stream] of [['runtime', runtime], ['stdlib', stdlib]] as const) {
	test(`${name} Stream.take does not open a source for a nonpositive limit`, async () => {
		const source = {
			[Symbol.asyncIterator](): AsyncIterator<number> {
				return assert.fail('source was opened');
			},
		};
		for (const limit of [-1, 0]) {
			assert.deepEqual(await stream.collect(stream.take(source, limit)), []);
		}
	});

	test(`${name} Stream.take closes the source after the last selected value`, async () => {
		const visits: number[] = [];
		let closed = 0;
		async function* source() {
			try {
				yield 1;
				yield 2;
				yield 3;
				throw new Error('past limit');
			} finally {
				closed++;
			}
		}
		const mapped = stream.map(source(), async value => {
			visits.push(value);
			return value * 2;
		});
		const limited = stream.take(stream.filter(mapped, value => value > 2), 2);
		assert.deepEqual(visits, []);
		assert.deepEqual(await stream.collect(limited), [4, 6]);
		assert.deepEqual(visits, [1, 2, 3]);
		assert.equal(closed, 1);
	});

	test(`${name} Stream.take preserves in-range failures and early consumer exit`, async () => {
		const failure = new Error('source failed');
		let closed = 0;
		async function* source() {
			try {
				yield 1;
				throw failure;
			} finally {
				closed++;
			}
		}
		await assert.rejects(stream.collect(stream.take(source(), 2)), error => error === failure);
		assert.equal(closed, 1);
		for await (const value of stream.take(source(), 2)) {
			assert.equal(value, 1);
			break;
		}
		assert.equal(closed, 2);
	});
}
