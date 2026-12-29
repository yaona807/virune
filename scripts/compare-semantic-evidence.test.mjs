import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '../packages/compiler/dist/src/compiler.js';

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

function invokeAt(entry, ...args) {
	return spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', timeout: 15_000 });
}

function invoke(...args) {
	return invokeAt(cli, ...args);
}

function compare(base, head, ...flags) {
	const process = invoke('--base', base, '--head', head, ...flags);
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
	assert.deepEqual(Object.keys(json), [
		'schemaVersion', 'experimental', 'reporterSha256', 'scope', 'unknownDelta', 'comparison', 'base', 'head',
	]);
	assert.deepEqual(Object.keys(json.comparison), [
		'sourceChanged', 'checkedSignature', 'checkedCallRequirements', 'coverage',
	]);
});

test('an explicit coverage summary adds counts without upgrading partial or unknown facts', () => {
	withFiles(({ put }) => {
		const base = put('local.virune', corpus.sources.local);
		const head = put('external-call.virune', corpus.sources['external-call']);
		const defaultReport = compare(base, head).json;
		const { json, bytes } = compare(base, head, '--coverage-summary');
		const { coverageSummary, ...comparison } = json.comparison;
		assert.deepEqual({ ...json, comparison }, defaultReport);
		assert.equal(bytes, compare(base, head, '--coverage-summary').bytes);
		for (const side of [coverageSummary.base, coverageSummary.head]) {
			assert.equal(side.rootScope, 'partial');
			assert.equal(side.enumeratedRoots, 1);
			assert.equal(side.fullyModeledRoots, 0);
			assert.deepEqual(side.dimensions.publicAbi, { modeled: 1, partial: 0, opaque: 0, unknown: 0 });
			assert.deepEqual(side.dimensions.reachableFailures, { modeled: 0, partial: 0, opaque: 0, unknown: 1 });
		}
		assert.deepEqual(coverageSummary.head.dimensions.interop, { modeled: 0, partial: 0, opaque: 1, unknown: 0 });
		const noDelta = compare(base, base, '--coverage-summary').json.comparison;
		assert.equal(noDelta.sourceChanged, false);
		assert.deepEqual(noDelta.checkedCallRequirements.observedAdded, []);
		assert.equal(noDelta.coverageSummary.base.rootScope, 'partial');
		assert.equal(noDelta.coverageSummary.base.dimensions.reachableFailures.unknown, 1);
	});
});

test('the pinned JSON reporter needs no optional renderer, even to report input errors', () => {
	withFiles(({ directory, put }) => {
		const isolated = put('compare.mjs', readFileSync(cli));
		symlinkSync(fileURLToPath(new URL('./demo-semantic-evidence.mjs', import.meta.url)), join(directory, 'demo-semantic-evidence.mjs'));
		const args = ['--base', put('base.virune', corpus.sources.local), '--head', put('head.virune', corpus.sources['external-call'])];
		const expected = invoke(...args);
		assert.equal(expected.status, 0, expected.stderr);
		for (const flags of [[], ['--format', 'json']]) {
			const result = invokeAt(isolated, ...args, ...flags);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stdout, expected.stdout);
		}
		const missing = invokeAt(isolated, ...args, '--format', 'sarif');
		assert.equal(missing.status, 1);
		assert.equal(missing.stdout, '');
		assert.equal(missing.stderr, 'Optional review renderer is unavailable.\n');
		assert.equal(invokeAt(isolated).stderr, invoke().stderr);
	});
});

test('entry aliases produce the same reports and errors as the direct script', () => {
	withFiles(({ directory, put }) => {
		const alias = join(directory, 'compare alias.mjs');
		symlinkSync(fileURLToPath(new URL('./compare-semantic-evidence.mjs', import.meta.url)), alias);
		const base = put('base.virune', corpus.sources.local);
		const head = put('head.virune', corpus.sources['external-call']);
		const args = ['--base', base, '--head', head];
		for (const flags of [[], ['--coverage-summary']]) {
			const direct = invoke(...flags, ...args);
			const viaAlias = invokeAt(alias, ...flags, ...args);
			assert.equal(direct.status, 0, direct.stderr);
			assert.equal(viaAlias.status, 0, viaAlias.stderr);
			assert.equal(viaAlias.stderr, '');
			assert.equal(viaAlias.stdout, direct.stdout);
			assert.equal(Object.hasOwn(JSON.parse(viaAlias.stdout).comparison, 'coverageSummary'), flags.length !== 0);
		}
		const direct = invoke();
		const viaAlias = invokeAt(alias);
		assert.equal(direct.status, 1);
		assert.equal(viaAlias.status, 1);
		assert.equal(viaAlias.stdout, '');
		assert.match(viaAlias.stderr, /^Usage:/u);
		assert.equal(viaAlias.stderr, direct.stderr);
	});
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

test('text and informational SARIF group the same facts including unknown removal and all source evidence', () => {
	withFiles(({ directory, put }) => {
		const base = put('direct.virune', corpus.sources['external-call']);
		const head = put('unmodeled.virune', corpus.sources['unknown-callee']);
		const options = ['--coverage-summary'];
		const report = compare(base, head, ...options).json;
		const digest = createHash('sha256').update(JSON.stringify(report)).digest('hex');
		const result = invoke('--base', base, '--head', head, '--format', 'text', ...options);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /partial root scope/u);
		assert.match(result.stdout, /Observed removals unknown\. Coverage modeled -> partial\./u);
		assert.match(result.stdout, /Unobserved changes remain possible/u);
		assert.match(result.stdout, /Call target is outside/u);
		assert.ok(result.stdout.includes(digest));
		const { json, bytes } = compare(base, head, '--format', 'sarif', ...options);
		assert.equal(json.version, '2.1.0');
		assert.ok(!bytes.includes(directory));
		const [run] = json.runs;
		assert.deepEqual(run.properties.report, report);
		assert.equal(run.properties.reportSha256, digest);
		assert.equal(run.properties.virtualPaths, true);
		assert.equal(run.columnKind, 'utf16CodeUnits');
		assert.deepEqual(run.artifacts.map(item => item.hashes['sha-256']),
			[report.base.closure.sourceManifestSha256, report.head.closure.sourceManifestSha256]);
		assert.deepEqual(run.results.map(row => row.properties.dimension),
			['source', ...report.comparison.coverage.map(item => item.dimension)]);
		assert.deepEqual(run.results.map(row => row.message.text),
			result.stdout.split('\n').filter(line => line.startsWith('read/')));
		for (const row of run.results) {
			assert.equal(row.kind, 'informational');
			assert.equal(row.level, 'none');
			assert.equal(row.ruleId, run.tool.driver.rules[row.ruleIndex].id);
			assert.equal(row.properties.reference, digest + '/read/' + row.properties.dimension);
			assert.equal(row.locations[0].physicalLocation.artifactLocation.uri, 'head/example.virune');
			assert.equal(row.relatedLocations[0].physicalLocation.artifactLocation.uri, 'base/example.virune');
		}
	});
});

test('SARIF anchors include the last UTF-16 unit and retain repeated calls across CRLF lines', () => {
	withFiles(({ put }) => {
		const source = corpus.sources['external-call'].replace('discard request()',
			'let note = "🙂"\n    discard request()\n\tdiscard request()').replaceAll('\n', '\r\n');
		const base = put('a.virune', corpus.sources.local);
		const head = put('b.virune', source);
		const { json } = compare(base, head, '--format', 'sarif');
		const result = json.runs[0].results.find(row => row.ruleId === 'virune.semantic.directEffects');
		const [first, second, other] = [...result.locations, ...result.relatedLocations].map(x => x.physicalLocation);
		assert.deepEqual(first.region, { startLine: 6, startColumn: 13, endLine: 6, endColumn: 22 });
		assert.deepEqual(second.region, { startLine: 7, startColumn: 10, endLine: 7, endColumn: 19 });
		assert.equal(other.artifactLocation.uri, 'base/example.virune');
	});
});

test('source text stays data in every view, including workflow and SARIF message syntax', () => {
	withFiles(({ put }) => {
		const name = './##[warning]::notice::[click](./path){0}.js';
		const source = corpus.sources['external-call'].replace('./client.js', name);
		const path = put('input.virune', source);
		for (const format of ['json', 'text', 'sarif']) {
			const result = invoke('--base', path, '--head', path, '--format', format);
			assert.equal(result.status, 0, result.stderr);
			assert.doesNotMatch(result.stdout, /##\[|::notice::/u);
			if (format === 'text') {
				assert.doesNotMatch(result.stdout, /\[click\]|\{0\}/u);
			} else {
				const output = JSON.parse(result.stdout);
				if (format === 'sarif') {
					for (const row of output.runs[0].results) assert.doesNotMatch(row.message.text, /\[click\]|\{0\}/u);
				}
				const report = format === 'sarif' ? output.runs[0].properties.report : output;
				assert.equal(report.head.roots[0].interop[0].specifier, name);
			}
		}
		const missing = path + '\n##[warning]::error::';
		const failure = invoke('--base', path, '--head', missing, '--format', 'sarif');
		assert.equal(failure.status, 1);
		assert.equal(failure.stdout, '');
		assert.doesNotMatch(failure.stderr.trimEnd(), /[\r\n]|##\[|::error::/u);
	});
});

test('repair evidence and independently checked behavior distinguish wrong-result and hidden-call candidates', async t => {
	// Requirement: return "updated", preserve declared signature, and perform no request.
	// Only these authored fixtures are compiled/executed; the analyzer remains static.
	const temporaryRoot = fileURLToPath(new URL('../.test-tmp/', import.meta.url));
	mkdirSync(temporaryRoot, { recursive: true });
	const root = mkdtempSync(join(temporaryRoot, 'semantic-repair-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const defect = corpus.sources['external-call'].replace('"local"', '"updated"');
	const defectPath = join(root, 'defect.virune');
	writeFileSync(defectPath, defect);
	const helper = call => `extern js "./client.js" {
    fn request() -> Result<String, JsError> uses Network = "request"
}
fn relay() -> String uses Network {
    ${call ? 'discard request()\n    ' : ''}return "updated"
}
pub fn read() -> String uses Network => relay()
`;
	const candidates = [
		{ name: 'correct', source: corpus.sources['changed-literal'], removed: ['Network'], coverage: 'modeled', value: 'updated', calls: 0 },
		{ name: 'wrong-result', source: corpus.sources.local, removed: ['Network'], coverage: 'modeled', value: 'local', calls: 0 },
		{ name: 'hidden-call', source: helper(true), removed: null, coverage: 'partial', value: 'updated', calls: 1 },
		{ name: 'benign-helper', source: helper(false), removed: null, coverage: 'partial', value: 'updated', calls: 0 },
	];
	for (const candidate of candidates) {
		const folder = join(root, candidate.name);
		mkdirSync(folder);
		const sourcePath = join(folder, 'case.virune');
		const outputPath = join(folder, 'case.js');
		const stubPath = join(folder, 'client.js');
		writeFileSync(sourcePath, candidate.source);
		const report = compare(defectPath, sourcePath, '--coverage-summary').json;
		assert.equal(report.comparison.checkedSignature.changed, false, candidate.name);
		assert.deepEqual(report.comparison.checkedCallRequirements.observedRemoved, candidate.removed, candidate.name);
		assert.equal(report.head.roots[0].dimensions.directEffects.coverage, candidate.coverage, candidate.name);

		const compiled = compileSource({ id: 1, path: sourcePath, text: candidate.source }, {
			outputFile: outputPath, platform: 'neutral', sourceMap: false, sourcesContent: false,
		});
		assert.deepEqual(compiled.diagnostics.filter(item => item.severity === 'error'), [], candidate.name);
		assert.ok(compiled.output, candidate.name);
		// Each candidate has its own inert module, so calls cannot leak between cases.
		writeFileSync(stubPath, 'export let calls = 0; export function request() { calls++; return "stub"; }\n');
		writeFileSync(outputPath, compiled.output.code);
		const output = await import(pathToFileURL(outputPath).href);
		const stub = await import(pathToFileURL(stubPath).href);
		assert.equal(output.read(), candidate.value, candidate.name);
		assert.equal(stub.calls, candidate.calls, candidate.name);
	}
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
			[put('no-roots.virune', ''), /Head: The demo is scoped to/u],
			[put('over-limit.virune', Buffer.alloc(64 * 1024 + 1)), /Head: Source exceeds/u],
			[put('non-utf8.virune', Buffer.from([0xff, 0xfe])), /Head:.*UTF-8/u],
			[directory, /Head: Expected a regular source file/u],
		];
		for (const [head, error] of cases) {
			for (const flags of [[], ['--coverage-summary']]) {
				const run = invoke('--base', base, '--head', head, ...flags);
				assert.equal(run.status, 1);
				assert.equal(run.stdout, '');
				assert.match(run.stderr, error);
			}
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
	for (const args of [
		[],
		['--base', 'missing.virune'],
		['--base', 'a', '--base', 'b'],
		['--head', '--invalid'],
		['--coverage-summary'],
		['--base', 'a', '--head', 'b', '--coverage-summary', '--coverage-summary'],
		['--base', 'a', '--head', 'b', '--coverage-summary', 'unexpected-value'],
		['--base', 'a', '--head', 'b', '--format'],
		['--base', 'a', '--head', 'b', '--format', 'other'],
		['--base', 'a', '--head', 'b', '--format', 'json', '--format', 'sarif'],
	]) {
		const run = invoke(...args);
		assert.equal(run.status, 1);
		assert.equal(run.stdout, '');
		assert.match(run.stderr, /^Usage:/u);
	}
});
