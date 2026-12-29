// Rejoin files from one trusted local run. A record with no observations
// cannot be counted as an unchanged or successful repair.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha } from './programs.mjs';
import { subjects } from './subjects.mjs';
import { domain, smoke } from './trials.mjs';

export function results(dir, name, methods) {
	const { rows, ...meta } = subjects(name);
	const digests = {};
	let modelSha256, stubSha256;
	for (const method of methods) {
		assert(['static', 'smoke', 'full'].includes(method) && !Object.hasOwn(digests, method));
		const bytes = readFileSync(join(dir, name + '-' + method + '.json'));
		const r = JSON.parse(bytes);
		digests[method] = sha(bytes);
		assert.equal(r.schemaVersion, 1);
		assert(r.experimental === true && r.method === method);
		for (const [k, v] of Object.entries(meta)) assert.equal(r[k], v);
		assert.match(r.modelSha256, /^[a-f0-9]{64}$/u);
		modelSha256 ??= r.modelSha256;
		assert.equal(r.modelSha256, modelSha256);
		if (method !== 'static') {
			assert.match(r.stubSha256, /^[a-f0-9]{64}$/u);
			stubSha256 ??= r.stubSha256;
			assert.equal(r.stubSha256, stubSha256);
			assert.deepEqual(r.inputs, method === 'smoke' ? smoke : domain);
		}
		assert.deepEqual(r.observations.map(o => o.id), rows.map(row => row.id));
		for (const [i, item] of r.observations.entries()) {
			const row = rows[i];
			assert.equal(item.task, row.task);
			for (const side of ['base', 'head']) assert.equal(item[side].sourceSha256, sha(row[side]));
			row[method] = item;
		}
	}
	return { ...meta, modelSha256, stubSha256, digests, rows };
}

export function expand(item, count) {
	if (!item || item.unavailable || !item.emittedSha256) return null;
	assert.match(item.emittedSha256, /^[a-f0-9]{64}$/u);
	assert.equal(item.errors.length, 0);
	assert(Array.isArray(item.index) && Array.isArray(item.outcomes));
	assert.equal(item.index.length, count);
	assert.equal(new Set(item.index).size, item.outcomes.length);
	for (const entry of item.outcomes) {
		assert.equal(typeof entry.threw, 'boolean');
		assert(entry.threw ? entry.value === null : Number.isSafeInteger(entry.value));
		assert(Array.isArray(entry.calls));
		for (const call of entry.calls) {
			assert(Array.isArray(call));
			assert(['request', 'stock'].includes(call[0]) ? call.length === 1
				: ['book', 'preview', 'notify'].includes(call[0]) && call.length === 2 && Number.isSafeInteger(call[1]));
		}
	}
	return item.index.map(i => {
		assert(Number.isSafeInteger(i) && i >= 0 && i < item.outcomes.length);
		return item.outcomes[i];
	});
}
