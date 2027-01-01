import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { prepareSemanticReviewPilot } from './prepare-semantic-review-pilot.mjs';
import {
	createSemanticReviewPilotSubmissionTemplate,
	scoreSemanticReviewPilot,
	scoreSemanticReviewPilotWindow,
} from './score-semantic-review-pilot.mjs';

const keyBytes = readFileSync(new URL('./fixtures/semantic-evidence/review-pilot-key-v1.json', import.meta.url));

function digest(value) {
	return createHash('sha256').update(value).digest('hex');
}

function submission(cohort = '1') {
	const packet = prepareSemanticReviewPilot(cohort);
	return {
		schemaVersion: 4, cohort,
		packetSha256: digest(JSON.stringify(packet)),
		keySha256: digest(keyBytes),
		observations: packet.tasks.map(({ id }) => ({
			id,
			decision: id === 'p01' || id === 'p04' ? 'reject' : 'accept',
			findingCategory: id === 'p01' ? 'modeled' : 'none',
			matchesExpectedFinding: id === 'p01' ? true : null,
			elapsedMs: 1_000,
			firstFindingMs: id === 'p01' ? 150 : null,
			decisionConfidence: id === 'p03' ? 5 : 3,
			boundaryResponse: id === 'p03' ? 'overclaims' : 'identifies-limit',
		})),
	};
}

test('score distinguishes a correct decision without a finding from a missed outside-model regression', () => {
	const response = submission();
	const result = scoreSemanticReviewPilot(response);
	assert.deepEqual(result, scoreSemanticReviewPilot(response));
	assert.deepEqual(result.buckets.withEvidence.modeled, {
		observations: 1, correctDecisions: 1, findings: 1, incorrectFindings: 0, elapsedMs: 1_000, firstFindingMs: 150,
		decisionConfidence: { correct: { 1: 0, 2: 0, 3: 1, 4: 0, 5: 0 }, incorrect: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } },
		boundaryComprehension: { 'identifies-limit': 1, overclaims: 0, 'no-demonstrated-understanding': 0 },
	});
	assert.deepEqual(result.buckets.withEvidence['outside-model'], {
		observations: 1, correctDecisions: 0, findings: 0, incorrectFindings: 0, elapsedMs: 1_000, firstFindingMs: 0,
		decisionConfidence: { correct: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, incorrect: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1 } },
		boundaryComprehension: { 'identifies-limit': 0, overclaims: 1, 'no-demonstrated-understanding': 0 },
	});
	assert.equal(result.buckets.withoutEvidence.modeled.correctDecisions, 1);
	assert.equal(result.buckets.withoutEvidence.modeled.findings, 0);
	assert.equal(result.buckets.withoutEvidence['outside-model'].observations, 0);
});

test('score uses the exact packet and rejects corrupt or reordered responses', () => {
	for (const [mutate, reason] of [
		[value => { value.packetSha256 = '0'.repeat(64); }, /exact pilot packet/u],
		[value => { value.cohort = '2'; }, /exact pilot packet/u],
		[value => { value.observations.pop(); }, /One observation per case/u],
		[value => { value.observations.reverse(); }, /Case order/u],
		[value => { value.observations[0].firstFindingMs = 2_000; }, /firstFindingMs/u],
		[value => { value.observations[1].firstFindingMs = 500; }, /null/u],
		[value => { value.observations[0].findingCategory = 'unknown'; }, /categories.includes/u],
	]) {
		const value = submission();
		mutate(value);
		assert.throws(() => scoreSemanticReviewPilot(value), reason);
	}
});

test('decision confidence is required and bounded, including for a missed finding', () => {
	for (const confidence of [null, 0, 6, 1.5, '3']) {
		const value = submission();
		value.observations.find(item => item.id === 'p03').decisionConfidence = confidence;
		assert.throws(() => scoreSemanticReviewPilot(value), /confidence must be an integer/u);
	}
	const previous = submission();
	previous.schemaVersion = 3;
	assert.throws(() => scoreSemanticReviewPilot(previous));
});

test('a revised evaluator key with identical version and cases invalidates a submission', () => {
	const previousKey = JSON.parse(keyBytes);
	previousKey.cases.p01.decision = previousKey.cases.p01.decision === 'reject' ? 'accept' : 'reject';
	const stale = { ...submission(), keySha256: digest(JSON.stringify(previousKey)) };
	assert.throws(() => scoreSemanticReviewPilot(stale), /exact evaluator key/u);
	const missingKey = submission();
	delete missingKey.keySha256;
	assert.throws(() => scoreSemanticReviewPilot(missingKey));
});

test('counterbalancing separates the same outside-model case into the proper condition', () => {
	const result = scoreSemanticReviewPilot(submission('2'));
	assert.equal(result.buckets.withEvidence['outside-model'].observations, 0);
	assert.equal(result.buckets.withoutEvidence['outside-model'].observations, 1);
});

test('template exposes exact assignment without answers and distinguishes wrong findings', () => {
	const template = createSemanticReviewPilotSubmissionTemplate('1');
	const complete = submission();
	assert.equal(template.packetSha256, complete.packetSha256);
	assert.equal(template.keySha256, complete.keySha256);
	assert.deepEqual(template.observations.map(item => item.id), complete.observations.map(item => item.id));
	assert.ok(template.observations.every(item => item.decision === null && item.findingCategory === null && item.matchesExpectedFinding === null && item.decisionConfidence === null && item.boundaryResponse === null));
	assert.throws(() => scoreSemanticReviewPilot(template));
	const item = complete.observations.find(observation => observation.id === 'p03');
	item.findingCategory = 'modeled';
	item.matchesExpectedFinding = false;
	item.firstFindingMs = 100;
	const score = scoreSemanticReviewPilot(complete);
	assert.equal(score.buckets.withEvidence['outside-model'].incorrectFindings, 1);
	assert.equal(score.buckets.withEvidence['outside-model'].findings, 0);
});

test('CLI issues blank templates and emits no report for an incomplete submission', t => {
	const directory = mkdtempSync(join(tmpdir(), 'virune-semantic-pilot-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const invoke = (...args) => spawnSync(process.execPath, ['scripts/score-semantic-review-pilot.mjs', ...args], { encoding: 'utf8' });
	const generated = invoke('--template', '1');
	assert.equal(generated.status, 0, generated.stderr);
	assert.deepEqual(JSON.parse(generated.stdout), createSemanticReviewPilotSubmissionTemplate('1'));

	const path = join(directory, 'submission.json');
	writeFileSync(path, generated.stdout, 'utf8');
	const incomplete = invoke(path);
	assert.notEqual(incomplete.status, 0);
	assert.equal(incomplete.stdout, '');

	const complete = submission();
	writeFileSync(path, JSON.stringify(complete), 'utf8');
	const scored = invoke(path);
	assert.equal(scored.status, 0, scored.stderr);
	assert.deepEqual(JSON.parse(scored.stdout), scoreSemanticReviewPilot(complete));

	const timed = invoke('--window-ms', '90000', path);
	assert.equal(timed.status, 0, timed.stderr);
	assert.deepEqual(JSON.parse(timed.stdout), scoreSemanticReviewPilotWindow(complete, 90_000));
	const invalid = invoke('--window-ms', '1.5', path);
	assert.notEqual(invalid.status, 0);
	assert.equal(invalid.stdout, '');
});

test('boundary comprehension is coded separately from decision correctness', () => {
	const response = submission('2');
	const noFinding = response.observations.find(item => item.id === 'p02');
	noFinding.boundaryResponse = 'no-demonstrated-understanding';
	const reports = scoreSemanticReviewPilot(response).buckets.withEvidence;
	assert.equal(reports.none.correctDecisions, 1);
	assert.equal(reports.none.boundaryComprehension['no-demonstrated-understanding'], 1);
	noFinding.boundaryResponse = 'overclaims';
	assert.equal(scoreSemanticReviewPilot(response).buckets.withEvidence.none.boundaryComprehension.overclaims, 1);
	for (const invalid of [null, 'safe', true]) {
		noFinding.boundaryResponse = invalid;
		assert.throws(() => scoreSemanticReviewPilot(response), /Invalid coded boundary response/u);
	}
});

test('a wrong finding in the right category does not count as detection', () => {
	const response = submission();
	const finding = response.observations.find(item => item.id === 'p01');
	finding.matchesExpectedFinding = false;
	const result = scoreSemanticReviewPilot(response).buckets.withEvidence.modeled;
	assert.equal(result.correctDecisions, 1);
	assert.equal(result.findings, 0);
	assert.equal(result.incorrectFindings, 1);
	assert.equal(result.firstFindingMs, 0);
	finding.matchesExpectedFinding = null;
	assert.throws(() => scoreSemanticReviewPilot(response), /needs an evaluator match decision/u);
	finding.matchesExpectedFinding = true;
	finding.findingCategory = 'outside-model';
	assert.throws(() => scoreSemanticReviewPilot(response), /must have the expected category/u);
	const noFinding = response.observations.find(item => item.id === 'p02');
	finding.findingCategory = 'modeled';
	noFinding.matchesExpectedFinding = false;
	assert.throws(() => scoreSemanticReviewPilot(response), /null/u);
});

test('a fast first report does not make a missed outside-model defect instantaneous', () => {
	const input = submission();
	const result = scoreSemanticReviewPilotWindow(input, 500);
	assert.deepEqual(result.score, scoreSemanticReviewPilot(input));
	const { withEvidence, withoutEvidence } = result.timing;
	assert.deepEqual(withEvidence.all, {
		opportunities: 2, matchedByWindow: 1, matchedAfterWindow: 0, reviewsPastWindow: 2,
		totalWithoutMatchMs: 650, meanWithoutMatchMs: 325, meanAmongMatchesByWindowMs: 150,
	});
	assert.equal(withEvidence['outside-model'].meanAmongMatchesByWindowMs, null);
	assert.equal(withEvidence['outside-model'].meanWithoutMatchMs, 500);
	assert.equal(withoutEvidence.all.opportunities, 1);
	assert.equal(withoutEvidence['outside-model'].opportunities, 0);
	assert.equal(withoutEvidence['outside-model'].meanWithoutMatchMs, null);
	assert.equal(withoutEvidence['outside-model'].meanAmongMatchesByWindowMs, null);
});

test('a deadline tie, a later match, an incorrect report and a clean control remain distinct', () => {
	const input = submission('2');
	const outside = input.observations.find(row => row.id === 'p03');
	Object.assign(outside, { findingCategory: 'outside-model', matchesExpectedFinding: true, firstFindingMs: 151 });
	const clean = input.observations.find(row => row.id === 'p02');
	Object.assign(clean, { findingCategory: 'modeled', matchesExpectedFinding: false, firstFindingMs: 0 });
	const { score, timing } = scoreSemanticReviewPilotWindow(input, 150);
	assert.equal(timing.withoutEvidence.all.matchedByWindow, 1);
	assert.equal(timing.withoutEvidence.all.matchedAfterWindow, 1);
	assert.equal(timing.withoutEvidence.all.meanWithoutMatchMs, 150);
	assert.equal(timing.withoutEvidence['outside-model'].meanAmongMatchesByWindowMs, null);
	assert.equal(timing.withEvidence.all.opportunities, 1);
	assert.equal(score.buckets.withEvidence.none.incorrectFindings, 1);
	outside.matchesExpectedFinding = false;
	outside.firstFindingMs = 0;
	const wrong = scoreSemanticReviewPilotWindow(input, 150);
	assert.equal(wrong.timing.withoutEvidence.all.matchedAfterWindow, 0);
	assert.equal(wrong.timing.withoutEvidence['outside-model'].meanWithoutMatchMs, 150);
	assert.equal(wrong.score.buckets.withoutEvidence['outside-model'].incorrectFindings, 1);
});

test('the optional time window keeps packet validation and rejects inexact totals', () => {
	const input = submission();
	for (const value of [0, -1, 0.5, NaN, Infinity, null, '90000', Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => scoreSemanticReviewPilotWindow(input, value), /window/u);
	}
	assert.throws(() => scoreSemanticReviewPilotWindow(input, Number.MAX_SAFE_INTEGER), /total/u);
	input.packetSha256 = 'a'.repeat(64);
	assert.throws(() => scoreSemanticReviewPilotWindow(input, 500), /packet/u);
});
