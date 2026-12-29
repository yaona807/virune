// Run from a built checkout. The optional trusted project is a scale
// observation only. No accuracy labels are inferred from the analysis.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lowerToHir } from '../../packages/compiler/dist/src/hir/lower.js';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { callbackExamples, callbackFiles, historicalCallbacks, indirect } from './callback-cases.mjs';
import { indexCallbacks, traceCallbacks } from './callback-uses.mjs';
import { checkLocalProject } from './call-query.mjs';
import { checkFixture } from './measure-calls.mjs';

function observations(project, options) {
	const index = indexCallbacks(project, options);
	const events = [...index.origins.keys()].flatMap(root =>
		traceCallbacks(index, root).events.map(event => ({ ...event, root })));
	const counts = values => Object.fromEntries(Object.entries(values).map(([key, group]) => [key, group.length]));
	const unlinked = [...index.calls.values()].flatMap(row => row.unknown).length;
	return {
		index, events, summary: {
			functions: index.calls.size, unlinked,
			eventsByKind: counts(Object.groupBy(events, event => event.kind)),
			gaps: counts(Object.groupBy(events.filter(e => e.reason), event => event.reason)),
		},
	};
}

// Give the type comparison each hand-selected site. Enumerate named
// functions visible there using equality in that module's checked arena.
// This is neither assignability nor a whole-program type analysis.
function sameType(project, sites, index) {
	const names = new Map([...index.origins].map(([id, span]) => [span, id]));
	const positions = new Map(sites.map(([caller, callee]) => [caller + '/' + callee, []]));
	const typed = [];
	for (const { source, semantic, ast } of project.modules) {
		const path = relative(project.root, source.path).split(sep).join('/');
		const hir = lowerToHir(ast, semantic);
		for (const fn of hir.module.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			function walk(node) {
				if (!node || typeof node !== 'object' || node.kind === 'LambdaExpression') return;
				if (node.kind === 'CallExpression') {
					const { span, inferredTypeId } = node.callee;
					const key = path + '#' + fn.name + '/' + source.text.slice(span.start.offset, span.end.offset + 1);
					if (positions.has(key)) {
						positions.get(key).push(span.start.offset);
						const ids = new Set();
						for (const symbol of semantic.symbols.values()) {
							if (symbol.kind === 'function' && names.has(symbol.span)
								&& semantic.arena.equals(symbol.typeId, inferredTypeId)) ids.add(names.get(symbol.span));
						}
						for (const id of ids) typed.push(key + '@' + span.start.offset + ' <- ' + id);
					}
				}
				for (const [key, child] of Object.entries(node)) if (key !== 'span') walk(child);
			}
			walk(fn.body);
		}
	}
	// Match repeated spellings in source order, so two predictions at
	// one occurrence can never cover a missed occurrence elsewhere.
	for (const offsets of positions.values()) offsets.sort((a, b) => a - b);
	const expected = sites.flatMap(([caller, callee, origins]) => {
		const key = caller + '/' + callee;
		const offset = positions.get(key).shift();
		assert.notEqual(offset, undefined);
		return origins.map(id => key + '@' + offset + ' <- ' + id);
	});
	for (const offsets of positions.values()) assert.equal(offsets.length, 0);
	return { expected, typed };
}

function score(expected, actual) {
	const missed = [...expected];
	const extra = [];
	for (const row of actual) {
		const i = missed.indexOf(row);
		if (i === -1) extra.push(row);
		else missed.splice(i, 1);
	}
	return { tp: expected.length - missed.length, fp: extra.length, fn: missed.length, missed, extra };
}

export function measureCallbacks(project, sites, library = []) {
	const { index, events, summary } = observations(project);
	const texts = new Map(project.modules.map(m => [relative(project.root, m.source.path).split(sep).join('/'), m.source.text]));
	const { expected, typed } = sameType(project, sites, index);
	const location = (caller, { start, end }) =>
		caller + '/' + texts.get(caller.slice(0, caller.lastIndexOf('#'))).slice(start, end) + '@' + start;
	const selected = new Set(expected.map(row => row.split(' <- ')[0]));
	const direct = [];
	for (const [caller, row] of index.calls) for (const [target, calls] of row.outgoing) {
		for (const site of calls) {
			const key = location(caller, site);
			if (selected.has(key)) direct.push(key + ' <- ' + target);
		}
	}
	const invoked = rows => rows.filter(e => e.kind === 'invoke').map(e => location(e.caller, e) + ' <- ' + e.root);
	const plain = observations(project, { followFixedArguments: false });
	const escaped = events.filter(e => e.reason === 'unlinked-call').map(e => e.root);
	return {
		...summary, sites: sites.length, direct: score(expected, direct),
		sameType: score(expected, typed), plain: score(expected, invoked(plain.events)), flow: score(expected, invoked(events)),
		...(library.length ? { libraryHandoffs: score(library.map(name => 'main.virune#' + name), escaped) } : {}),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const result = {
		synthetic: measureCallbacks(await checkFixture(callbackFiles), indirect),
		history: [], conformance: {},
	};
	for (const { files, sites } of historicalCallbacks) result.history.push(measureCallbacks(await checkFixture(files), sites));
	const read = await createLocalProjectReader('conformance');
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	for (const [path, hash, sites, library] of callbackExamples) {
		const bytes = await read(resolve('conformance', path + '.virune'));
		assert.equal(createHash('sha256').update(bytes).digest('hex'), hash, 'Use the pinned conformance source');
		const project = await checkFixture({ 'main.virune': decoder.decode(bytes) });
		result.conformance[path] = measureCallbacks(project, sites, library);
	}
	if (process.argv[2]) result.scale = observations(await checkLocalProject(process.argv[2])).summary;
	process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
