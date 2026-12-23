import assert from 'node:assert/strict';
import test from 'node:test';
import { classifySelfhostAttemptCutoff } from './classify-selfhost-attempt-cutoff.mjs';

const nextRunSequenceAt = '2026-12-06T18:47:00.000Z';
const classify = (earliestCompletedAt, latestCompletedAt) =>
	classifySelfhostAttemptCutoff({ earliestCompletedAt, latestCompletedAt, nextRunSequenceAt });

test('requires the entire inclusive completion interval to precede the next formal run', () => {
	assert.equal(classify('2026-12-06T18:46:59.000Z', '2026-12-06T18:46:59.999Z'), 'before-cutoff');
	assert.equal(classify(nextRunSequenceAt, nextRunSequenceAt), 'at-or-after-cutoff');
	assert.equal(classify(nextRunSequenceAt, '2026-12-06T18:47:00.999Z'), 'at-or-after-cutoff');
});

test('does not credit an interval straddling or ending exactly on the cutoff', () => {
	assert.equal(classify('2026-12-06T18:46:59.999Z', nextRunSequenceAt), 'ambiguous');
	assert.equal(classify('2026-12-06T18:46:59.000Z', '2026-12-06T18:47:00.999Z'), 'ambiguous');
});

test('refuses missing, reversed or noncanonical completion bounds', () => {
	assert.throws(() => classify(undefined, nextRunSequenceAt), /earliestCompletedAt/u);
	assert.throws(() => classify(nextRunSequenceAt, '2026-12-06T18:46:59.999Z'), /reversed/u);
	assert.throws(() => classify(nextRunSequenceAt, '2026-12-06T18:47:00Z'), /latestCompletedAt/u);
	assert.throws(() => classify('2026-02-29T18:46:59.999Z', nextRunSequenceAt), /earliestCompletedAt/u);
	assert.throws(() => classifySelfhostAttemptCutoff({
		earliestCompletedAt: nextRunSequenceAt, latestCompletedAt: nextRunSequenceAt,
	}), /nextRunSequenceAt/u);
});
