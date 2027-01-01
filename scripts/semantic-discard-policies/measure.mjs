// Only the explicit local mode runs emitted fixture code. Never use it on
// a reviewed checkout. There are no path, program or requirement arguments.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectSuggestion, observeCandidate } from './observe.mjs';
import { digest, inputs, programs, programsSha256 } from './subjects.mjs';

const staticMethods = ['header', 'noDiscard', 'noEntryRequired', 'noRequired'];
const trialMethods = ['weak', 'returns', 'four', 'rangeReturns', 'range', 'withWitness'];

export function trialAnswers(policy, trials) {
	assert.ok(policy === 'critical' || policy === 'best');
	assert.deepEqual(trials.map(t => t.input), inputs);
	const returned = trial => !trial.threw && trial.result === (policy === 'critical' && trial.input === null ? 0 : 1);
	const full = trial => returned(trial) && trial.calls === 1;
	const initial = trials.slice(0, 4);
	const bounded = trials.slice(0, -1);
	return {
		weak: full(initial[1]), returns: initial.every(returned), four: initial.every(full),
		rangeReturns: bounded.every(returned), range: bounded.every(full), withWitness: trials.every(full),
	};
}

function summarize(rows, policy, local) {
	const methods = local ? [...staticMethods, ...trialMethods] : staticMethods;
	const result = Object.fromEntries(methods.map(name => [name, {
		accepted: [], falseAccepts: [], missedValid: [], unavailable: [],
	}]));
	for (const row of rows) {
		const { id, header, expected } = row;
		const answers = row.errors.length ? {} : {
			header: true,
			noDiscard: row.all === 0,
			noEntryRequired: !row.unknown && row.inFinish === 0,
			noRequired: !row.unknown && row.required === 0,
			...(row.trials ? trialAnswers(policy, row.trials) : {}),
		};
		for (const method of methods) {
			const score = result[method];
			if (!Object.hasOwn(answers, method)) score.unavailable.push(id);
			else if (header && answers[method]) {
				score.accepted.push(id);
				if (!expected[policy]) score.falseAccepts.push(id);
			} else if (expected[policy]) score.missedValid.push(id);
		}
	}
	return { valid: rows.filter(r => r.expected[policy]).map(r => r.id), methods: result };
}

function attachExpectations(rows) {
	const truth = JSON.parse(readFileSync(new URL('./expectations-v1.json', import.meta.url)));
	assert.equal(truth.schemaVersion, 1);
	assert.deepEqual(truth.expectations.map(e => e.id), rows.map(r => r.id));
	for (const [i, expected] of truth.expectations.entries()) {
		assert.equal(expected.sha256, rows[i].sha256);
		assert.equal(typeof expected.critical, 'boolean');
		assert.equal(typeof expected.best, 'boolean');
		assert.ok(!expected.critical || !expected.best);
		assert.ok(expected.reason.trim());
		rows[i].expected = expected;
	}
	return digest(JSON.stringify(truth));
}

export async function measureRepairs(local = false) {
	assert.equal(typeof local, 'boolean');
	const suggestion = inspectSuggestion();
	const probe = local ? await import('./local-probe.mjs') : null;
	const rows = [];
	for (const program of programs) {
		const row = await observeCandidate(program);
		if (local && !row.errors.length) Object.assign(row, await probe.observeTrials(row.id));
		rows.push(row);
	}
	const expectationsSha256 = attachExpectations(rows);
	const groups = {};
	for (const group of ['original', 'sensitivity']) {
		const selected = rows.filter(r => r.group === group);
		groups[group] = {
			size: selected.length,
			critical: summarize(selected, 'critical', local),
			best: summarize(selected, 'best', local),
		};
	}
	assert.equal(groups.original.size + groups.sensitivity.size, rows.length);
	return {
		schemaVersion: 1, experimental: true, local, programsSha256, expectationsSha256,
		...(local ? { localStubSha256: probe.stubSha256 } : {}),
		suggestion, groups, rows,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const args = process.argv.slice(2);
	const local = args.length === 1 && args[0] === '--probe-local';
	if (args.length && !local) throw new Error('Expected no arguments or --probe-local');
	const result = await measureRepairs(local);
	process.stdout.write(JSON.stringify(result) + '\n');
	// Preserve all results even for a changed compiler or a flawed label.
	if (result.rows.some(row => row.unavailable)) process.exitCode = 1;
	if (local) for (const group of Object.values(result.groups)) {
		for (const policy of ['critical', 'best']) {
			const score = group[policy].methods.withWitness;
			if (score.falseAccepts.length || score.missedValid.length || score.unavailable.length) process.exitCode = 1;
		}
	}
}
