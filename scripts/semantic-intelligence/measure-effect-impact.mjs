// From the repository root after building. Pass a pinned local selfhost/mvp
// as the optional argument or --showcase <node directory> for the separate
// application. Each diagnostic round is a fresh in-memory build.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createProjectSemanticIndex } from '../../packages/language-server/dist/src/analysis/semantic-index.js';
import { realCases } from './call-cases.mjs';
import { checkLocalProject, queryCalls } from './call-query.mjs';
import { effectImpact, indexEffectImpact } from './effect-impact.mjs';
import { changes, mvpChanges, showcaseChanges } from './effect-impact-cases.mjs';
import { diagnosticRounds, file, inputs, recheck } from './effect-rounds.mjs';
import { checkFixture } from './measure-calls.mjs';

// Give both reference baselines the same stops at existing declarations.
// Neither needs to distinguish a call from a first-class function value.
function textReferences(bodies) {
	const names = new Map();
	for (const [caller, body] of bodies) {
		for (const [name] of body.matchAll(/\b[A-Za-z_]\w*\b/gu)) {
			if (!names.has(name)) names.set(name, new Set());
			names.get(name).add(caller);
		}
	}
	return id => names.get(id.slice(id.lastIndexOf('#') + 1)) ?? [];
}

async function editorReferences(project) {
	const { root, modules } = project;
	const editor = await createProjectSemanticIndex({
		root, modulesByPath: new Map(modules.map(m => [m.source.path, m])),
		sourcesById: new Map(modules.map(m => [m.source.id, m.source])),
	});
	const name = symbol => file(project, symbol.modulePath) + '#' + symbol.name;
	const refs = new Map();
	for (const symbol of editor.symbols.values()) {
		if (symbol.kind !== 'function') continue;
		const functions = editor.references(symbol.key, false)
			.map(hit => editor.symbols.get(hit.containerKey)).filter(s => s?.kind === 'function');
		refs.set(name(symbol), new Set(functions.map(name)));
	}
	return id => refs.get(id) ?? [];
}

function propagate(references, declarations, seed, effect) {
	const visited = new Set([seed]);
	const rounds = [];
	let frontier = [seed];
	while (frontier.length) {
		const next = [];
		for (const id of frontier) for (const caller of references(id)) {
			if (visited.has(caller)) continue;
			visited.add(caller);
			const effects = declarations.get(caller);
			if (!effects.has(effect) && !effects.has('*')) next.push(caller);
		}
		if (next.length) rounds.push(next.sort());
		frontier = next;
	}
	return rounds;
}

function byDistance(seed, matches) {
	const rounds = [];
	for (const { distance, id } of matches) {
		if (id === seed) continue;
		(rounds[distance - 1] ??= []).push(id);
	}
	return rounds.map(row => row.sort());
}

function score(actual, predicted) {
	const expected = new Set(actual.flat());
	const found = new Set(predicted.flat());
	const tp = expected.intersection(found).size;
	return {
		tp, fp: found.size - tp, fn: expected.size - tp,
		sameRounds: JSON.stringify(actual) === JSON.stringify(predicted),
		extra: [...found.difference(expected)].sort(), missed: [...expected.difference(found)].sort(),
	};
}

export async function measureEffectImpact(project, trials) {
	const { files, bodies } = inputs(project);
	const index = indexEffectImpact(project);
	const text = textReferences(bodies);
	const editor = await editorReferences(project);
	const reports = [];
	for (const { seed, effect } of trials) {
		const prediction = effectImpact(index, seed, effect);
		const callers = queryCalls(index.calls, seed, 'incoming');
		const all = byDistance(seed, callers.matches);
		const plans = {
			text: propagate(text, index.declarations, seed, effect),
			references: propagate(editor, index.declarations, seed, effect),
			direct: all.slice(0, 1), transitive: all,
			stopped: byDistance(seed, prediction.changes),
		};
		const observed = await diagnosticRounds(files, seed, effect);
		const report = { seed, effect, observed, stops: prediction.stops.map(m => m.id) };
		if (observed.status === 'unknown') {
			reports.push({ ...report, plans });
			continue;
		}
		const methods = Object.fromEntries(Object.entries(plans).map(([name, rows]) => [name, score(observed.rounds, rows)]));
		// The last successful build already tested this exact edit set
		// when the prediction agrees. Check a different one explicitly.
		const { fp, fn } = methods.stopped;
		const residual = fp || fn ? await recheck(files, new Set([seed, ...plans.stopped.flat()]), effect) : [];
		reports.push({ ...report, methods, residual });
	}
	const totals = {};
	for (const report of reports) {
		for (const [method, result] of Object.entries(report.methods ?? {})) {
			const count = totals[method] ??= { tp: 0, fp: 0, fn: 0, sameRounds: 0 };
			for (const key of Object.keys(count)) count[key] += Number(result[key]);
		}
	}
	const rows = [...index.calls.values()];
	return {
		functions: rows.length,
		linkedSites: rows.reduce((n, row) => n + [...row.outgoing.values()].reduce((m, sites) => m + sites.length, 0), 0),
		unlinkedSites: rows.reduce((n, row) => n + row.unknown.length, 0),
		unknownTrials: reports.filter(r => r.observed.status === 'unknown').length, totals, reports,
	};
}

const hash = text => createHash('sha256').update(text).digest('hex');

async function pinned(directory, expected) {
	const project = await checkLocalProject(directory);
	const sources = project.modules.map(m => [file(project, m.source.path), m.source.text]);
	sources.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
	assert.equal(hash(JSON.stringify(sources)), expected, 'Use pinned sources');
	return project;
}

async function showcase(directory) {
	const { sha256, main, network } = showcaseChanges;
	const project = await pinned(directory, sha256);
	assert.deepEqual(new Set(inputs(project).bodies.keys()), new Set(Object.keys(network)));
	const trials = Object.keys(network).map(seed => ({ seed, effect: 'Network' }));
	for (const seed of Object.keys(network)) if (seed !== main) trials.push({ seed, effect: 'Console' });
	const result = await measureEffectImpact(project, trials);
	for (const report of result.reports) {
		const rows = network[report.seed];
		const expected = report.effect === 'Network' ? rows : rows.filter(round => !round.includes(main));
		report.hand = report.observed.status === 'unknown' ? null : score(expected, report.observed.rounds);
	}
	return { showcase: result };
}

async function initial(directoryMvp) {
	const results = { synthetic: {} };
	for (const { name, seed, files } of changes) {
		results.synthetic[name] = await measureEffectImpact(await checkFixture(files), [{ seed, effect: 'Network' }]);
	}
	for (const { directory, sha256, calls } of realCases) {
		const project = await checkLocalProject(directory);
		assert.equal(project.modules.length, 1);
		assert.equal(hash(project.modules[0].source.text), sha256, 'Use pinned source');
		const trials = Object.keys(calls).map(name => ({ seed: 'src/main.virune#' + name, effect: 'Network' }));
		if (directory === 'examples/user-directory') {
			for (const name of ['createUser', 'findUser', 'displayUser']) trials.push({ seed: 'src/main.virune#' + name, effect: 'Console' });
		}
		results[directory] = await measureEffectImpact(project, trials);
	}
	if (directoryMvp) {
		const project = await pinned(directoryMvp, mvpChanges.sha256);
		results.mvp = await measureEffectImpact(project, mvpChanges.seeds.map(seed => ({ seed, effect: 'Network' })));
	}
	return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const results = process.argv[2] === '--showcase' ? await showcase(process.argv[3]) : await initial(process.argv[2]);
	process.stdout.write(JSON.stringify(results, null, 2) + '\n');
}
