// Recount the predeclared arrays. Equal lengths or equal net count changes
// need not mean equal observed facts. Each field has its OWN equality classes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import reference from './reference.json' with { type: 'json' };
import capture from './capture.json' with { type: 'json' };
import observations from './observations.json' with { type: 'json' };

const { fields, states, tasks } = observations;
const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && args[0] === '--verify'));
if (args.length) {
	// One full report per task in order. Verify fixed bytes before parsing,
	// then recompute every per-field equality class using exact JSON values.
	const chunks = [];
	let bytes = 0;
	for await (const chunk of process.stdin) {
		bytes += chunk.length;
		assert(bytes <= 8 * 1024 * 1024);
		chunks.push(chunk);
	}
	const records = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)).split('\n');
	assert(records.pop() === '' && records.length === tasks.length);
	const classes = fields.map(() => new Map([['[]', 0]]));
	for (const [task, record] of records.entries()) {
		assert(createHash('sha256').update(record).digest('hex') === tasks[task][2]);
		const report = JSON.parse(record);
		for (const [i, field] of fields.entries()) {
			const value = ['entered', 'exited'].includes(field) ? report.experimentalCheckedSourceClosure[field] : report[field];
			assert(Array.isArray(value));
			const key = JSON.stringify(value);
			if (!classes[i].has(key)) classes[i].set(key, classes[i].size);
			assert.equal(classes[i].get(key), tasks[task][3][i]);
		}
	}
}

const state = new Map();
for (const [i, { commits }] of states.entries()) {
	for (const commit of commits) {
		assert(!state.has(commit));
		state.set(commit, i);
	}
}
const visited = new Set();
function observation(left, right) {
	const idx = tasks.findIndex(([a, b]) => a === state.get(left) && b === state.get(right));
	assert(idx !== -1, 'No project observation for a material pair');
	const labels = tasks[idx][3];
	assert.equal(labels.length, fields.length);
	visited.add(idx);
	return labels;
}

const result = {};
for (const { head, test, common, parents, changes } of capture.requests) {
	const review = observation(common, head);
	const variants = { naive: observation(capture.base, head) };
	if (parents[1] === head && parents.length === 2) {
		variants[parents[0] === capture.base ? 'test' : 'history'] = observation(parents[0], test);
	}
	for (const [arm, labels] of Object.entries(variants)) {
		const summary = result[arm] ??= { pairs: 0, any: 0, withoutScopeEdits: 0,
			fields: Object.fromEntries(fields.map(field => [field, 0])) };
		summary.pairs++;
		let different = false;
		for (const [i, name] of fields.entries()) {
			if (review[i] !== labels[i]) {
				summary.fields[name]++;
				different = true;
			}
		}
		if (different) {
			summary.any++;
			if (!reference.deltas[changes.review].length) summary.withoutScopeEdits++;
		}
	}
}
assert.equal(visited.size, tasks.length);
const replay = args.length ? 'verified-report-bytes' : 'observation-ledger-only';
console.log(JSON.stringify({ replay, states: states.length, tasks: tasks.length, result }, null, 2));
