import { createHash } from 'node:crypto';

const maxLedgerBytes = 16 * 1024 * 1024;

export class RetainedPromotionLedgerError extends Error {
	name = 'RetainedPromotionLedgerError';
}

/**
 * Validate the exact retained bytes against a digest obtained independently
 * from an already authenticated parent report. That report must also bind the
 * generation. This is not authentication of
 * the report, proof of lineage, or permission to publish a new generation.
 */
export async function validateRetainedSelfhostPromotionLedger({ bytes, expectedSha256, expectedGeneration } = {}) {
	if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > maxLedgerBytes) {
		throw new RetainedPromotionLedgerError('Retained ledger size is outside the supported bound');
	}
	if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedSha256)) {
		throw new RetainedPromotionLedgerError('Expected a verified parent ledger SHA-256');
	}
	if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) {
		throw new RetainedPromotionLedgerError('Expected a verified parent ledger generation');
	}
	// Snapshot before any asynchronous load: the bytes we parse must be the
	// same bytes whose digest we authenticated.
	const exact = Buffer.from(bytes);
	const digest = createHash('sha256').update(exact).digest('hex');
	if (digest !== expectedSha256) {
		throw new RetainedPromotionLedgerError('Retained ledger digest differs from its authenticated parent report');
	}
	let parsed;
	try {
		parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(exact));
	} catch {
		throw new RetainedPromotionLedgerError('Retained ledger is not valid UTF-8 JSON');
	}
	const { parsePromotionHistoryLedgerV2, PromotionHistoryLedgerError } = await import('../packages/compiler/dist/src/selfhost/promotion-history-ledger-v2.js');
	let validated;
	try {
		validated = parsePromotionHistoryLedgerV2(parsed);
	} catch (error) {
		if (!(error instanceof PromotionHistoryLedgerError)) throw error;
		throw new RetainedPromotionLedgerError('Retained ledger violates the canonical history schema');
	}
	if (!exact.equals(Buffer.from(validated.serialized, 'utf8')) || validated.sha256 !== digest) {
		throw new RetainedPromotionLedgerError('Retained ledger bytes are not canonical');
	}
	if (validated.ledger.generation !== expectedGeneration) {
		throw new RetainedPromotionLedgerError('Retained ledger generation differs from its authenticated parent report');
	}
	return validated;
}
