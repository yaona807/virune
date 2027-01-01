import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	createExperimentalBoundEvidence as create,
	experimentalReviewModelSha256,
	reproduceExperimentalBoundEvidence as reproduce,
} from './bind-semantic-evidence.mjs';

const { sources } = JSON.parse(readFileSync(new URL('./fixtures/semantic-evidence/starter-v1.json', import.meta.url)));
const before = Buffer.from(sources.local);
const after = Buffer.from(sources['external-call']);
const revision = (id, bytes) => ({
	commit: id.repeat(40),
	sourceSha256: createHash('sha256').update(bytes).digest('hex'),
});

// Fixture controller only. Production provisioning must be independent of the PR.
const common = {
	repositoryId: 42,
	baseRef: 'refs/heads/main',
	sourcePath: 'src/example.virune',
	modelSha256: experimentalReviewModelSha256(),
	base: revision('1', before),
};
const review = { ...common, role: 'review', pullRequest: 27, head: revision('2', after) };
const group = { ...common, role: 'merge-group', candidate: revision('2', after) };

test('fresh review reproduces under reordered selection, with no inherited Node options or source paths', async () => {
	const buffer = Buffer.from(after);
	const pending = create(review, before, buffer);
	buffer.fill(0);
	const receipt = await pending;
	const { subject, report, status } = JSON.parse(receipt);
	assert.deepEqual(subject, review);
	assert.equal(status, 'partial');
	assert.deepEqual(report.comparison.checkedCallRequirements.observedAdded, ['Network']);
	assert.equal(report.head.roots[0].dimensions.interop.coverage, 'opaque');
	assert.ok(!receipt.includes(process.cwd()));
	const reordered = Object.fromEntries(Object.entries(review).reverse());
	const old = process.env.NODE_OPTIONS;
	try {
		process.env.NODE_OPTIONS = '--invalid-fixture-option';
		assert.deepEqual(await reproduce(reordered, before, after, receipt), receipt);
	} finally {
		if (old === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = old;
	}
});

test('identical reports do not transfer between PRs, moved revisions and a group candidate', async () => {
	const receipt = await create(review, before, after);
	const integration = JSON.parse(await create(group, before, after));
	assert.deepEqual(integration.report, JSON.parse(receipt).report);
	assert.deepEqual(integration.subject, group);
	assert.ok(!Object.hasOwn(integration.subject, 'pullRequest'));
	for (const selection of [
		{ ...review, pullRequest: 28 },
		{ ...review, base: revision('3', before) },
		{ ...review, head: revision('4', after) },
		group,
	]) {
		await assert.rejects(reproduce(selection, before, after, receipt), /Stale or inconsistent/);
	}
});

test('recompute the full report even when subject, input digests and analyzer still match', async () => {
	const altered = JSON.parse(await create(review, before, after));
	altered.report.comparison.checkedCallRequirements.observedAdded = [];
	await assert.rejects(reproduce(review, before, after, Buffer.from(JSON.stringify(altered))), /Stale or inconsistent/);
});

test('invalid controller selections fail before analysis, including ambiguous group attribution', async () => {
	for (const selection of [
		{ ...group, pullRequest: 27 },
		{ ...review, candidate: group.candidate },
		{ ...review, repositoryId: 0 },
		{ ...review, base: { ...common.base, commit: 'main' } },
		{ ...review, head: revision('2', before) },
		...['../x.virune', '/x.virune', 'a//x.virune', 'x\\y.virune', 'a/./b.virune', 'a.js']
			.map(sourcePath => ({ ...review, sourcePath })),
	]) {
		await assert.rejects(create(selection, before, after), /Invalid experimental/);
	}
	await assert.rejects(create({ ...review, modelSha256: 'a'.repeat(64) }, before, after), /Incompatible/);
	await assert.rejects(create(review, before, Buffer.alloc(65537)), /Invalid experimental/);
});

test('failed, malformed and out-of-scope inputs yield no artifact or source-controlled error text', async () => {
	for (const bytes of [
		Buffer.from([0xfe, 0xff]),
		Buffer.from('##[error]::notice::\npub fn read() -> Int => false'),
		Buffer.from('pub fn read() -> Int => 1\npub fn extra() -> Int => 2'),
	]) {
		await assert.rejects(create({ ...review, head: revision('2', bytes) }, before, bytes), {
			message: 'Incomplete experimental evidence. No comparison available.',
		});
	}
});
