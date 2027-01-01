// Separate, descriptive diagnostics. No feedback to the measured ranking.
import assert from 'node:assert/strict';
import { sha } from './inputs.mjs';
import { methods } from './rank.mjs';
import { pairedTail } from './score.mjs';

const sum = values => values.reduce((n, x) => n + x, 0);
const mean = values => values.length ? sum(values) / values.length : null;
const byMethod = fn => Object.fromEntries(methods.map(key => [key, fn(key)]));
const phase = ['base', 'head', 'lexical', 'api', 'probe', 'omission'];
const extra = { D: [], A: [3], I: [2], L: [2], S: [4], C: [2, 3], E: [2, 3, 4] };

// Cold CPU in microseconds. Charge one complete check at a time in the
// registered order. Never substitute a cheaper path when a check is slow.
export function costPath(item, method) {
	const { sequence } = item.ranks[method];
	if (!sequence || !item.allLabeled) return null;
	const cpu = item.metrics.map(row => row[0]);
	const endpoints = cpu[0] + cpu[1];
	const analysis = sum(extra[method].map(i => cpu[i]));
	const one = endpoints + analysis + cpu[5 + sequence[0]];
	let untilStop = endpoints + analysis;
	for (const i of sequence) {
		untilStop += cpu[5 + i];
		if (item.rows[i].failure) return { analysis, one, untilStop, found: true };
	}
	return { analysis, one, untilStop, found: false };
}

function methodCosts(items, key) {
	const paths = items.map(item => costPath(item, key)).filter(Boolean);
	const found = paths.filter(track => track.found);
	const at = (seconds, reuse) => found.filter(path =>
		path.untilStop - (reuse ? path.analysis : 0) <= seconds * 1e6).length;
	return {
		included: paths.length, unavailable: items.length - paths.length,
		oneCPU: sum(paths.map(p => p.one)) / 1e6,
		stopCPU: sum(paths.map(p => p.untilStop)) / 1e6,
		found: found.length, noFailure: paths.length - found.length,
		meanFirstCPUAmongHits: mean(found.map(p => p.untilStop / 1e6)),
		budgets: [26, 52, 104].map(seconds => ({
			seconds, coldHits: at(seconds, false), alreadyGeneratedHits: at(seconds, true),
		})),
	};
}

export function summarizeCosts(cases, processes) {
	assert.equal(cases.length, processes.length);
	const samples = phase.map(() => []);
	const items = cases.map((item, index) => {
		const { pr, metrics } = processes[index];
		assert.equal(pr, item.pr);
		assert.equal(metrics.length, 5 + item.assigned);
		for (const [i, row] of metrics.entries()) {
			assert.equal(row.length, 4);
			assert(row.every(value => Number.isSafeInteger(value) && value >= 0));
			samples[Math.min(i, 5)].push(row);
		}
		return { ...item, metrics };
	});
	function compare(rows) {
		return {
			prs: rows.length,
			positives: rows.filter(item => item.positives).length,
			allChecksCPU: sum(rows.map(item => sum(item.metrics.filter((_, i) => i < 2 || i >= 5).map(m => m[0])))) / 1e6,
			methods: byMethod(key => methodCosts(rows, key)),
		};
	}
	const complete = items.filter(row => row.allLabeled);
	return {
		phases: samples.map((rows, i) => ({
			phase: phase[i], n: rows.length, cpu: sum(rows.map(x => x[0])) / 1e6,
			elapsed: sum(rows.map(x => x[1])) / 1e6, maxRSSKiB: Math.max(...rows.map(x => x[2])),
			bytes: sum(rows.map(x => x[3])),
		})),
		complete: compare(complete),
		matched: compare(complete.filter(row => row.ranks.C.sequence && row.ranks.E.sequence)),
	};
}

// Each blind block contains different PRs. A PR with no failing omission
// cannot give either arm a hit. Show this bound alongside all success counts.
function reviewerCase(item, response) {
	const { pr, assigned, allLabeled, rows, ranks, positives } = item;
	const { arm, block, seconds, p, bytes } = response;
	const timely = p !== undefined && seconds <= 90;
	const scored = allLabeled && timely;
	const files = [];
	if (p !== undefined) {
		assert(Number.isFinite(seconds) && seconds >= 0);
		assert.equal(p.length, assigned);
		assert(p.every(n => Number.isInteger(n) && n >= 0 && n <= 100));
	}
	if (scored) {
		for (const [i, row] of rows.entries()) {
			files.push({ actual: row.failure, S: row.S, prediction: p[i] >= 50, value: p[i] / 100 });
		}
	}
	const hit = scored && rows[p.indexOf(Math.max(...p))].failure;
	return {
		pr, arm, block, assigned, allLabeled, timely, scored, files, seconds, bytes,
		possible: allLabeled && positives > 0, hit,
		first: allLabeled && rows[0].failure, churn: allLabeled && ranks.D.hit,
		brier: mean(files.map(file => (file.value - Number(file.actual)) ** 2)),
	};
}

function armStats(rows) {
	const files = rows.flatMap(row => row.files);
	const count = predicate => rows.filter(predicate).length;
	const tp = files.filter(f => f.actual && f.prediction).length;
	const fp = files.filter(f => !f.actual && f.prediction).length;
	const tn = files.filter(f => !f.actual && !f.prediction).length;
	const fn = files.filter(f => f.actual && !f.prediction).length;
	const missingSignal = files.filter(f => f.S === 0 && f.actual);
	const falseSignal = files.filter(f => f.S === 1 && !f.actual);
	const submissions = rows.filter(r => r.seconds !== undefined);
	return {
		assigned: rows.length, allLabeled: count(r => r.allLabeled), submitted: submissions.length,
		timely: count(r => r.timely), scorable: count(r => r.scored), possible: count(r => r.possible),
		hits: count(r => r.hit), first: count(r => r.first), churn: count(r => r.churn),
		brier: mean(rows.filter(r => r.scored).map(r => r.brier)), meanProbability: mean(files.map(f => f.value)),
		elapsed: sum(submissions.map(r => r.seconds)), meanHitSeconds: mean(rows.filter(r => r.hit).map(r => r.seconds)),
		bytes: sum(submissions.map(r => r.bytes)), candidates: files.length, tp, fp, tn, fn,
		unscored: sum(rows.map(r => r.assigned)) - files.length,
		precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null,
		sKnown: files.filter(f => f.S !== null).length, sPositive: files.filter(f => f.S === 1).length,
		sZeroFailures: missingSignal.length, missedWithZero: missingSignal.filter(f => !f.prediction).length,
		sOnePasses: falseSignal.length, flaggedWithOne: falseSignal.filter(f => f.prediction).length,
	};
}

export function summarizeReviewer(cases, responses) {
	const items = new Map(cases.map(item => [item.pr, item]));
	const blocks = new Map();
	for (const response of responses) {
		const { pr, arm, block, id } = response;
		assert(items.has(pr) && ['C', 'E'].includes(arm));
		assert.equal(id, sha('packet-2026:' + pr).slice(0, 10));
		const pair = blocks.get(block) ?? {};
		assert(!pair[arm]);
		pair[arm] = reviewerCase(items.get(pr), response);
		blocks.set(block, pair);
		items.delete(pr);
	}
	assert.equal(items.size, 0);
	const all = [...blocks.values()];
	assert(all.every(pair => pair.C && pair.E));
	const complete = all.filter(({ C, E }) => C.allLabeled && E.allLabeled);
	const scored = complete.filter(({ C, E }) => C.scored && E.scored);
	const wins = complete.filter(({ C, E }) => E.hit && !C.hit).length;
	const losses = complete.filter(({ C, E }) => C.hit && !E.hit).length;
	const arms = group => ({ C: armStats(group.map(r => r.C)), E: armStats(group.map(r => r.E)) });
	const paired = arms(complete);
	const timely = arms(scored);
	return {
		assigned: arms(all), paired, timely,
		bothPossible: complete.filter(({ C, E }) => C.possible && E.possible).length,
		wins, losses, pairedExactTwoSided: pairedTail(wins, losses),
		meetsScreen: scored.length > 0 && wins > losses && timely.E.brier <= timely.C.brier
			&& paired.E.timely >= paired.C.timely,
	};
}
