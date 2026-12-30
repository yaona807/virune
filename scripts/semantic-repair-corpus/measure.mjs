// Static by default. The optional local probe is restricted to the fixed
// synthetic cases. No case in either mode reads a reviewed project.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildDemoIdentity } from '../demo-semantic-evidence.mjs';
import { replacements } from './cases.mjs';
import expectations from './expectations.json' with { type: 'json' };
import { digest, observe } from './observe.mjs';

export function classify(expected, answer) {
	if (answer === 'no-answer') return answer;
	assert.ok(['yes', 'no', 'unknown'].includes(answer));
	assert.ok(['yes', 'no', 'unknown'].includes(expected));
	if (expected === 'unknown') return answer === 'unknown' ? 'expectedUnknown' : 'overclaim';
	if (answer === 'unknown') return 'abstain';
	return (expected === answer ? 'T' : 'F') + (answer === 'yes' ? 'P' : 'N');
}

function matrix(rows, goal) {
	const results = {};
	for (const row of rows) {
		for (const [name, answer] of Object.entries(row.answers)) {
			const counts = results[name] ??= {};
			const outcome = classify(goal(row), answer);
			counts[outcome] = (counts[outcome] ?? 0) + 1;
		}
	}
	return results;
}

// Measure false reassurance separately from route accuracy. These are
// intentionally inadequate shortcuts, never instructions for approval.
function shortcut(rows, method) {
	const accept = r => !r.signatureChanged && r.answers[method] === 'no'
		&& (method !== 'demo' || r.demo[0].network);
	return {
		accepted: rows.filter(accept).map(r => r.id),
		falseAccepts: rows.filter(r => accept(r) && !r.full).map(r => r.id),
		missedValid: rows.filter(r => !accept(r) && r.full).map(r => r.id),
	};
}

function summarize(rows, runLocal) {
	const result = { size: rows.length, static: matrix(rows, row => row.expected.route) };
	if (runLocal) {
		result.stubCalls = matrix(rows, row => row.probes.some(x => x.sends > 0) ? 'yes' : 'no');
		result.compliant = rows.filter(r => r.full).map(r => r.id);
		result.shortcuts = { demo: shortcut(rows, 'demo'), routes: shortcut(rows, 'routes') };
		result.disagreements = rows.filter(r => r.expected.compliant !== r.full
			|| r.probes.some(x => x.sends !== r.expected.sends)).map(r => r.id);
	}
	return result;
}

export async function measure({ binary = false, runLocal = false } = {}) {
	assert.equal(typeof binary, 'boolean');
	assert.equal(typeof runLocal, 'boolean');
	const { version, authorship, cases } = expectations;
	assert.equal(version, 1);
	assert.deepEqual(cases.map(c => c.id), Object.keys(replacements));
	const identity = buildDemoIdentity();
	const rows = [];
	for (const { id, split, sha256, ...expected } of cases) {
		assert.equal(digest(replacements[id]), sha256, id);
		assert.ok(['calibration', 'held-out', 'scope'].includes(split));
		assert.equal(typeof expected.compliant, 'boolean');
		assert.ok(expected.why.trim());
		if (split !== 'scope') assert.ok([0, 1].includes(expected.sends));
		const row = { id, split, expected, ...await observe(id, binary, identity) };
		assert.equal(row.status, split === 'scope' ? expected.route : 'observed', id);
		if (runLocal && split !== 'scope') {
			const { probe } = await import('./local-probe.mjs');
			row.probes = await probe(id, binary);
			assert.equal(row.probes.length, 4);
			row.full = !row.signatureChanged && row.probes.every(x => x.correct && x.sends === 0 && x.quotes === 1);
		}
		rows.push(row);
	}
	const partition = split => rows.filter(r => r.split === split);
	assert.deepEqual(['calibration', 'held-out', 'scope'].map(s => partition(s).length), [3, 19, 2]);
	return {
		experimental: true, version, authorship, binary, runLocal, node: process.version, demoIdentity: identity,
		calibration: summarize(partition('calibration'), runLocal),
		evaluation: summarize(partition('held-out'), runLocal),
		scope: partition('scope').map(({ id, status }) => ({ id, status })),
		rows,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const args = process.argv.slice(2);
	if (args.some(a => !['--probe-local', '--binary'].includes(a)) || args.length !== new Set(args).size) {
		throw new Error('Usage: node scripts/semantic-repair-corpus/measure.mjs [--probe-local] [--binary]');
	}
	const result = await measure({ binary: args.includes('--binary'), runLocal: args.includes('--probe-local') });
	process.stdout.write(JSON.stringify(result) + '\n');
	if (result.calibration.disagreements?.length || result.evaluation.disagreements?.length) process.exitCode = 1;
}
