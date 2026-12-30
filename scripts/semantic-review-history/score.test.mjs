import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { additions } from './history.mjs';
import { rank, replay, score } from './score.mjs';

const read = name => JSON.parse(readFileSync(new URL('./' + name + '.json', import.meta.url), 'utf8'));
const pins = read('pairs');
const observations = read('observations');
const labels = read('anchors');

test('the frozen screen accounts for every target and reproduces the workload draw', () => {
  const { frame, excluded } = read('study');
  assert.equal(frame.length, 48);
  assert.equal(new Set(frame.map(r => r.pr)).size, frame.length);
  for (const { pr, threads } of frame) {
    assert.ok(!excluded.includes(pr));
    assert.equal(labels.filter(r => r.pr === pr).flatMap(r => r.anchors).length, threads);
  }
  const order = row => createHash('sha256').update('control-v1' + row.squash).digest('hex');
  const draw = frame.filter(r => !r.threads).sort((a, b) => order(a) < order(b) ? -1 : 1).slice(0, 12);
  const controls = labels.filter(r => !r.anchors.length);
  assert.equal(controls.length, draw.length);
  for (const { pr, squash } of draw) {
    const label = controls.find(r => r.pr === pr);
    assert.equal(pins.pairs.find(r => r.id === label.id).head, squash);
  }
});

test('same changed-line budgets, including right-side misses and an empty diff', () => {
  const { reviewed, workload, results } = replay();
  const lines = pairs => pairs.reduce((n, r) => n + r.size, 0);
  assert.equal(lines(reviewed), 4818);
  assert.equal(lines(workload), 539);
  const empty = reviewed.find(r => r.id === 'abff344dd4c1');
  assert.equal(empty.size, 0);
  assert.equal(empty.targets[0].end, null);
  assert.equal(empty.targets[0].any.E, null);
  assert.deepEqual(results.map(r => r.methods.map(m => m.endHits)), [
    [3, 5, 3, 2, 4, 2, 2], [5, 7, 5, 7, 8, 3, 3], [10, 10, 10, 11, 12, 14, 14], [26, 26, 26, 26, 26, 26, 26],
    [3, 3, 3, 1, 1, 1, 1], [4, 4, 4, 2, 4, 2, 2], [6, 5, 6, 4, 5, 7, 7], [11, 11, 11, 11, 11, 11, 11],
  ]);
  const { methods, paired } = results.find(r => !r.earliestOnly && r.percent === 20);
  assert.ok(methods.every(m => m.exposed === 973 && m.eligible === 26 && m.threads === 28));
  assert.deepEqual(methods.slice(4, 6).map(m => [m.method, m.intervalHits]), [['C', 14], ['E', 6]]);
  assert.deepEqual([paired.better, paired.worse, paired.ties, paired.signFlipTwoSided], [1, 5, 6, 0.3125]);
});

test('case order cannot change scores or select a different first review', () => {
  const reverse = values => [...values].reverse();
  assert.deepEqual(score({ ...pins, pairs: reverse(pins.pairs) }, reverse(observations), reverse(labels)),
    score(pins, observations, labels));
});

test('join rejects partial arms, duplicate identities and mismatched or malformed pins', () => {
  assert.throws(() => score(pins, observations.slice(1), labels));
  assert.throws(() => score(pins, observations, labels.slice(1)));
  assert.throws(() => score(pins, [observations[1], ...observations.slice(1)], labels));
  const moved = structuredClone(pins);
  moved.pairs[0].head = moved.pairs[1].head;
  assert.throws(() => score(moved, observations, labels));
  const invalid = structuredClone(labels);
  invalid[0].anchors[0].commentId = invalid[1].anchors[0].commentId;
  assert.throws(() => score(pins, observations, invalid));
  invalid[0].anchors = [];
  assert.throws(() => score(pins, observations, invalid));
});

const file = {
  path: 'src/a.virune', checked: true, diagnostics: [7], cues: [2, 3],
  ranges: [[1, 1, 9, 1], [2, 3, 0, 0], [4, 4, 0, 2], [5, 5, 0, 3], [6, 6, 0, 4], [7, 7, 0, 0]],
};

test('diagnostic, tier, caller, cue, outside and stable ties have independent controls', () => {
  const lines = rank([file, { path: 'src/b.virune', checked: false, diagnostics: [], cues: [], ranges: [[8, 8, 0, 0]] }]);
  const order = m => [...lines].sort((a, b) => a.ranks[m] - b.ranks[m]).map(r => r.line);
  assert.deepEqual(order('D'), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(order('W'), [7, 1, 2, 3, 4, 5, 6, 8]);
  assert.deepEqual(order('T'), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(order('L'), [2, 3, 1, 4, 5, 6, 7, 8]);
  assert.deepEqual(order('C'), [7, 2, 3, 1, 4, 5, 6, 8]);
  assert.deepEqual(order('E'), [7, 6, 5, 4, 1, 2, 3, 8]);
  assert.deepEqual(order('U'), [7, 8, 6, 5, 4, 1, 2, 3]);
});

test('overlap, duplicate cues, unexplained lines and facts in unchecked files are not observations', () => {
  for (const change of [
    { ranges: [[1, 7, 1, 1], [7, 9, 2, 1]] }, { ranges: [[1, 7, -1, 1]] }, { ranges: [[1, 7, 0, 5]] },
    { cues: [2, 2] }, { diagnostics: [8] }, { checked: false }, { path: '../src/a.virune' },
  ]) assert.throws(() => rank([{ ...file, ...change }]));
  assert.throws(() => rank([file, file]));
});

test('zero-context right lines include blanks, apparent headers and unterminated lines', () => {
  const head = new Map([[file.path, 'same\n\n++ b/fake\nsame\nend']]);
  const prefix = 'diff --git a/selfhost/mvp/src/a.virune b/selfhost/mvp/src/a.virune\n' +
    '--- a/selfhost/mvp/src/a.virune\n+++ b/selfhost/mvp/src/a.virune\n';
  const patch = prefix + '@@ -1,0 +2,2 @@\n+\n+++ b/fake\n@@ -3 +5 @@\n-old\n+end\n\\ No newline at end of file\n';
  assert.deepEqual(additions(patch, head).get(file.path).lines, [2, 3, 5]);
  assert.equal(additions(prefix + '@@ -2 +1,0 @@\n-old\n', head).size, 0);
  for (const invalid of [patch.replace('+5', '+3'), patch.replace('+end', '+extra'),
    patch.replace('+2,2', '+2,3'), patch.replace('+++ b/selfhost', '+++ ../selfhost'),
    prefix + 'Binary files differ\n', prefix + '@@ -1 +2 @@\n']) {
    assert.throws(() => additions(invalid, head));
  }
});
