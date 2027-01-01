import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { indexCalls } from './call-query.mjs';
import { requiredCalls } from './call-dominators.mjs';
import { checkFixture } from './measure-calls.mjs';

function graph(ids, edges) {
  const index = new Map(ids.map(id => [id, { incoming: new Map(), outgoing: new Map(), unknown: [] }]));
  for (const [start, [a, b]] of edges.entries()) {
    const out = index.get(a).outgoing;
    if (!out.has(b)) {
      out.set(b, []);
      index.get(b).incoming.set(a, out.get(b));
    }
    out.get(b).push({ start, end: start + 1 });
  }
  return index;
}

test('two checked calls into a required function need not share a single site', async () => {
  const project = await checkFixture({
    'lib.virune': 'pub fn sink(n: Int) -> Int => n\npub fn forward(n: Int) -> Int => sink(n)\n',
    'main.virune': `import { forward as visit } from "./lib.virune"
fn start(b: Bool) -> Int => if b then visit(0) else visit(1)
fn unrelated(n: Int) -> Int => visit(n)
`,
  });
  const index = indexCalls(project);
  const from = 'main.virune#start', forward = 'lib.virune#forward', sink = 'lib.virune#sink';
  const result = requiredCalls(index, from, [forward, sink]);
  assert.deepEqual(result.unknown, []);
  assert.deepEqual(result.routes[0], { to: forward, status: 'linked', functions: [], sites: [] });
  const [site] = result.routes[1].sites;
  assert.deepEqual(result.routes[1], {
    to: sink, status: 'linked', functions: [forward],
    sites: [{ caller: forward, callee: sink, ...index.get(forward).outgoing.get(sink)[0] }],
  });
  const lib = project.modules.find(m => m.source.path.endsWith('lib.virune'));
  assert.equal(lib.source.text.slice(site.start, site.end), 'sink');
});

test('unreachable and recursive callers cannot provide a first entrance', () => {
  const index = graph(['a', 'b', 'c', 'd', 'e'], ['ab', 'bc', 'cb', 'bb', 'db', 'ca', 'ce']);
  const { routes } = requiredCalls(index, 'a', ['e', 'd']);
  assert.deepEqual(routes[0].functions, ['b', 'c']);
  assert.deepEqual(routes[0].sites.map(s => s.start), [0, 1, 6]);
  assert.deepEqual(routes[1], { to: 'd', status: 'unlinked' });
});

test('a longer detour removes a shortest-path requirement', () => {
  const index = graph(['a', 'b', 'c', 'd', 'e'], ['ab', 'be', 'ac', 'cd', 'de']);
  const [route] = requiredCalls(index, 'a', ['e']).routes;
  assert.deepEqual(route, { to: 'e', status: 'linked', functions: [], sites: [] });
});

test('include gaps on other branches and avoid mutation or stale reuse', async () => {
  const project = await checkFixture({
    'main.virune': `fn sink() -> Int => 0
fn next() -> Int => sink()
fn indirect(f: fn() -> Int) -> Int => f()
fn start(b: Bool) -> Int => if b then next() else indirect(sink)
`,
  });
  const index = indexCalls(project);
  const query = () => requiredCalls(index, 'main.virune#start', ['main.virune#sink']);
  const x = query();
  assert.deepEqual(x.routes[0].functions, ['main.virune#next']);
  assert.equal(x.unknown.length, 1);
  assert.equal(x.unknown[0].caller, 'main.virune#indirect');
  const other = new Map([...index].reverse());
  assert.deepEqual(requiredCalls(other, x.from, ['main.virune#sink']), x);
  x.unknown[0].start = -1;
  x.routes[0].sites[0].start = -1;
  const fresh = query();
  assert.ok(fresh.unknown[0].start >= 0 && fresh.routes[0].sites[0].start >= 0);
});

test('do not interpret missing functions or a zero-length path as a linked route', () => {
  const index = graph(['a', 'b'], ['ab']);
  for (const targets of [undefined, [], Array(1), ['a'], ['b', 'missing']]) {
    assert.throws(() => requiredCalls(index, 'a', targets), /checked targets/);
  }
  assert.throws(() => requiredCalls(index, 'missing', ['b']), /checked targets/);
  index.get('b').incoming.clear();
  assert.throws(() => requiredCalls(index, 'a', ['b']), /Inconsistent/);
});

test('a deep path does not consume the JavaScript call stack', () => {
  const ids = Array.from({ length: 16000 }, (_, i) => String(i));
  const index = graph(ids, ids.slice(1).map((b, i) => [ids[i], b]));
  const [route] = requiredCalls(index, '0', [ids.at(-1)]).routes;
  assert.equal(route.functions.length, ids.length - 2);
  assert.equal(route.sites.length, ids.length - 1);
});

// Independent oracle. Remove one function or one particular call site,
// then traverse only outward, without consulting a parent or incoming edge.
function reached(index, from, omit) {
  const seen = new Set([from]);
  for (const id of seen) {
    for (const [next, sites] of index.get(id).outgoing) {
      if (next !== omit && sites.some(s => s.start !== omit)) seen.add(next);
    }
  }
  return seen;
}

test('all 4096 four-function digraphs agree with deletion, also with parallel calls and loops', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const edges = ids.flatMap(a => ids.filter(b => a !== b).map(b => a + b));
  for (let mask = 0; mask < 1 << edges.length; mask++) {
    const selected = edges.filter((_, i) => mask & (1 << i));
    for (const links of [selected, [...selected, 'ab', 'cc', 'da', 'aa']]) {
      const index = graph(ids, links);
      const initial = reached(index, 'a');
      const cuts = [...ids.slice(1), ...links.keys()].map(key => [key, reached(index, 'a', key)]);
      for (const r of requiredCalls(index, 'a', ids.slice(1)).routes) {
        if (!initial.has(r.to)) {
          assert.equal(r.status, 'unlinked');
          continue;
        }
        const required = cuts.filter(([k, seen]) => k !== r.to && !seen.has(r.to)).map(([k]) => k);
        assert.equal(r.status, 'linked');
        assert.deepEqual(r.functions.toSorted(), required.filter(k => typeof k === 'string'));
        assert.deepEqual(r.sites.map(s => s.start).sort((a, b) => a - b), required.filter(k => typeof k === 'number'));
        for (const { caller, callee, start } of r.sites) assert.equal(caller + callee, links[start]);
      }
    }
  }
});


test('dominator measurement requires one explicit pinned source directory', () => {
  const script = fileURLToPath(new URL('./measure-dominators.mjs', import.meta.url));
  for (const args of [[], ['pinned', 'extra']]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Expected the pinned selfhost\/mvp directory/u);
  }
});
