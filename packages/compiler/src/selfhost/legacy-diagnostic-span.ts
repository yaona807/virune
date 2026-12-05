import type { KernelSpanV1 } from './contract.js';

/**
 * Legacy retains Chevrotain's inclusive end offset but an exclusive column.
 * Translate the Self-host exclusive offset only at the differential boundary.
 */
export function normalizeLegacyDiagnosticSpan(span: KernelSpanV1): KernelSpanV1 {
	return {
		start: span.start,
		end: {
			...span.end,
			offset: span.end.offset > span.start.offset ? span.end.offset - 1 : span.end.offset,
		},
	};
}
