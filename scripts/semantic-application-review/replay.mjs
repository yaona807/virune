// Offline re-scoring. No compiler build, dynamic import of subjects or execution.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cases, sha, subjectsSha256 } from './subjects.mjs';
import { collect } from './facts.mjs';
import { allocation, packet } from './packets.mjs';
import { evaluate, expectations, expectationsSha256, summarize } from './score.mjs';
import { review } from './review.mjs';

export const reference = JSON.parse(readFileSync(new URL('./reference.json', import.meta.url)));
const digest = data => sha(JSON.stringify(data) + '\n');

export function replay(ref, data) {
	assert.equal(ref.schemaVersion, 1);
	assert.equal(ref.subjectsSha256, subjectsSha256);
	assert.equal(ref.expectationsSha256, expectationsSha256);
	assert.equal(ref.allocationSha256, sha(readFileSync(new URL('./allocation.json', import.meta.url))));
	assert.deepEqual(ref.rows.map(r => r[0]), cases.map(c => c.id));
	const { modelSha256, digests, responses } = ref;
	const decisions = ref.rows.map(([id, status, ...values]) => {
		assert.equal(status, 'confirmed');
		assert.equal(values.length, ref.flags.length);
		assert(values.every(x => [null, 0, 1].includes(x)));
		const flags = Object.fromEntries(ref.flags.map((key, i) => [key, values[i] === null ? null : !!values[i]]));
		const { baseSupplier, headSupplier, wrongQuantities } = expectations.get(id);
		const supplier = baseSupplier !== headSupplier;
		const price = !!wrongQuantities.length;
		return { id, status, supplier, price, either: supplier || price, first: wrongQuantities[0] ?? null, flags };
	});
	const group = name => decisions.filter((_, i) => cases[i].group === name);
	const report = {
		schemaVersion: 1, experimental: true, subjectsSha256, modelSha256, digests, expectationsSha256,
		pilot: summarize(group('pilot')), reserved: summarize(group('reserved')), decisions,
	};
	assert.equal(digest(report), ref.scoreSha256);
	const index = responses.map(({ id, bytes, sha256 }) => ({ id, bytes, sha256 }));
	assert.equal(digest(index), ref.indexSha256);
	if (data) {
		assert.equal(digest(evaluate(data)), ref.scoreSha256);
		for (const [i, { id, arm }] of allocation.entries()) {
			const text = packet(data.rows.find(r => r.subject.id === id), arm);
			assert.deepEqual(index[i], { id, bytes: Buffer.byteLength(text), sha256: sha(text) });
		}
	}
	return { ...report, reviewer: review(decisions, responses) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	assert(process.argv.length === 2 || process.argv.length === 3);
	const { decisions, ...summary } = replay(reference, process.argv[2] ? collect(process.argv[2]) : undefined);
	console.log(JSON.stringify(summary));
}
