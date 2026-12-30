// Experimental replay of *locations*, not a classifier of defects.
// No source, Git, compiler, packages, environment or network required.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const factors = {
  D: [], L: ['cue'], W: ['diagnostic'], T: ['callers'],
  C: ['diagnostic', 'cue', 'callers'],
  E: ['diagnostic', 'tier', 'cue', 'callers'],
  U: ['diagnostic', 'outside', 'tier', 'cue', 'callers'],
};
const methods = Object.keys(factors);
const pathPattern = /^src\/[a-z0-9-]+(?:\.spec)?\.virune$/u;
const oid = /^[0-9a-f]{40}$/u;
const hash = /^[0-9a-f]{64}$/u;
const positive = n => Number.isSafeInteger(n) && n > 0;
const sum = values => values.reduce((a, b) => a + b, 0);
const mean = values => values.length ? sum(values) / values.length : null;
const budget = (n, percent) => Math.ceil(n * percent / 100);

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

function marks(lines, added) {
  assert.ok(Array.isArray(lines) && lines.every((line, i) => added.has(line) && (!i || line > lines[i - 1])));
  return new Set(lines);
}

// Expand [first, last, distinct incoming callers, highest change tier].
// Path and line order is the tie-breaker for all seven permutations.
export function rank(files) {
  const lines = [];
  let previous = '';
  for (const { path, checked, diagnostics, cues, ranges } of files) {
    assert.match(path, pathPattern);
    assert.ok(path > previous && typeof checked === 'boolean' && ranges.length > 0);
    previous = path;
    const added = new Set();
    const start = lines.length;
    let last = 0;
    for (const range of ranges) {
      assert.ok(Array.isArray(range) && range.length === 4);
      const [from, to, callers, tier] = range;
      assert.ok(positive(from) && positive(to) && from > last && from <= to && to <= 1000000);
      assert.ok(Number.isSafeInteger(callers) && callers >= 0 && Number.isInteger(tier) && tier >= 0 && tier <= 4);
      assert.ok(checked || (callers === 0 && tier === 0 && !diagnostics.length));
      last = to;
      for (let line = from; line <= to; line++) {
        added.add(line);
        lines.push({ path, line, callers, tier, outside: Number(!checked), ranks: {} });
      }
    }
    const warnings = marks(diagnostics, added);
    const words = marks(cues, added);
    for (let i = start; i < lines.length; i++) {
      lines[i].diagnostic = Number(warnings.has(lines[i].line));
      lines[i].cue = Number(words.has(lines[i].line));
    }
  }
  for (const [method, priority] of Object.entries(factors)) {
    const order = [...lines].sort((a, b) => {
      for (const key of priority) if (a[key] !== b[key]) return b[key] - a[key];
      return 0; // stable sort
    });
    for (const [i, line] of order.entries()) line.ranks[method] = i + 1;
  }
  return lines;
}

function index(rows) {
  const byId = new Map(rows.map(row => [row.id, row]));
  assert.equal(byId.size, rows.length);
  return byId;
}

function prepare(pins, observations) {
  assert.equal(pins.version, 1);
  assert.equal(pins.path, 'selfhost/mvp');
  assert.match(pins.analyzer, oid);
  assert.match(pins.manifestSha256, hash);
  const pairs = index(pins.pairs);
  const data = index(observations);
  assert.equal(pairs.size, 36);
  assert.equal(data.size, pairs.size);
  const ranked = new Map();
  for (const id of [...pairs.keys()].sort()) {
    const { base, head, baseTree, headTree } = pairs.get(id);
    for (const value of [base, head, baseTree, headTree]) assert.match(value, oid);
    assert.notEqual(base, head);
    assert.equal(id, createHash('sha256').update('historical-v1' + base + head).digest('hex').slice(0, 12));
    const observation = data.get(id);
    assert.ok(observation && Array.isArray(observation.files));
    assert.match(observation.sourceSha256.base, hash);
    assert.match(observation.sourceSha256.head, hash);
    ranked.set(id, rank(observation.files));
  }
  return ranked;
}

function locations(lines, { commentId, path, start, end }) {
  assert.match(path, pathPattern);
  assert.ok(positive(commentId) && positive(start) && positive(end) && start <= end);
  const interval = lines.filter(r => r.path === path && start <= r.line && r.line <= end);
  const point = interval.find(r => r.line === end);
  const any = Object.fromEntries(methods.map(method => [method, interval.length ?
    Math.min(...interval.map(r => r.ranks[method])) : null]));
  return { commentId, end: point?.ranks ?? null, any };
}

function join(ranked, labels) {
  const key = index(labels);
  assert.equal(key.size, ranked.size);
  const reviews = new Set();
  const comments = new Set();
  const first = new Map();
  const reviewed = [];
  const workload = [];
  for (const [id, lines] of ranked) {
    const label = key.get(id);
    assert.ok(label && positive(label.pr) && Array.isArray(label.anchors));
    const { pr, reviewId, submitted } = label;
    const pair = { id, pr, size: lines.length };
    if (!label.anchors.length) {
      assert.deepEqual(Object.keys(label).sort(), ['anchors', 'id', 'pr']);
      workload.push(pair);
      continue;
    }
    assert.match(label.reportedBase, oid);
    assert.match(label.final, oid);
    assert.ok(positive(reviewId) && !reviews.has(reviewId));
    reviews.add(reviewId);
    assert.match(submitted, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u);
    assert.ok(Number.isFinite(Date.parse(submitted)));
    if (!first.has(pr) || submitted < first.get(pr).submitted) first.set(pr, label);
    const targets = label.anchors.map(anchor => {
      assert.ok(!comments.has(anchor.commentId));
      comments.add(anchor.commentId);
      return locations(lines, anchor);
    });
    reviewed.push({ ...pair, targets });
  }
  assert.equal(reviewed.length, 24);
  assert.equal(first.size, 12);
  assert.equal(comments.size, 28);
  assert.equal(new Set(workload.map(row => row.pr)).size, 12);
  assert.ok(workload.every(row => !first.has(row.pr)));
  return { reviewed, workload, earliest: reviewed.filter(pair => first.get(pair.pr).id === pair.id) };
}

function summarize(pairs, method, percent) {
  const rates = new Map();
  const firstRanks = [];
  const fractions = [];
  const reciprocals = [];
  let exposed = 0, hits = 0, intervals = 0, distinct = 0, cases = 0, expected = 0;
  for (const { pr, targets, size } of pairs) {
    const limit = budget(size, percent);
    exposed += limit;
    const ranks = [];
    const seen = new Set();
    if (!rates.has(pr)) rates.set(pr, []);
    for (const target of targets) {
      const rank = target.end?.[method];
      const hit = rank !== undefined && rank <= limit;
      rates.get(pr).push(Number(hit));
      reciprocals.push(rank ? 1 / rank : 0);
      if (rank) {
        ranks.push(rank);
        fractions.push(rank / size);
        expected += limit / size;
      }
      if (hit) {
        hits++;
        seen.add(rank);
      }
      if (target.any[method] !== null && target.any[method] <= limit) intervals++;
    }
    if (ranks.length) firstRanks.push(Math.min(...ranks));
    if (seen.size) cases++;
    distinct += seen.size;
  }
  const threads = reciprocals.length;
  return {
    method, revisions: pairs.length, threads, eligible: fractions.length, exposed,
    endHits: hits, intervalHits: intervals, distinctHitLines: distinct, nonAnchorLines: exposed - distinct,
    lineDensity: exposed ? distinct / exposed : null, caseHits: cases, micro: hits / threads,
    conditional: fractions.length ? hits / fractions.length : null, macro: mean([...rates.values()].map(mean)),
    meanReciprocalRank: mean(reciprocals), meanFractionToAnchor: mean(fractions),
    medianFirstAnchorRank: median(firstRanks), uniformExpected: expected / threads,
  };
}

// Descriptive only. Use integer weights so ties in the exact sign flips
// are independent of floating point error. One sign per PR, not per thread.
function paired(pairs, percent) {
  const groups = new Map();
  for (const { pr, targets, size } of pairs) {
    if (!groups.has(pr)) groups.set(pr, []);
    const limit = budget(size, percent);
    for (const { end } of targets) {
      groups.get(pr).push(end ? Number(end.E <= limit) - Number(end.C <= limit) : 0);
    }
  }
  const values = [...groups.values()];
  const scale = values.reduce((s, group) => s * group.length, 1);
  assert.ok(Number.isSafeInteger(scale * values.length));
  const delta = values.map(group => sum(group) * (scale / group.length));
  const nonzero = delta.filter(Boolean);
  const observed = Math.abs(sum(delta));
  let exceedances = 0;
  for (let mask = 0; mask < 2 ** nonzero.length; mask++) {
    const test = sum(nonzero.map((x, i) => mask & (1 << i) ? x : -x));
    if (Math.abs(test) >= observed) exceedances++;
  }
  return {
    better: delta.filter(x => x > 0).length, worse: delta.filter(x => x < 0).length,
    ties: delta.length - nonzero.length, meanDifference: mean(delta) / scale,
    clusterDeltas: Object.fromEntries([...groups].map(([pr, group]) => [pr, mean(group)])),
    signFlipTwoSided: exceedances / 2 ** nonzero.length,
  };
}

export function score(pins, observations, labels) {
  const ranked = prepare(pins, observations);
  const { reviewed, earliest, workload } = join(ranked, labels);
  const results = [];
  for (const pairs of [reviewed, earliest]) {
    for (const percent of [10, 20, 40, 100]) {
      results.push({
        percent, earliestOnly: pairs === earliest, paired: paired(pairs, percent),
        methods: methods.map(method => summarize(pairs, method, percent)),
      });
    }
  }
  return { reviewed, workload, results };
}

// The study hashes catch accidental edits to these frozen arrays even
// when the edited data would have valid shapes. They do not authenticate them.
export function replay() {
  const read = name => JSON.parse(readFileSync(new URL('./' + name + '.json', import.meta.url), 'utf8'));
  const study = read('study');
  const frozen = name => {
    const value = read(name);
    assert.equal(createHash('sha256').update(JSON.stringify(value)).digest('hex'), study.sha256[name]);
    return value;
  };
  return score(frozen('pairs'), frozen('observations'), frozen('anchors'));
}

if (import.meta.main) process.stdout.write(JSON.stringify(replay(), null, 2) + '\n');
