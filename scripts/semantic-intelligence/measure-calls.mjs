// Run from the repository root after npm run build.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject } from '@virune/compiler/experimental';
import { createProjectSemanticIndex } from '../../packages/language-server/dist/src/analysis/semantic-index.js';
import { checkLocalProject, indexCalls, queryCalls } from './call-query.mjs';
import { realCases, synthetic, syntheticCalls } from './call-cases.mjs';

const file = (root, path) => relative(root, path).split(sep).join('/');

export function checkFixture(files = synthetic, root = resolve('call-fixture')) {
	const inputs = { 'virune.json': '{"sourceDir":".","entry":"main.virune"}', ...files };
	return buildProject(root, { write: false, host: { readFile: async path => {
		const name = file(root, path);
		if (!Object.hasOwn(inputs, name)) throw new Error('Missing fixture file');
		return inputs[name];
	} } });
}

// Give text search the declaration list and boundaries in these small files.
// Search for calls by original name, including explicit type arguments.
function textRows(project, ids) {
	const rows = {};
	for (const { source } of project.modules) {
		const declarations = [...source.text.matchAll(/^(?:pub )?fn (\w+)/gmu)];
		for (const [i, declaration] of declarations.entries()) {
			const body = source.text.slice(declaration.index + declaration[0].length, declarations[i + 1]?.index);
			const caller = file(project.root, source.path) + '#' + declaration[1];
			rows[caller] = ids.filter(id => {
				const name = id.split('#')[1];
				return new RegExp('\\b' + name + '(?:<[^>\\n]+>)?\\s*\\(', 'u').test(body);
			});
		}
	}
	assert.deepEqual(Object.keys(rows).sort(), [...ids].sort());
	return rows;
}

// ProjectSemanticIndex is the backing store for the editor's Call Hierarchy.
async function editorRows({ root, modules }) {
	const index = await createProjectSemanticIndex({
		root, modulesByPath: new Map(modules.map(m => [m.source.path, m])),
		sourcesById: new Map(modules.map(m => [m.source.id, m.source])),
	});
	const name = symbol => file(root, symbol.modulePath) + '#' + symbol.name;
	const rows = {};
	for (const symbol of index.symbols.values()) {
		if (symbol.kind !== 'function') continue;
		rows[name(symbol)] = index.callsFrom(symbol.key)
			.map(call => index.symbols.get(call.symbolKey))
			.filter(target => target?.kind === 'function').map(name);
	}
	return rows;
}

function pairs(rows) {
	return new Set(Object.entries(rows).flatMap(([from, to]) => to.map(id => from + ' -> ' + id)));
}

// Independent relation closure for the oracle and both baselines. Include
// self only if a nonempty path exists. Small cases only.
function closure(rows) {
	const result = pairs(rows);
	const ids = Object.keys(rows);
	for (const k of ids) for (const i of ids) {
		if (!result.has(i + ' -> ' + k)) continue;
		for (const j of ids) if (result.has(k + ' -> ' + j)) result.add(i + ' -> ' + j);
	}
	return result;
}

function score(expected, found) {
	const tp = expected.intersection(found).size;
	return {
		tp, fp: found.size - tp, fn: expected.size - tp,
		precision: found.size ? tp / found.size : null,
		recall: expected.size ? tp / expected.size : null,
		extra: [...found.difference(expected)].sort(),
		missed: [...expected.difference(found)].sort(),
	};
}

export async function measure(project, expected) {
	const functions = indexCalls(project);
	const ids = Object.keys(expected);
	assert.deepEqual([...functions.keys()].sort(), [...ids].sort());
	const text = textRows(project, ids);
	const editor = await editorRows(project);
	const unknown = [...functions.values()].flatMap(row => row.unknown);
	const observed = [...functions.values()].flatMap(row => [...row.outgoing.values()].flat()).length;
	const results = {};
	for (const depth of ['direct', 'transitive']) {
		const relation = depth === 'direct' ? pairs : closure;
		const truth = relation(expected);
		const queries = {};
		for (const direction of ['incoming', 'outgoing']) {
			const found = new Set();
			for (const root of ids) {
				for (const { id } of queryCalls(functions, root, direction, depth).matches) {
					found.add(direction === 'incoming' ? id + ' -> ' + root : root + ' -> ' + id);
				}
			}
			queries[direction] = score(truth, found);
		}
		results[depth] = { text: score(truth, relation(text)), editor: score(truth, relation(editor)), ...queries };
	}
	return {
		functions: ids.length, expectedSites: Object.values(expected).flat().length,
		observedSites: observed, unknownSites: unknown.length,
		unknownRate: observed + unknown.length ? unknown.length / (observed + unknown.length) : null,
		unknownReasons: Object.fromEntries(Object.entries(Object.groupBy(unknown, site => site.reason))
			.map(([reason, sites]) => [reason, sites.length])),
		...results,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const results = { synthetic: await measure(await checkFixture(), syntheticCalls) };
	for (const { directory, sha256, calls } of realCases) {
		const project = await checkLocalProject(directory);
		assert.equal(project.modules.length, 1);
		assert.equal(createHash('sha256').update(project.modules[0].source.text).digest('hex'), sha256,
			'Source differs from the hand-read case. Use the pinned revision.');
		const id = name => 'src/main.virune#' + name;
		results[directory] = await measure(project, Object.fromEntries(
			Object.entries(calls).map(([caller, targets]) => [id(caller), targets.map(id)])));
	}
	process.stdout.write(JSON.stringify(results, null, 2) + '\n');
}
