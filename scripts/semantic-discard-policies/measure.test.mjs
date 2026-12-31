import assert from 'node:assert/strict';
import test from 'node:test';
import { measureRepairs, trialAnswers } from './measure.mjs';
import { observeCandidate } from './observe.mjs';
import { inputs, programs, stem, verifyProgramDocument } from './subjects.mjs';

test('preserve the compiler edit and independently labeled policy differences without running fixtures', async () => {
	const result = await measureRepairs();
	assert.equal(result.local, false);
	assert.equal(result.suggestion.code, 'L2097');
	assert.equal(result.suggestion.base, 'rejected');
	assert.equal(result.suggestion.text, 'discard ');
	assert.equal(result.rows.length, 38);
	assert.equal(result.groups.original.size, 22);
	assert.equal(result.groups.sensitivity.size, 16);
	for (const row of result.rows) {
		assert.deepEqual(row.errors, [], row.id);
		assert.equal(row.header, true, row.id);
		assert.equal(row.unknown, 0, row.id);
		assert.equal(Object.hasOwn(row, 'trials'), false);
		assert.equal(row.sha256, row.expected.sha256);
	}
	const find = id => result.rows.find(row => row.id === id);
	assert.equal(find('insert').sha256, result.suggestion.afterSha256);
	assert.equal(find('insert').expected.best, true);
	assert.equal(find('insert').expected.critical, false);
	assert.equal(find('insert').inFinish, 1);
	assert.equal(find('bind').required, 0);
	assert.equal(find('bind').expected.critical, false);
	assert.equal(find('helper-ignore').inFinish, 0);
	assert.equal(find('helper-ignore').required, 1);
	assert.equal(find('wrapped').all, 1);
	assert.equal(find('wrapped').required, 0);
	assert.equal(find('uncalled-helper').required, 1);
	assert.equal(find('uncalled-helper').expected.critical, true);
	for (const policy of ['critical', 'best']) {
		const { methods } = result.groups.original[policy];
		assert.equal(methods.noRequired.accepted.length, 15);
		assert.equal(methods.noRequired.falseAccepts.length, 11);
		assert.equal(methods.noRequired.missedValid.length, policy === 'critical' ? 2 : 3);
		assert.equal(Object.hasOwn(methods, 'weak'), false);
	}
});

test('reject unreviewed fixture drift and accidental opt-in', async () => {
	assert.equal(Object.isFrozen(programs), true);
	assert.ok(programs.every(p => Object.isFrozen(p)));
	const updated = structuredClone({ schemaVersion: 1, stem, programs });
	verifyProgramDocument(updated);
	updated.programs.at(-1).text += '\n';
	assert.throws(() => verifyProgramDocument(updated), /fixture changes/u);
	await assert.rejects(measureRepairs('true'));
});

test('a rejected input is outside the checked comparison', async () => {
	const observed = await observeCandidate({ group: 'control', id: 'invalid', text: stem });
	assert.deepEqual(observed.errors, ['L2097']);
	assert.equal(observed.unavailable, 'check');
	assert.equal(Object.hasOwn(observed, 'required'), false);
});

test('probe scoring distinguishes a duplicated operation, changed results and an exception', () => {
	assert.equal(new Set(inputs).size, 67);
	assert.deepEqual(inputs.slice(0, 4), [0, 1, 27, null]);
	assert.deepEqual(inputs.slice(0, -1).filter(n => n !== null).sort((a, b) => a - b),
		Array.from({ length: 65 }, (_, i) => i - 32));
	assert.equal(inputs.at(-1), 33);
	const trace = inputs.map(input => ({ input, result: input === null ? 0 : 1, threw: false, calls: 1 }));
	const critical = () => trialAnswers('critical', trace);
	assert.ok(Object.values(critical()).every(Boolean));
	assert.equal(trialAnswers('best', trace).four, false);
	trace.at(-1).result = 0;
	assert.equal(critical().range, true);
	assert.equal(critical().withWitness, false);
	trace.find(t => t.input === 7).calls = 2;
	assert.equal(critical().rangeReturns, true);
	assert.equal(critical().range, false);
	assert.equal(critical().four, true);
	trace[3].threw = true;
	assert.equal(critical().returns, false);
	assert.equal(critical().weak, true);
	assert.throws(() => trialAnswers('critical', trace.slice(0, 4)));
	assert.throws(() => trialAnswers('unknown', trace));
});
