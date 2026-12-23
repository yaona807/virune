import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { RetainedPromotionLedgerError, validateRetainedSelfhostPromotionLedger } from './validate-retained-selfhost-promotion-ledger.mjs';

const ledger = {
	version: 2, stage: 'required-selfhost', generation: 1, parentLedgerSha256: null,
	migration: { sourceHistoryVersion: 1, strategy: 'fresh-v2-no-backfill', promotionCreditRuns: 0, promotionCreditDays: 0,
		reason: 'v1-missing-promotion-subject-closure-and-current-required-evidence' },
	runs: [],
};
const bytes = Buffer.from(JSON.stringify(ledger));
const sha256 = data => createHash('sha256').update(data).digest('hex');
const verifyExact = (data, expectedGeneration = 1) => validateRetainedSelfhostPromotionLedger({ bytes: data, expectedSha256: sha256(data), expectedGeneration });

test('retains byte-identical canonical state only with the expected independently supplied digest', async () => {
	assert.deepEqual(await verifyExact(bytes), { ledger, serialized: bytes.toString(), sha256: sha256(bytes) });
	await assert.rejects(validateRetainedSelfhostPromotionLedger({ bytes, expectedSha256: '0'.repeat(64), expectedGeneration: 1 }), /digest differs/u);
	await assert.rejects(validateRetainedSelfhostPromotionLedger({ bytes }), /verified parent ledger SHA-256/u);
});

test('authentic digest still does not excuse malformed, noncanonical, or widened data', async () => {
	const duplicate = bytes.toString().replace('"version":2', '"version":2,"version":2');
	for (const wrong of [Buffer.from(duplicate), Buffer.from(JSON.stringify(ledger, null, 2)), Buffer.concat([bytes, Buffer.from('\n')])]) {
		await assert.rejects(verifyExact(wrong), /bytes are not canonical/u);
	}
	await assert.rejects(verifyExact(Buffer.from([0xff])), /UTF-8 JSON/u);
	await assert.rejects(verifyExact(Buffer.from(JSON.stringify({ ...ledger, publish: true }))), /violates the canonical history schema/u);
	await assert.rejects(verifyExact(Buffer.from(JSON.stringify({ ...ledger, generation: 2 }))), /violates the canonical history schema/u);
});

test('rejects unbounded or wrong bytes and snapshots a mutable input before awaiting', async () => {
	for (const input of [undefined, '', Buffer.alloc(0), Buffer.alloc(16 * 1024 * 1024 + 1)]) {
		await assert.rejects(validateRetainedSelfhostPromotionLedger({ bytes: input, expectedSha256: sha256(bytes) }), RetainedPromotionLedgerError);
	}
	const mutable = Uint8Array.from(bytes);
	const check = verifyExact(mutable);
	mutable.fill(0);
	assert.deepEqual((await check).ledger, ledger);
});

test('parent report must name the exact canonical generation as well as its digest', async () => {
	const later = { ...ledger, generation: 2, parentLedgerSha256: sha256(bytes) };
	const encoded = Buffer.from(JSON.stringify(later));
	assert.deepEqual((await verifyExact(encoded, 2)).ledger, later);
	await assert.rejects(verifyExact(encoded), /generation differs/u);
	await assert.rejects(verifyExact(bytes, 0), /verified parent ledger generation/u);
});
