// Compare two trusted, stationary local project trees without executing
// the reviewed code. Keep one logical root so a path denotes the same slot.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildProject, IncrementalProjectBuilder } from '@virune/compiler/experimental';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { createCallIndexer, indexCalls } from './call-query.mjs';

const [base, head, ...extra] = process.argv.slice(2);
if (!base || !head || extra.length) throw new Error('Expected a before directory and an after directory');
const root = resolve(head);
async function options(directory) {
	const read = await createLocalProjectReader(directory);
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	return {
		write: false,
		host: { readFile: async path => decoder.decode(await read(resolve(directory, relative(root, path)))) },
	};
}

function describe(graph) {
	const sorted = map => [...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
	const entries = sorted(graph).map(([id, row]) => [id, sorted(row.outgoing), sorted(row.incoming), row.unknown]);
	const bytes = JSON.stringify(entries);
	let edges = 0, linked = 0, unknown = 0, missingOrigins = 0;
	for (const row of graph.values()) {
		edges += row.outgoing.size;
		for (const sites of row.outgoing.values()) linked += sites.length;
		unknown += row.unknown.length;
		missingOrigins += row.unknown.filter(site => site.reason === 'missing-origin').length;
	}
	return {
		functions: graph.size, edges, linked, unknown, missingOrigins,
		bytes: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex'),
	};
}

function differentRows(a, b) {
	return [...new Set([...a.keys(), ...b.keys()])].filter(id => !isDeepStrictEqual(a.get(id), b.get(id))).sort();
}

function measure(fn) {
	const start = performance.now();
	const graph = fn();
	return { graph, ms: performance.now() - start };
}

const builder = new IncrementalProjectBuilder();
const index = createCallIndexer();
const before = await builder.build(root, await options(base));
const initial = measure(() => index(before));
const revised = await options(head);
const warm = await builder.build(root, revised);
const update = measure(() => index(warm));
const withoutReuse = measure(() => indexCalls(warm));
const cold = await buildProject(root, revised);
const reference = measure(() => indexCalls(cold));

// An unchanged result still rebuilds the current reverse index. Alternate
// order, keep raw times, and exclude validation from the timed sections.
const repeated = { full: [], reuse: [] };
for (let i = 0; i < 7; i++) {
	for (const method of i % 2 ? ['reuse', 'full'] : ['full', 'reuse']) {
		const full = method === 'full';
		const { graph, ms } = measure(() => full ? indexCalls(cold) : index(warm));
		repeated[method].push(ms);
		assert.deepEqual(graph, full ? reference.graph : update.graph);
	}
}
const differences = differentRows(update.graph, reference.graph);
process.stdout.write(JSON.stringify({
	node: process.version, stats: warm.stats,
	sharedModules: warm.modules.filter(module => before.modules.includes(module)).length,
	before: describe(initial.graph), rawWarm: describe(withoutReuse.graph),
	incremental: describe(update.graph), fresh: describe(reference.graph),
	rawDifferences: differentRows(withoutReuse.graph, reference.graph), differences,
	indexMs: { initial: initial.ms, update: update.ms, rawWarm: withoutReuse.ms, fresh: reference.ms, repeated },
	processPeakRSSKiB: process.resourceUsage().maxRSS,
}, null, 2) + '\n');
if (differences.length) process.exitCode = 1;
