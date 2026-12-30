import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withTemporaryExample } from '../semantic-analyzer-materials/example.mjs';
import { inventoryExperimentalAnalyzer } from '../semantic-analyzer-materials/inventory.mjs';
import { runExperimentalBoundedComparison as launch } from './launch.mjs';
import { interpret } from './result.mjs';
import { invalid, sensitivity, tight, valid } from './cases.mjs';

const [sample] = valid;
const linux = { skip: process.platform !== 'linux' || !existsSync('/usr/bin/prlimit') };
const digest = image => inventoryExperimentalAnalyzer(image).inventorySha256;
const refused = (result, reason) => assert.deepEqual(result, { status: 'incomplete', reason });

test('fixture groups retain all assigned IDs, including the failed V8 control', () => {
	const all = [valid, invalid, tight, sensitivity];
	assert.deepEqual(all.map(items => items.length), [18, 10, 4, 4]);
	assert.equal(new Set(all.flat().map(item => item.id)).size, 36);
	assert.equal(valid.find(item => item.id === 'V1').head.length, 65536);
	assert.equal(invalid.find(item => item.id === 'I9').head.length, 65537);
});

test('errors, signals, stderr or empty stdout never yield evidence, even at exit zero', () => {
	const child = { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
	const result = fields => interpret({ ...child, ...fields }, { outputBytes: 128 });
	refused(result({}), 'unexpected-report');
	refused(result({ signal: 'SIGKILL' }), 'interrupted');
	refused(result({ status: null }), 'unsuccessful-run');
	refused(result({ stderr: Buffer.from('::warning::privateMarker') }), 'unsuccessful-run');
	refused(result({ error: new Error('/private/secret') }), 'launcher-error');
	refused(result({ error: { code: 'ETIMEDOUT' }, signal: 'SIGKILL' }), 'deadline');
	refused(result({ error: { code: 'ENOBUFS' } }), 'output-limit');
	refused(result({ stdout: Buffer.alloc(129) }), 'output-limit');
	refused(result({ stderr: Buffer.alloc(129) }), 'output-limit');
});

test('a complete canonical wire with missing required envelopes is not a partial report', () => {
	const bytes = Buffer.from('synthetic');
	const sourceDigest = createHash('sha256').update(bytes).digest('hex');
	const reporter = 'a'.repeat(64);
	const names = ['publicAbi', 'directEffects', 'transitiveEffects', 'interop', 'reachableFailures', 'panic', 'discard'];
	const dimensions = Object.fromEntries(names.map(name => [name, { coverage: 'unknown', reasons: [], assumptions: [], sourceEvidence: [] }]));
	const snapshot = {
		version: 1, experimental: true,
		rootScope: { status: 'partial', includedRootClasses: ['single public function'], excludedRootClasses: ['other program roots'] },
		closure: { languageVersion: '1.0', platform: 'neutral', profile: 'local-test', sourceManifestSha256: sourceDigest,
			analyzerSha256: reporter, projectManifestSha256: reporter, stdlibSha256: reporter, runtimeSha256: reporter,
			dependencyArtifactsSha256: reporter, interopManifestSha256: null, configurationSha256: null },
		coverage: { enumeratedRoots: 1, modeled: 0, partial: 0, opaque: 0, unknown: 1, allEnumeratedRootsModeled: false },
		roots: [{ root: 'read', coverage: 'unknown', dimensions, implementationSha256: sourceDigest, publicAbi: [],
			directEffects: [], transitiveEffects: [], interop: [], reachableFailures: [], panic: 'unknown', discard: 'unknown' }],
	};
	const report = { schemaVersion: 1, experimental: true, reporterSha256: reporter, scope: 'partial analysis scope',
		unknownDelta: 'missing information is not absence', comparison: { sourceChanged: false,
			checkedSignature: { changed: false, base: 'fn() -> Int', head: 'fn() -> Int' },
			checkedCallRequirements: { observedInBase: [], observedInHead: [], observedAdded: null, observedRemoved: null },
			coverage: names.map(dimension => ({ dimension, base: 'unknown', head: 'unknown' })) },
		base: snapshot, head: snapshot };
	const read = value => {
		const stdout = Buffer.from(JSON.stringify(value, null, 2) + '\n');
		const result = interpret({ status: 0, stdout, stderr: Buffer.alloc(0) }, { outputBytes: 65536 }, reporter, bytes, bytes);
		if (result.status === 'partial') assert.deepEqual(result.reportBytes, stdout);
		return result;
	};
	assert.equal(read(report).status, 'partial');
	const mutations = [
		r => { r.comparison = true; }, r => { r.comparison = {}; }, r => { delete r.scope; }, r => { delete r.unknownDelta; },
		r => { r.head.roots = [{ root: 'read' }]; }, r => { delete r.base.coverage; },
		r => { delete r.base.closure.analyzerSha256; }, r => { delete r.head.roots[0].dimensions.discard; },
		r => { r.comparison.checkedCallRequirements.observedAdded = false; },
		r => { r.comparison.coverage[0].dimension = r.comparison.coverage[1].dimension; },
	];
	for (const mutate of mutations) {
		const copy = structuredClone(report);
		mutate(copy);
		refused(read(copy), 'unexpected-report');
	}
});

test('no unbounded option or unverified target can be selected via inputs', linux, () => {
	const run = (base, head, limits) => launch('/missing', '0'.repeat(64), base, head, limits);
	refused(run('source code', sample.head), 'invalid-input');
	refused(run(sample.base, Buffer.alloc(65537)), 'invalid-input');
	refused(run(Buffer.alloc(65537), sample.head), 'invalid-input');
	for (const limits of [
		null, [], { wallMs: 0 }, { wallMs: 30001 }, { cpuSeconds: 16 }, { addressMiB: 4097 },
		{ outputBytes: 8388609 }, { oldSpaceMiB: 257 }, { oldSpaceMiB: 1.5 }, { cpuSeconds: Infinity },
		{ executable: 'another-reporter' }, { command: 'inspect' }, { env: {} },
	]) refused(run(sample.base, sample.head, limits), 'invalid-limits');
	refused(run(sample.base, sample.head), 'unverified-image');
});

test('missing entry and changed material stop before importing the image', linux, () => {
	const dir = mkdtempSync(join(tmpdir(), 'limit-control-'));
	try {
		mkdirSync(join(dir, 'scripts'));
		writeFileSync(join(dir, 'README'), 'inert fixture\n');
		const pin = digest(dir);
		refused(launch(dir, pin, sample.base, sample.head), 'missing-reporter');
		writeFileSync(join(dir, 'README'), 'inert fixture changed\n');
		refused(launch(dir, pin, sample.base, sample.head), 'unverified-image');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('real comparison stays partial, preserves the opaque boundary and rejects truncated or misbound bytes', linux, () => {
	withTemporaryExample(image => {
		const pin = digest(image);
		const { base, head } = sample;
		const previous = process.env.NODE_OPTIONS;
		let result;
		try {
			process.env.NODE_OPTIONS = '--invalid-test-value';
			result = launch(image, pin, base, head);
		} finally {
			if (previous === undefined) delete process.env.NODE_OPTIONS;
			else process.env.NODE_OPTIONS = previous;
		}
		assert.equal(result.status, 'partial', result.reason);
		assert.equal(result.inventorySha256, pin);
		const raw = result.reportBytes;
		const report = JSON.parse(raw);
		assert.deepEqual(report.comparison.checkedCallRequirements.observedAdded, ['Network']);
		assert.equal(report.head.roots[0].dimensions.interop.coverage, 'opaque');
		assert(!raw.includes(image));
		const check = (stdout, reporter = report.reporterSha256, target = head) =>
			interpret({ status: 0, stdout, stderr: Buffer.alloc(0) }, result.limits, reporter, base, target);
		for (const bytes of [
			raw.subarray(0, 1), raw.subarray(0, raw.length / 2), raw.subarray(0, -1),
			Buffer.concat([raw, raw]), Buffer.concat([raw, Buffer.from([255])]),
		]) refused(check(bytes), 'unexpected-report');
		refused(check(raw, '0'.repeat(64)), 'unexpected-report');
		refused(check(raw, report.reporterSha256, base), 'unexpected-report');
		refused(launch(image, pin, base, head, { outputBytes: 64 }), 'output-limit');
		refused(launch(image, pin, base, head, { wallMs: 1 }), 'deadline');
	});
});

test('post-score check uses a multiline Unit body without replacing V8', linux, () => {
	withTemporaryExample(image => {
		const pin = digest(image);
		const original = valid.find(item => item.id === 'V8');
		refused(launch(image, pin, original.base, original.head), 'unsuccessful-run');
		const extra = Buffer.from('pub fn read() -> Unit {\n\treturn Unit\n}\n');
		const corrected = launch(image, pin, original.base, extra);
		assert.equal(corrected.status, 'partial', corrected.reason);
	});
});
