// Compact, separate derived measurements. Retain the full observation files.
// Use trusted local results only. This validates identity, not authenticity.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pairs, corpusSha256, sha } from './inputs.mjs';
import { screen } from './rank.mjs';

const [phase, directory, selected = 'reserved', ...extra] = process.argv.slice(2);
const subjects = pairs.filter(pair => pair.group === selected || String(pair.pr) === selected);
assert(['signals', 'omissions'].includes(phase) && directory && subjects.length && !extra.length);
let modelSha256;
const records = subjects.map(pair => {
	const observations = {};
	function read(task) {
		const bytes = readFileSync(join(directory, pair.pr + '-' + task + '.json'));
		const row = JSON.parse(bytes);
		assert.equal(row.pr, pair.pr);
		assert.equal(row.task, task);
		assert.equal(row.corpusSha256, corpusSha256);
		assert.match(row.modelSha256, /^[0-9a-f]{64}$/u);
		modelSha256 ??= row.modelSha256;
		assert.equal(row.modelSha256, modelSha256);
		assert(['observed', 'missing-base-project', 'unavailable'].includes(row.status));
		observations[task] = { status: row.status, sha256: sha(bytes) };
		if (row.status === 'observed') {
			assert(row.facts);
			return row.facts;
		}
		return null;
	}
	if (phase === 'signals') {
		const checks = { base: read('base'), head: read('head') };
		const signals = screen(pair, { ...checks, api: read('api'), lexical: read('lexical'), probe: read('probe') });
		return {
			pr: pair.pr, observations, ...signals, headReached: checks.head?.reached ?? [],
			baseErrors: checks.base?.errors.length ?? null, headErrors: checks.head?.errors.length ?? null,
		};
	}
	const outcomes = pair.edits.map(([path], index) => {
		const trial = read('omit-' + index);
		if (!trial) return null;
		assert.equal(trial.path, path);
		// Only derived measures. The original check file has all reported error coordinates.
		const codes = [...new Set(trial.errors.map(error => error.code))].sort();
		return { path, inputs: trial.inputs, errorCount: trial.errors.length, codes, reached: trial.reached };
	});
	return { pr: pair.pr, observations, outcomes };
});
console.log(JSON.stringify({ phase, modelSha256, corpusSha256, records }));
