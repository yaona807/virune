import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { prepareSemanticReviewPilot } from './prepare-semantic-review-pilot.mjs';

test('each cohort sees every case once and the same baseline inputs with evidence counterbalanced', () => {
	const cohort1 = prepareSemanticReviewPilot('1');
	const cohort2 = prepareSemanticReviewPilot('2');
	assert.deepEqual(cohort1, prepareSemanticReviewPilot('1'));
	assert.deepEqual(cohort2.tasks.map(task => task.id), cohort1.tasks.map(task => task.id).reverse());
	assert.equal(cohort1.tasks.filter(task => task.evidence !== undefined).length, 2);
	for (const task of cohort1.tasks) {
		const { evidence: first, ...left } = task;
		const { evidence: second, ...right } = cohort2.tasks.find(other => other.id === task.id);
		assert.notEqual(first === undefined, second === undefined);
		assert.deepEqual(left, right);
	}
});

test('the evaluator key is separate and includes a defect ordinary analysis does not diagnose', () => {
	const key = JSON.parse(readFileSync(new URL('./fixtures/semantic-evidence/review-pilot-key-v1.json', import.meta.url)));
	const packet = prepareSemanticReviewPilot('1');
	assert.equal(key.version, 1);
	assert.deepEqual(Object.keys(key.cases), packet.tasks.map(task => task.id));
	assert.equal(Object.hasOwn(packet, 'answers'), false);
	for (const entry of Object.values(key.cases)) assert.ok(!JSON.stringify(packet).includes(entry.reason));
	const logicDefect = packet.tasks.find(task => task.id === 'p03');
	assert.equal(key.cases.p03.category, 'outside-model');
	assert.deepEqual(logicDefect.compilerDiagnostics, { before: [], after: [] });
	assert.equal(logicDefect.evidence.before.roots[0].publicAbi[0].signature, logicDefect.evidence.after.roots[0].publicAbi[0].signature);
	assert.notEqual(logicDefect.evidence.before.roots[0].implementationSha256, logicDefect.evidence.after.roots[0].implementationSha256);
	assert.throws(() => prepareSemanticReviewPilot('unknown'), /Usage:/u);
});
