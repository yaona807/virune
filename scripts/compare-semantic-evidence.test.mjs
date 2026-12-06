import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const cli = 'scripts/compare-semantic-evidence.mjs';
const corpus = JSON.parse(readFileSync(new URL('./fixtures/semantic-evidence/starter-v1.json', import.meta.url), 'utf8'));

function withFiles(callback) {
	const directory = mkdtempSync(join(tmpdir(), 'virune-semantic-compare-'));
	const put = (name, contents) => {
		const path = join(directory, name);
		writeFileSync(path, contents);
		return path;
	};
	try {
		return callback({ directory, put });
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function invoke(...args) {
	return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 15_000 });
}

function compare(base, head) {
	const process = invoke('--base', base, '--head', head);
	assert.equal(process.status, 0, process.stderr);
	assert.equal(process.stderr, '');
	return { json: JSON.parse(process.stdout), bytes: process.stdout };
}

test('versioned report is deterministic and does not capture the input filesystem locations', () => {
	const generate = () => withFiles(({ put }) => compare(
		put('baseline file.virune', corpus.sources.local),
		put('different filename.virune', corpus.sources['external-call']),
	));
	const { json, bytes } = generate();
	assert.equal(bytes, generate().bytes);
	assert.equal(json.schemaVersion, 1);
	assert.equal(json.experimental, true);
	assert.match(json.reporterSha256, /^[a-f0-9]{64}$/u);
	assert.match(json.scope, /No equivalence or runtime behavior claim/u);
	assert.equal(json.comparison.sourceChanged, true);
	assert.deepEqual(json.comparison.checkedSignature, {
		changed: false,
		base: 'fn() -> String uses Network',
		head: 'fn() -> String uses Network',
	});
	assert.deepEqual(json.comparison.checkedCallRequirements, {
		observedInBase: [],
		observedInHead: ['Network'],
		observedAdded: ['Network'],
		observedRemoved: [],
	});
	assert.ok(!bytes.includes('baseline file.virune'));
	assert.ok(!bytes.includes('different filename.virune'));
	assert.deepEqual(json.comparison.coverage.find(item => item.dimension === 'interop'), {
		dimension: 'interop', base: 'modeled', head: 'opaque',
	});
	assert.equal(json.head.roots[0].interop[0].tier, 'unknown');
});

test('a modeled removal is reported, but incomplete coverage never supports a negative observation', () => {
	withFiles(({ put }) => {
		const modeled = put('modeled.virune', corpus.sources.local);
		const known = put('known.virune', corpus.sources['external-call']);
		const unknown = put('unknown.virune', corpus.sources['unknown-callee']);
		assert.deepEqual(compare(known, modeled).json.comparison.checkedCallRequirements.observedRemoved, ['Network']);
		const added = compare(unknown, known).json.comparison.checkedCallRequirements;
		assert.deepEqual(added.observedInHead, ['Network']);
		assert.equal(added.observedAdded, null);
		const removed = compare(known, unknown).json.comparison.checkedCallRequirements;
		assert.deepEqual(removed.observedInBase, ['Network']);
		assert.equal(removed.observedRemoved, null);
	});
});

test('moving a discarded Network call behind an unmodeled helper does not prove its removal', () => {
	const wrapped = `extern js "./client.js" {
    fn request() -> Result<String, JsError> uses Network = "request"
}
fn readThroughHelper() -> String uses Network {
    discard request()
    return "local"
}
pub fn read() -> String uses Network => readThroughHelper()
`;
	withFiles(({ put }) => {
		const base = put('direct.virune', corpus.sources['external-call']);
		const head = put('wrapped.virune', wrapped);
		const report = compare(base, head).json;
		assert.equal(report.comparison.sourceChanged, true);
		assert.equal(report.comparison.checkedSignature.changed, false);
		assert.deepEqual(report.comparison.checkedCallRequirements, {
			observedInBase: ['Network'], observedInHead: [],
			observedAdded: [], observedRemoved: null,
		});
		assert.equal(report.base.roots[0].discard, 'yes');
		assert.equal(report.head.roots[0].discard, 'unknown');
		assert.equal(report.head.roots[0].dimensions.directEffects.coverage, 'partial');
		assert.equal(report.head.roots[0].dimensions.interop.coverage, 'unknown');
		assert.match(report.scope, /No equivalence or runtime behavior claim/u);
	});
});

test('retains the source-change marker even with no observed changes to the tracked facts', () => {
	withFiles(({ put }) => {
		const original = put('original.virune', corpus.sources.local);
		const renamed = put('renamed.virune', corpus.sources['local-rename']);
		const changed = compare(original, renamed).json.comparison;
		assert.equal(changed.sourceChanged, true);
		assert.equal(changed.checkedSignature.changed, false);
		assert.deepEqual(changed.checkedCallRequirements.observedAdded, []);
		assert.equal(compare(original, original).json.comparison.sourceChanged, false);
	});
});

test('compiler errors and unsupported input do not produce JSON evidence', () => {
	withFiles(({ directory, put }) => {
		const base = put('base.virune', corpus.sources.local);
		const cases = [
			[put('invalid.virune', corpus.sources['missing-permission']), /Head: Cannot compare invalid Virune: .*L2076/u],
			[put('outside-scope.virune', 'pub fn differentlyNamed() -> String => "ok"\n'), /Head: The demo is scoped to/u],
			[put('over-limit.virune', Buffer.alloc(64 * 1024 + 1)), /Head: Source exceeds/u],
			[put('non-utf8.virune', Buffer.from([0xff, 0xfe])), /Head:.*UTF-8/u],
			[directory, /Head: Expected a regular source file/u],
		];
		for (const [head, error] of cases) {
			const run = invoke('--base', base, '--head', head);
			assert.equal(run.status, 1);
			assert.equal(run.stdout, '');
			assert.match(run.stderr, error);
		}
	});
});

test('external code in a source file is not loaded or executed', () => {
	withFiles(({ directory, put }) => {
		const base = put('original.virune', corpus.sources.local);
		const head = put('changed.virune', corpus.sources['external-call']);
		const marker = join(directory, 'should-not-exist');
		put('client.js', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\nthrow new Error('Must not run');\n`);
		assert.equal(compare(base, head).json.head.roots[0].dimensions.interop.coverage, 'opaque');
		assert.equal(existsSync(marker), false);
	});
});

test('missing and duplicate argument flags fail with usage on stderr and no JSON', () => {
	for (const args of [[], ['--base', 'missing.virune'], ['--base', 'a', '--base', 'b'], ['--head', '--invalid']]) {
		const run = invoke(...args);
		assert.equal(run.status, 1);
		assert.equal(run.stdout, '');
		assert.match(run.stderr, /^Usage:/u);
	}
});
