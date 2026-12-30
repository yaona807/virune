import assert from 'node:assert/strict';
import test from 'node:test';
import { constants, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, omit, pairs, readRegular } from './inputs.mjs';
import { check } from './check.mjs';
import { assignments, excerpt } from './packets.mjs';
import { changedApi, lexical, linked } from './signals.mjs';
import { order, screen } from './rank.mjs';
import { evaluate, pairedTail } from './score.mjs';
import { costPath, summarizeCosts, summarizeReviewer } from './secondary.mjs';
import { reference, replay } from './replay.mjs';

const a = 'src/main.virune';
const b = 'src/lib.virune';
const c = 'src/extra.virune';
const config = JSON.stringify({ languageVersion: '1.0', platform: 'node', sourceDir: 'src', outDir: 'dist', entry: a, target: 'es2022' });
const old = new Map([
	['virune.json', config],
	[a, 'import { value } from "./lib.virune"\n\npub fn main() -> Int => value()\n'],
	[b, 'pub fn value() -> Int => 1\n'],
	[c, 'pub fn extra() -> Int => 2\n'],
]);
const next = new Map([
	['virune.json', config],
	[a, old.get(a).replace('value()', 'value(1)')],
	[b, 'pub fn value(n: Int) -> Int => n\n'],
	[c, 'pub fn extra() -> Int => 3\n'],
]);
const pair = { pr: 42, old: { inputs: digest(old) }, new: { inputs: digest(next) }, edits: [[a, 3], [b, 3], [c, 8]] };

test('staged file reads enforce byte limits and refuse directories, symlinks and hard links',
	{ skip: !constants.O_NOFOLLOW || !constants.O_NONBLOCK }, t => {
		const dir = mkdtempSync(join(tmpdir(), 'virune-omission-'));
		t.after(() => rmSync(dir, { recursive: true }));
		const name = join(dir, 'sample');
		const link = join(dir, 'link');
		writeFileSync(name, 'abc', { flag: 'wx' });
		assert.deepEqual(readRegular(name, 3), Buffer.from('abc'));
		assert.throws(() => readRegular(name, 2));
		assert.throws(() => readRegular(dir, 8192));
		symlinkSync(name, link);
		assert.throws(() => readRegular(link, 3));
		linkSync(name, join(dir, 'second'));
		assert.throws(() => readRegular(name, 3));
	});

test('the fixed screen preserves all assignments, including the unavailable base', () => {
	const reserved = pairs.filter(item => item.group === 'reserved');
	assert.equal(new Set(pairs.map(item => item.pr)).size, 75);
	assert.equal(reserved.length, 72);
	assert.equal(reserved.reduce((n, item) => n + item.edits.length, 0), 193);
	assert.deepEqual(reserved.filter(item => !item.old.tree).map(item => item.pr), [108]);
});

test('omit one file, including a creation or deletion, retaining every other input', () => {
	const one = omit(old, next, b);
	assert.equal(one.get(a), next.get(a));
	assert.equal(one.get(b), old.get(b));
	assert.equal(one.get(c), next.get(c));
	assert.notEqual(next.get(b), old.get(b));
	const smaller = new Map(old);
	smaller.delete(b);
	assert.deepEqual(omit(smaller, old, b), smaller);
	assert.deepEqual(omit(old, smaller, b), old);
	assert.throws(() => omit(old, next, 'virune.json'));
	assert.throws(() => omit(old, old, a));
});

test('clean endpoints, two failing co-edits and a passing detached edit', async () => {
	const run = files => check(process.cwd(), files);
	const base = await run(old);
	const head = await run(next);
	assert.equal(base.errors.length + head.errors.length, 0);
	assert.deepEqual(head.reached, [b, a]);
	assert.deepEqual(head.supplied, [c, b, a]);
	assert((await run(omit(old, next, b))).errors.length);
	assert((await run(omit(old, next, a))).errors.length);
	assert.equal((await run(omit(old, next, c))).errors.length, 0);
	const noLib = new Map(old);
	noLib.delete(b);
	const absent = await run(noLib);
	assert.deepEqual(absent.missing, [b]);
	assert(absent.errors.some(error => error.code === 'L5001'));
});

test('distinct controls for API, import syntax, token counts and checked cross-file edges', async () => {
	const api = type => ({ modules: [{ path: 'lib.virune', declarations: [{ name: 'value', signature: type }] }] });
	assert.deepEqual(changedApi(pair, api('Int'), api('String')), [b]);
	assert.deepEqual(await lexical(pair, old, next), { imports: [], tokens: [] });
	const repeated = new Map(next);
	repeated.set(a, next.get(a).replace('value(1)', 'value(1) + value(2)'));
	assert.deepEqual(await lexical(pair, old, repeated), { imports: [], tokens: [b, a] });
	const edge = (caller, added, removed = []) => ({ caller, added, removed });
	const signals = { observedDirectTargetChanges: [
		edge(a + '#main', [], [b + '#value']), edge(a + '#main', [a + '#local']),
		edge(c + '#extra', ['src/elsewhere.virune#unrelated']),
	] };
	assert.deepEqual(linked(pair, signals), [b, a]);
});

test('added files and detached files have different coverage; one missing component prevents a full ranking', () => {
	const state = (inputs, supplied) => ({ inputs, reached: supplied, supplied, errors: [] });
	const base = state(pair.old.inputs, [a, b]);
	const head = state(pair.new.inputs, [a, b, c]);
	const closure = { base: [[a], [b]], head: [[a], [b], [c]] };
	const facts = { base, head, api: { api: [c] }, lexical: { imports: [], tokens: [b] },
		probe: { probe: { experimentalCheckedSourceClosure: closure }, linked: [a, b] } };
	const first = screen(pair, facts).candidates;
	assert.equal(first[2].kind, 'added');
	assert.deepEqual(order(first, 'C'), [2, 1, 0]);
	assert.deepEqual(order(first, 'E'), [1, 2, 0]);
	const detached = screen(pair, { ...facts, base: { ...base, supplied: [a, b, c] } }).candidates;
	assert.equal(detached[2].S, null);
	assert.equal(order(detached, 'E'), null);
	assert.deepEqual(order(detached, 'C'), [2, 1, 0]);
	assert.equal(screen(pair, { ...facts, base: null }).eligible, false);
});

test('unscorable labels, random hits, marginal flags, coverage loss and paired tails are not conflated', () => {
	const trial = (path, errorCount) => ({ path, errorCount, reached: [a] });
	const labels = [{ pr: 42, outcomes: [trial(a, 0), trial(b, 1), trial(c, 0)] }];
	const record = { pr: 42, eligible: true, baseErrors: 0, headErrors: 0, headReached: [a, b],
		candidates: pair.edits.map(([path, lines], i) => ({
			path, lines, D: 1, A: 0, I: 0, L: 0, C: 0, S: Number(i === 1), E: Number(i === 1),
		})) };
	const first = evaluate([pair], [record], labels);
	assert.equal(first.all.wins, 1);
	assert.equal(first.meetsScreen, true);
	assert.equal(first.mixed.prs, 1);
	assert.equal(first.all.uniformExpectedHitsOnComplete, 1 / 3);
	assert.equal(first.all.scores.C.meanChecksToFirst, 2);
	assert.equal(first.all.entryPassesWithLostModules, 2);
	assert.deepEqual(first.all.additionalFlags, { failure: 1, pass: 0 });
	labels[0].outcomes[1] = null;
	const missing = evaluate([pair], [record], labels);
	assert.equal(missing.all.unscorable, 1);
	assert.equal(missing.comparable.prs, 0);
	assert.equal(missing.all.scores.E.hits, 0);
	assert.equal(missing.meetsScreen, false);
	// Even if the selected failure and selected pass are both known, a
	// missing unrelated label makes the PR incomplete. Do not pass the screen.
	labels[0].outcomes[1] = trial(b, 1);
	labels[0].outcomes[0] = trial(a, 0);
	labels[0].outcomes[2] = null;
	const partlyLabeled = evaluate([pair], [record], labels);
	// Here C selects c (unknown), E selects b (failure): not a paired win.
	assert.equal(partlyLabeled.all.wins, 0);
	assert.equal(partlyLabeled.comparable.prs, 0);
	assert.equal(partlyLabeled.meetsScreen, false);
	const complete = [{ pr: 42, outcomes: [trial(a, 0), trial(b, 1), trial(c, 0)] }];
	const incomplete = structuredClone(complete);
	incomplete[0].outcomes[0] = null;
	const observedSelections = evaluate([pair], [record], incomplete);
	assert.equal(observedSelections.all.wins, 1);
	assert.equal(observedSelections.comparable.prs, 0);
	assert.equal(observedSelections.meetsScreen, false);
	const another = { ...pair, pr: 43 };
	const unavailable = { pr: 43, eligible: false, candidates: [] };
	const unavailableLabels = { pr: 43, outcomes: pair.edits.map(() => null) };
	assert.equal(evaluate([pair, another], [record, unavailable], [...complete, unavailableLabels]).meetsScreen, false);
	const declaredAbsent = { ...another, old: { tree: null, inputs: null } };
	assert.equal(evaluate([pair, declaredAbsent], [record, unavailable], [...complete, unavailableLabels]).meetsScreen, true);
	assert.equal(pairedTail(3, 0), 0.25);
	assert.equal(pairedTail(1, 1), 1);
	assert.equal(pairedTail(0, 0), 1);
});

test('a successful check after reverting a consumer can lose a module', async () => {
	const file = new Map(next);
	file.set(a, 'pub fn main() -> Int => 1\n');
	const after = await check(process.cwd(), omit(file, next, a));
	assert.equal(after.errors.length, 0);
	assert(after.supplied.includes(b) && !after.reached.includes(b));
});

test('the compact projection re-scores to the exact first-pass report', () => {
	const report = replay(reference);
	assert.deepEqual([report.all.prs, report.all.labeled, report.all.failures], [72, 187, 56]);
	assert.deepEqual([report.all.scores.C.hits, report.all.scores.E.hits], [19, 19]);
	assert.deepEqual(report.comparable.additionalFlags, { failure: 0, pass: 4 });
	assert.equal(report.all.entryPassesWithLostModules, 19);
	assert.equal(report.meetsScreen, false);
	const altered = structuredClone(reference);
	altered.omissions[0].checks[0][0] = 1;
	assert.throws(() => replay(altered));
});

test('charge endpoints and all attempted omissions in order, without skipping a costly first miss', () => {
	const ranks = Object.fromEntries(['D', 'A', 'I', 'L', 'S', 'C', 'E'].map(key => [key, { sequence: [0, 1] }]));
	const item = { pr: 1, assigned: 2, positives: 1, ranks, allLabeled: true, rows: [{ failure: false }, { failure: true }] };
	const metrics = [1, 2, 3, 4, 5, 10, 2].map(t => [t * 1e6, t * 1e6, 1, 1]);
	const data = summarizeCosts([item], [{ pr: 1, metrics }]);
	assert.equal(data.matched.allChecksCPU, 15);
	assert.deepEqual(costPath({ ...item, metrics }, 'E'), { analysis: 12e6, one: 25e6, untilStop: 27e6, found: true });
	assert.deepEqual(data.matched.methods.E.budgets[0], { seconds: 26, coldHits: 0, alreadyGeneratedHits: 1 });
	assert.equal(data.matched.methods.C.budgets[0].coldHits, 1);
	assert.equal(costPath({ ...item, allLabeled: false, metrics }, 'E'), null);
});

test('reconstruct all assignments and the blind presentation order without consulting outcomes', () => {
	const plan = assignments();
	assert.deepEqual(reference.responses.map(({ pr, id, arm, block }) => ({ pr, id, arm, block })),
		plan.map(({ pr, id, arm, block }) => ({ pr, id, arm, block })));
	assert.deepEqual(excerpt(['a', 'b', 'c', 'd'], 6, true), ['a', 'b', 'd']);
	assert.deepEqual(excerpt(['あ', 'b', 'c'], 4, false), ['あ']);
	assert.deepEqual(excerpt(['あ', 'b', 'c'], 3, true), ['c']);
});

test('reviewer hits cannot exceed opportunities and a late answer earns no hit', () => {
	const { cases } = replay(reference);
	const assignments = structuredClone(reference.responses);
	const result = summarizeReviewer(cases, assignments);
	assert.equal(result.bothPossible, 13);
	assert.deepEqual([result.paired.C.hits, result.paired.C.possible], [14, 14]);
	assert.deepEqual([result.paired.E.hits, result.paired.E.possible], [19, 19]);
	assert.deepEqual([result.paired.C.fn, result.paired.E.fn], [1, 0]);
	assert.deepEqual([result.assigned.C.unscored, result.assigned.E.unscored], [6, 0]);
	assert.equal(result.pairedExactTwoSided, 0.125);
	assignments.find(r => r.arm === 'E' && r.block !== 36 && cases.find(row => row.pr === r.pr).positives).seconds = 91;
	const late = summarizeReviewer(cases, assignments);
	assert.equal(late.paired.E.hits, 18);
	assert.equal(late.timely.E.assigned, 34);
	assert.equal(late.meetsScreen, false);
	assert.throws(() => summarizeReviewer(cases, assignments.slice(1)));
});
