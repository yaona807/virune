import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkFixture } from './measure-calls.mjs';
import { indexCalls, queryCalls } from './call-query.mjs';
import { bypassStatus, callsAvoiding, compareBoundary } from './call-boundary.mjs';
import { lineNumbers } from './measure-boundaries.mjs';

const id = name => 'main.virune#' + name;
const rule = { from: id('source'), to: 'target.virune#sink', avoid: id('gate') };
async function fixture(body) {
	const source = `import { sink as send } from "./target.virune"
fn gate(x: Int) -> Int => send(x)
fn relay(x: Int) -> Int => x |> send
fn forward(x: Int) -> Int => relay(x)
fn indirect(op: fn (Int) -> Int, x: Int) -> Int => op(x)
fn source(x: Int) -> Int => ${body}
`;
	const project = await checkFixture({
		'main.virune': source, 'target.virune': 'pub fn sink(x: Int) -> Int => x\n',
	});
	return { source, index: indexCalls(project) };
}

test('source labels use physical lines and UTF-16 offsets across Unicode literals', () => {
	const text = 'fn note() -> String => "𐀀\u2028\u2029"\r\nfn next() -> Int => sink(1)\n';
	const line = lineNumbers(text);
	assert.equal(line(0), 1);
	assert.equal(line(text.indexOf('\r')), 1);
	assert.equal(line(text.indexOf('fn next')), 2);
	assert.equal(line(text.indexOf('sink')), 2);
	assert.equal(line(text.length), 3);
});

test('the unfiltered shortest path may hide a longer bypass and parallel uses', async () => {
	const { index, source } = await fixture('gate(x) + forward(x) + forward(x)');
	const original = structuredClone(index);
	assert.equal(queryCalls(index, rule.from, 'outgoing').matches.find(m => m.id === rule.to).via, rule.avoid);
	const evidence = callsAvoiding(index, rule);
	assert.equal(bypassStatus(evidence), 'observed');
	assert.deepEqual(evidence.witness, [rule.from, id('forward'), id('relay'), rule.to]);
	assert.deepEqual(evidence.sites.map(s => source.slice(s.start, s.end)), ['relay', 'send', 'forward', 'forward']);
	assert.deepEqual(evidence.unknown, []);
	assert.deepEqual(index, original);
});

test('unknown branches cannot prove absence or that an observed route is new', async () => {
	const base = (await fixture('gate(x)')).index;
	const partial = (await fixture('gate(x) + indirect(send, x)')).index;
	const head = (await fixture('indirect(send, x) + forward(x)')).index;
	assert.equal(compareBoundary(base, head, rule).change, 'introduced');
	assert.equal(compareBoundary(head, base, rule).change, 'removed-from-relation');
	assert.equal(compareBoundary(base, base, rule).change, 'absent-in-both-relations');
	assert.equal(compareBoundary(head, head, rule).change, 'observed-in-both');
	const { base: gaps, head: observed, change } = compareBoundary(partial, head, rule);
	assert.equal(change, 'unknown');
	assert.equal(bypassStatus(gaps), 'unknown');
	assert.deepEqual(gaps.unknown.map(s => s.caller), [id('indirect')]);
	assert.equal(bypassStatus(observed), 'observed');
	assert.deepEqual(observed.unknown, gaps.unknown);
	assert.equal(compareBoundary(head, partial, rule).change, 'unknown');
});

test('stop at first destination or excluded function, including their unresolved calls', async () => {
	const { index } = await fixture('gate(x) + relay(x)');
	for (const terminal of [rule.to, rule.avoid]) {
		index.get(terminal).unknown.push({ caller: terminal, reason: 'parameter' });
		for (const next of [id('forward'), rule.to, rule.avoid]) {
			const sites = [{ start: 0, end: 1 }];
			index.get(terminal).outgoing.set(next, sites);
			index.get(next).incoming.set(terminal, sites);
		}
	}
	const original = structuredClone(index);
	const result = callsAvoiding(index, rule);
	assert.deepEqual(result.sites.map(s => s.callee), [rule.to, id('relay')]);
	assert.deepEqual(result.unknown, []);
	assert.deepEqual(index, original);
});

test('a missing selector never counts as an absent bypass', async () => {
	const { index } = await fixture('gate(x)');
	for (const key of Object.keys(rule)) {
		const reduced = new Map(index);
		reduced.delete(rule[key]);
		const result = compareBoundary(reduced, index, rule);
		assert.deepEqual(result.base.missing, [rule[key]]);
		assert.equal(result.change, 'unknown');
		assert.throws(() => callsAvoiding(index, { ...rule, [key]: undefined }), /distinct/u);
	}
	assert.throws(() => callsAvoiding(index, { ...rule, avoid: rule.to }), /distinct/u);
	assert.throws(() => callsAvoiding(index, { ...rule, from: rule.to }), /distinct/u);
});

test('bounded walk enumeration checks all 4096 relations on three active nodes plus a sink', () => {
	const active = ['source', 'a', 'b'];
	const from = active[0], to = 'target', avoid = 'gate';
	const ids = [...active, to, avoid];
	const pairs = active.flatMap(u => [...active, to].map(v => [u, v]));
	for (let mask = 0; mask < (1 << pairs.length); mask++) {
		const edges = pairs.filter((_, i) => (mask & (1 << i)) !== 0);
		const graph = new Map(ids.map(name => [name, { outgoing: new Map(), incoming: new Map(), unknown: [] }]));
		// Neither of these extra continuations can contribute a site.
		for (const [u, v] of [...edges, [from, avoid], [avoid, to], [to, 'a']]) {
			const sites = [{ start: 0, end: 1 }];
			graph.get(u).outgoing.set(v, sites);
			graph.get(v).incoming.set(u, sites);
		}
		const expected = new Set();
		let shortest = Infinity;
		// For each edge, a simple prefix (<= 2) and suffix (<= 3) can
		// witness it. The two parts may share nodes or repeat a site.
		function walk(node, path) {
			if (node === to) {
				for (const edge of path) expected.add(edge);
				shortest = Math.min(shortest, path.length);
			} else if (path.length < 6) {
				for (const [u, v] of edges) if (node === u) walk(v, [...path, u + '>' + v]);
			}
		}
		walk(from, []);
		const { sites, witness } = callsAvoiding(graph, { from, to, avoid });
		assert.deepEqual(sites.map(s => s.caller + '>' + s.callee), [...expected].sort(), 'mask ' + mask);
		assert.equal(witness.length, Number.isFinite(shortest) ? shortest + 1 : 0);
		for (let i = 1; i < witness.length; i++) assert.ok(expected.has(witness[i - 1] + '>' + witness[i]));
	}
});


test('boundary measurement requires a pinned project and both or neither history directories', () => {
	const script = fileURLToPath(new URL('./measure-boundaries.mjs', import.meta.url));
	for (const args of [[], ['pinned', 'base'], ['pinned', 'base', 'head', 'extra']]) {
		const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
		assert.notEqual(result.status, 0);
		assert.equal(result.stdout, '');
		assert.match(result.stderr, /Expected pinned project directory/u);
	}
});
