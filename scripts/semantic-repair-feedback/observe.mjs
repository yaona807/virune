// Measure separately from the business oracle. Static mode executes no subjects.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha } from './programs.mjs';
import { subjects } from './subjects.mjs';
import { domain, smoke } from './trials.mjs';
import { buildDemoIdentity } from '../demo-semantic-evidence.mjs';

const args = process.argv.slice(2);
const reverse = args.at(-1) === '--reverse';
if (reverse) args.pop();
const [method, group, mode, ...extra] = args;
const local = method === '--probe-local';
assert(!extra.length && (local ? ['smoke', 'full'].includes(mode) : method === 'static' && mode === undefined));
const { rows, ...meta } = subjects(group);
const reporter = ['./observe.mjs', './programs.mjs', './subjects.mjs', './trials.mjs', './static.mjs', './local.mjs'];
const modelSha256 = sha(JSON.stringify([buildDemoIdentity(), ...reporter.map(path => sha(readFileSync(new URL(path, import.meta.url))))]));
const runner = local ? await import('./local.mjs') : await import('./static.mjs');
const observations = [];
for (const row of reverse ? rows.toReversed() : rows) {
	const item = { id: row.id, task: row.task };
	for (const side of ['base', 'head']) {
		const source = row[side];
		try {
			const facts = local ? await runner.exercise(group, row.id, side, mode) : runner.inspect(source);
			item[side] = { sourceSha256: sha(source), ...facts };
		} catch {
			item[side] = { sourceSha256: sha(source), unavailable: true };
			process.exitCode = 1;
		}
	}
	observations.push(item);
}
if (reverse) observations.reverse();
console.log(JSON.stringify({
	schemaVersion: 1, experimental: true, ...meta, modelSha256, method: mode ?? method,
	...(local ? { stubSha256: runner.stubSha256, inputs: mode === 'full' ? domain : smoke } : {}),
	observations,
}));
