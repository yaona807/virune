// Opt-in retrospective experiment on five named Virune changes. Build this
// checkout once. Never check out or execute code from either historical tree.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildProject } from '@virune/compiler/experimental';
import { indexCalls, queryCalls } from './call-query.mjs';
import { cases } from './impact-cases.mjs';

const run = promisify(execFile);
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const root = resolve(cwd, 'selfhost/mvp');

async function git(...args) {
	const { stdout } = await run('git', ['--no-replace-objects', ...args], {
		cwd, encoding: 'buffer', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
	});
	return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
}

async function historicalIndex(commit) {
	assert.match(commit, /^[a-f0-9]{40}$/u);
	const tree = await git('ls-tree', '-rz', commit + ':selfhost/mvp');
	const files = new Map();
	for (const entry of tree.split('\0').filter(Boolean)) {
		const match = /^100644 blob ([0-9a-f]{40})\t(virune\.json|src\/[a-z0-9.-]+\.virune)$/u.exec(entry);
		if (match) files.set(match[2], match[1]);
	}
	const project = await buildProject(root, { write: false, host: { readFile: async path => {
		const blob = files.get(relative(root, path).split(sep).join('/'));
		assert.ok(blob, 'Input absent from the pinned regular files');
		return git('cat-file', 'blob', blob);
	} } });
	return { index: indexCalls(project), entry: project.config.entry };
}

function score(expected, observed) {
	const tp = expected.intersection(observed).size;
	return { tp, fp: observed.size - tp, fn: expected.size - tp };
}

function pooled(rows) {
	const sum = key => rows.reduce((total, row) => total + row[key], 0);
	const tp = sum('tp');
	const fp = sum('fp');
	const fn = sum('fn');
	return { tp, fp, fn, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null };
}

// Predict other edits using only the pre-change graph. Do not let head-only
// helpers become seeds or silently remove them from the recall denominator.
export function coEdits(index, { modified, removed = [], added = [] }) {
	const seeds = [...modified, ...removed];
	const touched = new Set([...seeds, ...added]);
	assert.equal(touched.size, seeds.length + added.length, 'Duplicate edit');
	const totals = {};
	const trials = seeds.map(seed => {
		const expected = touched.difference(new Set([seed]));
		const module = seed.slice(0, seed.lastIndexOf('#') + 1);
		const incoming = depth => queryCalls(index, seed, 'incoming', depth).matches.map(match => match.id);
		const candidates = {
			sameModule: [...index.keys()].filter(id => id.startsWith(module)),
			direct: incoming('direct'),
			transitive: incoming('transitive'),
		};
		const results = {};
		for (const [method, ids] of Object.entries(candidates)) {
			const found = new Set(ids);
			found.delete(seed);
			const counts = score(expected, found);
			const total = totals[method] ??= { tp: 0, fp: 0, fn: 0 };
			for (const key of Object.keys(total)) total[key] += counts[key];
			results[method] = { ...counts, hits: [...expected.intersection(found)].sort() };
		}
		return { seed, results };
	});
	return { trials, totals };
}

function side(index) {
	let linkedSites = 0;
	let unknownSites = 0;
	for (const { outgoing, unknown } of index.values()) {
		for (const sites of outgoing.values()) linkedSites += sites.length;
		unknownSites += unknown.length;
	}
	const sites = linkedSites + unknownSites;
	return { functions: index.size, linkedSites, unknownSites, unknownRate: sites ? unknownSites / sites : null };
}

export function entryPaths({ index, entry }, target, expectedNames) {
	// null means the target declaration is absent, not zero paths.
	const prefix = entry + '#';
	assert.ok([...index.keys()].some(id => id.startsWith(prefix)), 'No functions in configured entry');
	if (!index.has(target)) return { status: expectedNames === null ? 'absent' : 'missing-target', expectedNames };
	const paths = queryCalls(index, target, 'incoming').matches;
	const observed = paths.filter(item => item.id.startsWith(prefix))
		.map(item => ({ name: item.id.slice(prefix.length), distance: item.distance }));
	const expected = expectedNames === null ? null : new Set(expectedNames);
	return {
		status: expected ? 'observed' : 'unexpected-target', expectedNames, observed,
		counts: expected === null ? null : score(expected, new Set(observed.map(item => item.name))),
	};
}

async function measure(change) {
	const before = await historicalIndex(change.base);
	const after = await historicalIndex(change.head);
	const base = before.index;
	const head = after.index;
	for (const id of change.modified) assert.ok(base.has(id) && head.has(id), id);
	for (const id of change.added ?? []) assert.ok(!base.has(id) && head.has(id), id);
	for (const id of change.removed ?? []) assert.ok(base.has(id) && !head.has(id), id);
	return {
		...change, coverage: { base: side(base), head: side(head) },
		coEdits: coEdits(base, change),
		probes: change.probes.map(probe => ({
			target: probe.target,
			base: entryPaths(before, probe.target, probe.base),
			head: entryPaths(after, probe.target, probe.head),
		})),
	};
}

export function summarize(reports) {
	const trials = reports.flatMap(report => report.coEdits.trials);
	const probes = reports.flatMap(report => report.probes.flatMap(probe => [probe.base, probe.head]));
	const observed = probes.filter(probe => probe.status === 'observed');
	const absent = probes.filter(probe => probe.status === 'absent').length;
	return {
		seeds: trials.length,
		headOnlyTargets: reports.reduce((n, report) => n + report.coEdits.trials.length * (report.added?.length ?? 0), 0),
		coEdits: Object.fromEntries(['sameModule', 'direct', 'transitive'].map(method =>
			[method, pooled(trials.map(trial => trial.results[method]))])),
		entryPaths: {
			observed: observed.length, absent, mismatchedPresence: probes.length - absent - observed.length,
			...pooled(observed.map(probe => probe.counts)),
		},
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [pr, ...extra] = process.argv.slice(2);
	const selected = cases.filter(item => pr === undefined || pr === String(item.pr));
	assert.ok(selected.length && !extra.length, 'Expected an optional pinned PR number');
	const reports = [];
	for (const change of selected) reports.push(await measure(change));
	process.stdout.write(JSON.stringify({
		scope: 'Other edits in the same PR and static main-module paths are separate questions. Partial named calls only. Neither measures runtime behavior.',
		summary: summarize(reports), reports,
	}, null, 2) + '\n');
}
