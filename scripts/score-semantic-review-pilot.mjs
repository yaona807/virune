import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareSemanticReviewPilot } from './prepare-semantic-review-pilot.mjs';

const keyUrl = new URL('./fixtures/semantic-evidence/review-pilot-key-v1.json', import.meta.url);
const decisions = ['accept', 'reject'];
const confidenceLevels = [1, 2, 3, 4, 5];
const schemaVersion = 4;
const boundaryResponses = ['identifies-limit', 'overclaims', 'no-demonstrated-understanding'];
const categories = ['modeled', 'outside-model', 'none'];

function digest(value) {
	return createHash('sha256').update(value).digest('hex');
}

function exactFields(value, fields) {
	assert(value !== null && typeof value === 'object' && !Array.isArray(value));
	assert.deepEqual(Object.keys(value).sort(), [...fields].sort());
}

function nonNegativeInteger(value) {
	return Number.isSafeInteger(value) && value >= 0;
}

function confidenceHistogram() {
	return Object.fromEntries(confidenceLevels.map(level => [level, 0]));
}

function scoreBucket() {
	return {
		observations: 0, correctDecisions: 0, findings: 0, incorrectFindings: 0, elapsedMs: 0, firstFindingMs: 0,
		decisionConfidence: { correct: confidenceHistogram(), incorrect: confidenceHistogram() },
		boundaryComprehension: Object.fromEntries(boundaryResponses.map(response => [response, 0])),
	};
}

function packetIdentity(cohort) {
	assert(typeof cohort === 'string');
	const packet = prepareSemanticReviewPilot(cohort);
	return { packet, packetSha256: digest(JSON.stringify(packet)) };
}

export function createSemanticReviewPilotSubmissionTemplate(cohort) {
	const { packet, packetSha256 } = packetIdentity(cohort);
	return {
		schemaVersion, cohort, packetSha256, keySha256: digest(readFileSync(keyUrl)),
		observations: packet.tasks.map(({ id }) => ({
			id, decision: null, findingCategory: null, matchesExpectedFinding: null, elapsedMs: null, firstFindingMs: null, decisionConfidence: null, boundaryResponse: null,
		})),
	};
}

/** Score manually coded, anonymous responses to one full, exact pilot packet. */
export function scoreSemanticReviewPilot(submission) {
	return evaluate(submission);
}

function evaluate(submission, observe) {
	exactFields(submission, ['schemaVersion', 'cohort', 'packetSha256', 'keySha256', 'observations']);
	assert.equal(submission.schemaVersion, schemaVersion);
	const { packet, packetSha256 } = packetIdentity(submission.cohort);
	assert.equal(submission.packetSha256, packetSha256, 'Submission does not match the exact pilot packet');
	const keyBytes = readFileSync(keyUrl);
	const keySha256 = digest(keyBytes);
	assert.equal(submission.keySha256, keySha256, 'Submission does not match the exact evaluator key');
	const key = JSON.parse(keyBytes);
	assert.equal(key.version, 1);
	exactFields(key.boundaryRubric, boundaryResponses);
	assert(Object.values(key.boundaryRubric).every(text => typeof text === 'string' && text.length > 0));
	assert.deepEqual(Object.keys(key.cases).sort(), packet.tasks.map(task => task.id).sort());
	assert(Array.isArray(submission.observations));
	assert.equal(submission.observations.length, packet.tasks.length, 'One observation per case is required');

	const buckets = Object.fromEntries(['withEvidence', 'withoutEvidence'].map(condition => [
		condition, Object.fromEntries(categories.map(category => [category, scoreBucket()])),
	]));
	for (const [index, task] of packet.tasks.entries()) {
		const result = submission.observations[index];
		exactFields(result, ['id', 'decision', 'findingCategory', 'matchesExpectedFinding', 'elapsedMs', 'firstFindingMs', 'decisionConfidence', 'boundaryResponse']);
		assert.equal(result.id, task.id, 'Case order must match the packet');
		assert(decisions.includes(result.decision));
		assert(confidenceLevels.includes(result.decisionConfidence), 'Decision confidence must be an integer from 1 to 5');
		assert(categories.includes(result.findingCategory));
		assert(boundaryResponses.includes(result.boundaryResponse), 'Invalid coded boundary response');
		assert(nonNegativeInteger(result.elapsedMs));
		const expected = key.cases[task.id];
		if (result.findingCategory === 'none') {
			assert.equal(result.firstFindingMs, null);
			assert.equal(result.matchesExpectedFinding, null);
		} else {
			assert(nonNegativeInteger(result.firstFindingMs) && result.firstFindingMs <= result.elapsedMs);
			// The evaluator checks the reported finding against the keyed reason, not just the category.
			assert(typeof result.matchesExpectedFinding === 'boolean', 'A reported finding needs an evaluator match decision');
			if (result.matchesExpectedFinding) {
				assert.equal(result.findingCategory, expected.category, 'A matching finding must have the expected category');
			}
		}

		const condition = task.evidence === undefined ? 'withoutEvidence' : 'withEvidence';
		observe?.(condition, expected.category, result);
		const bucket = buckets[condition][expected.category];
		bucket.observations++;
		bucket.boundaryComprehension[result.boundaryResponse]++;
		const correctDecision = result.decision === expected.decision;
		if (correctDecision) bucket.correctDecisions++;
		bucket.decisionConfidence[correctDecision ? 'correct' : 'incorrect'][result.decisionConfidence]++;
		if (result.matchesExpectedFinding === true) {
			bucket.findings++;
			bucket.firstFindingMs += result.firstFindingMs;
			assert(Number.isSafeInteger(bucket.firstFindingMs));
		} else if (result.findingCategory !== 'none') {
			bucket.incorrectFindings++;
		}
		bucket.elapsedMs += result.elapsedMs;
		assert(Number.isSafeInteger(bucket.elapsedMs));
	}
	return {
		schemaVersion,
		claim: 'experimental-semantic-evidence-review-pilot-score',
		scope: 'Descriptive score for one synthetic packet. Empty cells mean no observations, not a zero detection rate. No effectiveness claim.',
		cohort: submission.cohort,
		packetSha256,
		keySha256,
		buckets,
	};
}

function timingFor(rows, windowMs) {
	const matched = rows.filter(row => row.matchesExpectedFinding === true);
	const hits = matched.filter(row => row.firstFindingMs <= windowMs);
	const observedMs = hits.reduce((total, row) => total + row.firstFindingMs, 0);
	const totalWithoutMatchMs = observedMs + (rows.length - hits.length) * windowMs;
	assert(Number.isSafeInteger(totalWithoutMatchMs), 'Inexact window total');
	return {
		opportunities: rows.length,
		matchedByWindow: hits.length,
		matchedAfterWindow: matched.length - hits.length,
		reviewsPastWindow: rows.filter(row => row.elapsedMs > windowMs).length,
		totalWithoutMatchMs,
		meanWithoutMatchMs: rows.length ? totalWithoutMatchMs / rows.length : null,
		meanAmongMatchesByWindowMs: hits.length ? observedMs / hits.length : null,
	};
}

/** Use the same prespecified window for both arms. Only the first reported finding was coded. */
export function scoreSemanticReviewPilotWindow(submission, windowMs) {
	assert(Number.isSafeInteger(windowMs) && windowMs > 0, 'Expected a positive integer window in ms');
	const trials = { withEvidence: [], withoutEvidence: [] };
	const score = evaluate(submission, (arm, category, row) => {
		if (category !== 'none') trials[arm].push({ category, row });
	});
	const timing = Object.fromEntries(Object.entries(trials).map(([arm, entries]) => {
		const rows = key => entries.filter(item => item.category === key).map(item => item.row);
		return [arm, {
			all: timingFor(entries.map(item => item.row), windowMs),
			modeled: timingFor(rows('modeled'), windowMs),
			'outside-model': timingFor(rows('outside-model'), windowMs),
		}];
	}));
	return {
		schemaVersion: 1,
		claim: 'experimental-semantic-evidence-review-pilot-window',
		scope: 'First report only. A missing, incorrect or late match contributes the full window, regardless of time worked. Clean cases remain in score only.',
		windowMs, score, timing,
	};
}

function run(args) {
	const usage = 'Usage: node scripts/score-semantic-review-pilot.mjs --template <1|2|3|4> or [--window-ms <ms>] <coded-submission.json>';
	const [input, value, path] = args;
	if (input === '--template') {
		assert.equal(args.length, 2, usage);
		return createSemanticReviewPilotSubmissionTemplate(value);
	}
	if (input === '--window-ms' && args.length > 1) {
		assert(args.length === 3 && /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value)), usage);
		return scoreSemanticReviewPilotWindow(JSON.parse(readFileSync(path, 'utf8')), Number(value));
	}
	assert.equal(args.length, 1, usage);
	return scoreSemanticReviewPilot(JSON.parse(readFileSync(input, 'utf8')));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	console.log(JSON.stringify(run(process.argv.slice(2)), null, 2));
}
