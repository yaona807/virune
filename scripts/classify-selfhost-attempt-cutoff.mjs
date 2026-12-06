const canonicalUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

function requireTimestamp(value, label) {
	if (typeof value !== 'string' || !canonicalUtc.test(value)) {
		throw new TypeError(label + ' must be a canonical UTC timestamp');
	}
	const date = new Date(value);
	if (Number.isNaN(date.getTime()) || date.toISOString() !== value) {
		throw new TypeError(label + ' must be a canonical UTC timestamp');
	}
	return value;
}

/**
 * Compare an inclusive interval for completion to the next formal run's cutoff.
 * The caller must independently prove both bounds for this exact attempt.
 * This function does not assign a completion timestamp or grant promotion credit.
 */
export function classifySelfhostAttemptCutoff({ earliestCompletedAt, latestCompletedAt, nextRunSequenceAt } = {}) {
	const earliest = requireTimestamp(earliestCompletedAt, 'earliestCompletedAt');
	const latest = requireTimestamp(latestCompletedAt, 'latestCompletedAt');
	const cutoff = requireTimestamp(nextRunSequenceAt, 'nextRunSequenceAt');
	if (earliest > latest) throw new RangeError('Attempt completion bounds are reversed');
	if (latest < cutoff) return 'before-cutoff';
	if (earliest >= cutoff) return 'at-or-after-cutoff';
	return 'ambiguous';
}
