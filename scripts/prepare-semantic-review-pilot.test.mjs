import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { prepareSemanticReviewPilot } from './prepare-semantic-review-pilot.mjs';

test('case and presentation position are each balanced independently of evidence', () => {
	const cohorts = ['1', '2', '3', '4'].map(cohort => prepareSemanticReviewPilot(cohort));
	const [forward, reverse, forwardControl, reverseControl] = cohorts;
	const caseIds = packet => packet.tasks.map(task => task.id);
	assert.deepEqual(forward, prepareSemanticReviewPilot('1'));
	assert.deepEqual(caseIds(forwardControl), caseIds(forward));
	assert.deepEqual(caseIds(reverse), caseIds(forward).reverse());
	assert.deepEqual(caseIds(reverseControl), caseIds(reverse));
	const withEvidence = tasks => tasks.filter(task => task.evidence !== undefined).length;
	for (const packet of cohorts) {
		assert.equal(new Set(caseIds(packet)).size, forward.tasks.length);
		assert.equal(withEvidence(packet.tasks), 2);
	}
	for (const [position, task] of forward.tasks.entries()) {
		assert.equal(withEvidence(cohorts.map(packet => packet.tasks[position])), 2);
		const variants = cohorts.map(packet => packet.tasks.find(other => other.id === task.id));
		assert.equal(withEvidence(variants), 2);
		const { evidence: expectedEvidence, ...expectedBaseline } = task;
		for (const { evidence, ...baseline } of variants) {
			assert.deepEqual(baseline, expectedBaseline);
			if (evidence !== undefined && expectedEvidence !== undefined) assert.deepEqual(evidence, expectedEvidence);
		}
	}
});

test('the evaluator key is separate and includes a defect ordinary analysis does not diagnose', () => {
	const key = JSON.parse(readFileSync(new URL('./fixtures/semantic-evidence/review-pilot-key-v1.json', import.meta.url)));
	const packet = prepareSemanticReviewPilot('1');
	assert.equal(key.version, 1);
	assert.deepEqual(Object.keys(key.cases), packet.tasks.map(task => task.id));
	assert.equal(Object.hasOwn(packet, 'answers'), false);
	assert.match(packet.prompt, /After recording the decision and timing/u);
	for (const rubricText of Object.values(key.boundaryRubric)) assert.ok(!JSON.stringify(packet).includes(rubricText));
	for (const entry of Object.values(key.cases)) assert.ok(!JSON.stringify(packet).includes(entry.reason));
	const logicDefect = packet.tasks.find(task => task.id === 'p03');
	assert.equal(key.cases.p03.category, 'outside-model');
	assert.deepEqual(logicDefect.compilerDiagnostics, { before: [], after: [] });
	assert.equal(logicDefect.evidence.before.roots[0].publicAbi[0].signature, logicDefect.evidence.after.roots[0].publicAbi[0].signature);
	assert.notEqual(logicDefect.evidence.before.roots[0].implementationSha256, logicDefect.evidence.after.roots[0].implementationSha256);
	assert.throws(() => prepareSemanticReviewPilot('unknown'), /Usage:/u);
	assert.throws(() => prepareSemanticReviewPilot('constructor'), /Usage:/u);
});
