// Run from the built repository root. Check inputs without emitting code.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { compileSource } from '@virune/compiler/experimental';
import { changes, examples } from './effect-cases.mjs';
import { callEffects, noNewCallEffects } from './effect-guard.mjs';

function check(text, path = 'fixture.virune') {
	return compileSource({ id: 1, path, text }, { platform: 'node', emit: false });
}

function trial([name, prior, revised, expected]) {
	const before = callEffects(check(prior));
	const after = callEffects(check(revised));
	const base = before.functions.get('focus');
	const head = after.functions.get('focus');
	if (!base || !head) return { name, expected, declaration: null, callee: null, both: null };
	function predict(calleesOnly) {
		function restrict(module) {
			if (!calleesOnly) return module;
			const row = module.functions.get('focus');
			const sites = row.sites.filter(site => site.role === 'callee');
			return { path: module.path, functions: new Map([['focus', { ...row, sites }]]) };
		}
		const result = noNewCallEffects(restrict(before), restrict(after), 'focus');
		if (result.decision === 'unknown') return null;
		return [...new Set(result.witnesses?.map(site => site.effect) ?? [])].sort();
	}
	return {
		name, expected, declaration: head.declared.filter(effect => !base.declared.includes(effect)),
		callee: predict(true), both: predict(false), base, head,
	};
}

function score(rows, key) {
	let tp = 0, fp = 0, fn = 0, tn = 0, unknown = 0, unsupportedDecisions = 0;
	for (const row of rows) {
		const predicted = row[key];
		if (predicted === null) {
			unknown++;
			continue;
		}
		if (row.expected === null) {
			unsupportedDecisions++;
			continue;
		}
		const expected = new Set(row.expected);
		const found = new Set(predicted);
		tp += found.intersection(expected).size;
		fp += found.difference(expected).size;
		fn += expected.difference(found).size;
		if (!found.size && !expected.size) tn++;
	}
	return { tp, fp, fn, tn, unknown, unsupportedDecisions };
}

async function read(path) {
	return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await readFile(path));
}

async function observe([path, expected]) {
	const text = await read(path);
	const { functions } = callEffects(check(text, path));
	const missing = [...expected];
	const extra = [];
	const unknown = [];
	for (const [name, { sites, unknown: gaps }] of functions) {
		for (const { role, effect } of sites) {
			const triple = [name, role, effect].join(' ');
			const index = missing.indexOf(triple);
			if (index === -1) extra.push(triple);
			else missing.splice(index, 1);
		}
		for (const gap of gaps) unknown.push({ name, ...gap });
	}
	return {
		path, sha256: createHash('sha256').update(text).digest('hex'),
		functions: functions.size, expected: expected.length, missing, extra, unknown,
	};
}

// Report current checker behavior without making a diagnostic gap a test
// expectation. Compare direct, parenthesized and bare pipeline syntax.
async function probe() {
	const text = await read('conformance/effects/open-effect-set-ok.virune');
	assert.ok(text.includes('apply(log)') && text.includes('fn main() -> Unit uses Console'));
	const rows = [];
	for (const declared of [true, false]) {
		for (const call of ['apply(log)', 'log |> apply()', 'log |> apply']) {
			const program = text.replace('apply(log)', call);
			const checked = check(declared ? program : program.replace('fn main() -> Unit uses Console', 'fn main() -> Unit'));
			const errors = checked.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
			rows.push({ declared, call, errors, evidence: errors.length ? null : callEffects(checked).functions.get('main') });
		}
	}
	return rows;
}

// Negative control from #699. Read only these pinned source blobs. The change
// removed explicit Unit returns without adding any effects.
function historicalControl() {
	const parent = '24b70b525c2670b5e6bb2a7b352c71d8bd174995';
	const commit = 'c34bfe3cb92065369dde85ff6724d27c3db0c1e1';
	return ['examples/hello.virune', 'examples/resources.virune'].map(path => {
		function load(revision) {
			const bytes = execFileSync('git', ['cat-file', 'blob', revision + ':' + path], {
				stdio: ['ignore', 'pipe', 'pipe'],
			});
			return callEffects(check(new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes), path));
		}
		const base = load(parent);
		const head = load(commit);
		const names = new Set([...base.functions.keys(), ...head.functions.keys()]);
		return { path, results: [...names].map(name => ({ name, ...noNewCallEffects(base, head, name) })) };
	});
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--history')) throw new Error('Expected only optional --history');
const rows = changes.map(trial);
process.stdout.write(JSON.stringify({
	scores: Object.fromEntries(['declaration', 'callee', 'both'].map(key => [key, score(rows, key)])),
	rows, examples: await Promise.all(examples.map(observe)), callbackForms: await probe(),
	...(args.length ? { history: historicalControl() } : {}),
}, null, 2) + '\n');
