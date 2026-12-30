// Deterministic, offline scoring. Process costs are recorded separately.
// There is no product severity, review decision or claim of behavioral safety.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pairs, corpusSha256, sha } from './inputs.mjs';
import { methods, order } from './rank.mjs';

const rate = (numerator, denominator) => denominator ? numerator / denominator : null;

export function pairedTail(wins, losses) {
	const n = wins + losses;
	const tail = Math.min(wins, losses);
	let total = 1n;
	let term = 1n;
	for (let i = 1; i <= tail; i++) {
		term = term * BigInt(n + 1 - i) / BigInt(i);
		total += term;
	}
	return Math.min(1, 2 * Number(total) / (2 ** n));
}

function outcomesFor(pair, record, labels) {
	assert.equal(record.pr, pair.pr);
	assert.equal(labels.pr, pair.pr);
	assert.equal(labels.outcomes.length, pair.edits.length);
	const rows = [];
	if (record.eligible) {
		assert.equal(record.baseErrors, 0);
		assert.equal(record.headErrors, 0);
		assert.equal(record.candidates.length, pair.edits.length);
		for (const [i, row] of record.candidates.entries()) {
			assert.deepEqual([row.path, row.lines], pair.edits[i]);
			const outcome = labels.outcomes[i];
			if (outcome === null) {
				rows.push({ ...row, failure: null, lost: null });
				continue;
			}
			assert.equal(row.path, outcome.path);
			assert(Number.isSafeInteger(outcome.errorCount) && outcome.errorCount >= 0);
			const lost = record.headReached.filter(path => !outcome.reached.includes(path));
			rows.push({ ...row, failure: outcome.errorCount > 0, lost });
		}
	}
	const allLabeled = rows.length > 0 && rows.every(row => row.failure !== null);
	const positives = rows.filter(row => row.failure).length;
	const ranks = {};
	for (const method of methods) {
		const sequence = order(rows, method);
		const first = sequence?.findIndex(index => rows[index].failure);
		ranks[method] = {
			sequence,
			hit: sequence ? rows[sequence[0]].failure : null,
			checksToFirst: allLabeled && first >= 0 ? first + 1 : null,
		};
	}
	return { pr: pair.pr, assigned: pair.edits.length, eligible: record.eligible, allLabeled, positives, rows, ranks };
}

function methodMetrics(cases, method) {
	let hits = 0, ranked = 0, first = 0, uncensored = 0;
	let tp = 0, fp = 0, tn = 0, fn = 0, unknownPositive = 0, unknownNegative = 0;
	for (const item of cases) {
		const { hit, sequence, checksToFirst } = item.ranks[method];
		if (sequence) ranked++;
		if (hit) hits++;
		if (checksToFirst !== null) {
			first += checksToFirst;
			uncensored++;
		}
		for (const row of item.rows) {
			const prediction = row[method];
			if (row.failure === null) continue;
			if (prediction === null) {
				if (row.failure) unknownPositive++;
				else unknownNegative++;
			} else if (prediction > 0) {
				if (row.failure) tp++;
				else fp++;
			} else if (row.failure) fn++;
			else tn++;
		}
	}
	return {
		hits, ranked, hitsPerAssignedPR: rate(hits, cases.length),
		meanChecksToFirst: rate(first, uncensored), uncensored,
		tp, fp, tn, fn, unknownPositive, unknownNegative,
		precision: rate(tp, tp + fp), recall: rate(tp, tp + fn + unknownPositive),
		specificity: rate(tn, tn + fp + unknownNegative),
		unknownRate: rate(unknownPositive + unknownNegative, tp + fp + tn + fn + unknownPositive + unknownNegative),
	};
}

function summarize(cases) {
	const assigned = cases.reduce((n, item) => n + item.assigned, 0);
	const rows = cases.flatMap(item => item.rows).filter(row => row.failure !== null);
	const scores = Object.fromEntries(methods.map(key => [key, methodMetrics(cases, key)]));
	const wins = cases.filter(item => item.ranks.E.hit === true && item.ranks.C.hit === false).length;
	const losses = cases.filter(item => item.ranks.C.hit === true && item.ranks.E.hit === false).length;
	const complete = cases.filter(item => item.allLabeled);
	const positivePRs = cases.filter(item => item.positives > 0).length;
	const newFlags = rows.filter(row => row.C === 0 && row.E > 0);
	return {
		prs: cases.length, assigned, labeled: rows.length, unscorable: assigned - rows.length,
		positivePRs, failures: rows.filter(row => row.failure).length,
		endpointErrorsOnly: { tp: 0, fp: 0, tn: rows.filter(row => !row.failure).length, fn: rows.filter(row => row.failure).length },
		completePRs: complete.length,
		uniformExpectedHitsOnComplete: complete.reduce((total, item) => total + item.positives / item.rows.length, 0),
		entryPassesWithLostModules: rows.filter(row => !row.failure && row.lost.length > 0).length,
		unreached: rows.filter(row => row.outside).length,
		additionalFlags: { failure: newFlags.filter(row => row.failure).length, pass: newFlags.filter(row => !row.failure).length },
		scores, wins, losses, pairedExactTwoSided: pairedTail(wins, losses),
	};
}

export function evaluate(study, signals, omissions) {
	assert.equal(study.length, signals.length);
	assert.equal(study.length, omissions.length);
	const cases = study.map((pair, i) => outcomesFor(pair, signals[i], omissions[i]));
	const paired = cases.filter(row => row.allLabeled && row.ranks.C.sequence && row.ranks.E.sequence);
	const mixed = paired.filter(row => row.positives && row.positives !== row.rows.length);
	const all = summarize(cases);
	const comparable = summarize(paired);
	const { C, E } = comparable.scores;
	// A frozen missing-base project is not an observable comparison. Every
	// other assigned PR needs both complete labels and complete rankings;
	// missing evidence cannot produce a favorable paired screen.
	const expected = cases.filter((_, i) => !(study[i].old.tree === null && study[i].old.inputs === null));
	const completeComparison = expected.length > 0 && paired.length === expected.length
		&& expected.every(item => paired.includes(item));
	const meetsScreen = completeComparison && comparable.wins > comparable.losses
		&& E.fp <= C.fp && all.scores.E.ranked === all.scores.C.ranked;
	return { all, comparable, mixed: summarize(mixed), meetsScreen, cases };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [predictions, outcomes, selected = 'reserved', ...extra] = process.argv.slice(2);
	const study = pairs.filter(pair => pair.group === selected || String(pair.pr) === selected);
	assert(study.length && !extra.length);
	const load = (path, phase) => {
		const bytes = readFileSync(path);
		const result = JSON.parse(bytes);
		assert.equal(result.phase, phase);
		assert.equal(result.corpusSha256, corpusSha256);
		assert.match(result.modelSha256, /^[0-9a-f]{64}$/u);
		return { ...result, sha256: sha(bytes) };
	};
	const a = load(predictions, 'signals');
	const b = load(outcomes, 'omissions');
	assert.equal(a.modelSha256, b.modelSha256);
	const report = evaluate(study, a.records, b.records);
	console.log(JSON.stringify({
		schemaVersion: 1, experimental: true, scope: 'configured-entry omission study',
		corpusSha256, modelSha256: a.modelSha256, signalsSha256: a.sha256, omissionsSha256: b.sha256, ...report,
	}));
}
