// Run from the repository root after building, with the trusted source copy:
//   pinned=$(mktemp -d)
//   git archive 29dedd14df687527320117ac804283fe2226580f selfhost/mvp | tar -x -C "$pinned"
//   node scripts/semantic-intelligence/measure-dominators.mjs "$pinned/selfhost/mvp"
// The hand-read line labels do not describe the moving checkout.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkLocalProject, indexCalls, queryCalls } from './call-query.mjs';
import { requiredCalls } from './call-dominators.mjs';
import { hashes, questions } from './dominator-cases.mjs';

const args = process.argv.slice(2);
if (args.length !== 1) throw new Error('Expected the pinned selfhost/mvp directory from 29dedd14df687527320117ac804283fe2226580f');
const project = await checkLocalProject(resolve(args[0]));
const index = indexCalls(project);
const sources = new Map(project.modules.map(({ source }) =>
  [relative(project.root, source.path).split(sep).join('/'), source.text]));
for (const [name, hash] of Object.entries(hashes)) {
  assert.equal(createHash('sha256').update(sources.get(name)).digest('hex'), hash,
    'Source differs from the hand-read revision: ' + name);
}

function label({ caller, callee, start }) {
  const source = sources.get(caller.slice(0, caller.lastIndexOf('#')));
  return { caller, callee, line: source.slice(0, start).split('\n').length };
}

// One shortest witness. Compare two choices for its parallel edges.
function shortest(previous, from, to, uniqueOnly) {
  const functions = [], sites = [];
  for (let v = to; v !== from;) {
    const { via, sites: anchors } = previous.get(v);
    if (v !== to) functions.push(v);
    if (!uniqueOnly || anchors.length === 1) sites.push(label({ caller: via, callee: v, ...anchors[0] }));
    v = via;
  }
  return { functions: functions.reverse(), sites: sites.reverse() };
}

// Walk back while a single reachable caller remains, without computing
// dominance. This stops at a join or a recursive entry.
function uniqueCaller(previous, from, to) {
  const functions = [], sites = [];
  for (let v = to; v !== from;) {
    const callers = [...index.get(v).incoming].filter(([id]) => id === from || previous.has(id));
    if (callers.length !== 1) break;
    const [[caller, anchors]] = callers;
    if (caller !== from) functions.push(caller);
    if (anchors.length === 1) sites.push(label({ caller, callee: v, ...anchors[0] }));
    v = caller;
  }
  return { functions: functions.reverse(), sites: sites.reverse() };
}

function score(expected, actual) {
  const remaining = [...expected];
  let tp = 0;
  for (const v of actual) {
    const i = remaining.findIndex(item => isDeepStrictEqual(item, v));
    if (i < 0) continue;
    remaining.splice(i, 1);
    tp++;
  }
  return { tp, fp: actual.length - tp, fn: expected.length - tp };
}

const scores = {}, answers = [];
let unlinked = 0, partial = 0;
for (const [from, cases] of Map.groupBy(questions, q => q.from)) {
  const { routes, unknown } = requiredCalls(index, from, cases.map(q => q.to));
  const forward = queryCalls(index, from, 'outgoing');
  assert.deepEqual(unknown, forward.unknown.toSorted((a, b) => a.caller < b.caller ? -1 : a.caller > b.caller ? 1 : 0));
  const previous = new Map(forward.matches.map(m => [m.id, m]));
  for (const [i, result] of routes.entries()) {
    const q = cases[i];
    assert.equal(result.status, q.unlinked ? 'unlinked' : 'linked');
    assert.equal(previous.has(q.to), !q.unlinked);
    if (unknown.length) partial++;
    if (q.unlinked) {
      unlinked++;
      answers.push({ from, ...result, gaps: unknown.length });
      continue;
    }
    const observed = { functions: result.functions, sites: result.sites.map(label) };
    const methods = {
      shortest: shortest(previous, from, q.to, false),
      shortestUnique: shortest(previous, from, q.to, true),
      uniqueCaller: uniqueCaller(previous, from, q.to),
      dominators: observed,
    };
    for (const [method, found] of Object.entries(methods)) {
      const row = scores[method] ??= {};
      for (const key of ['functions', 'sites']) {
        const total = row[key] ??= { tp: 0, fp: 0, fn: 0 };
        for (const [k, v] of Object.entries(score(q[key], found[key]))) total[k] += v;
      }
    }
    answers.push({ from, to: q.to, ...observed, gaps: unknown.length });
  }
}
const rows = [...index.values()];
console.log(JSON.stringify({
  modules: sources.size, functions: index.size,
  linkedSites: rows.reduce((n, r) => n + [...r.outgoing.values()].reduce((m, xs) => m + xs.length, 0), 0),
  unknownSites: rows.reduce((n, r) => n + r.unknown.length, 0),
  questions: answers.length, unlinked, questionsWithDownstreamGaps: partial, scores, answers,
}));
