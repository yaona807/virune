import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadConfig } from '../packages/compiler/dist/src/project/project.js';
import { buildDemoIdentity, runDemo, snapshotDemoSource } from './demo-semantic-evidence.mjs';

const demo = runDemo();
const identity = demo.before.closure;

test('both single-file profiles use the compiler language version and bind the lockfile separately', async () => {
	const defaults = await loadConfig('fixture', { readFile: async () => '{"platform":"neutral"}' });
	const lock = readFileSync(new URL('../package-lock.json', import.meta.url));
	const digest = createHash('sha256').update(lock).digest('hex');
	for (const [profile, name] of [['single-file-public-function-demo', 'read'], ['official-hello-example', 'main']]) {
		const source = 'pub fn ' + name + '() -> Int => 1\n';
		const metadata = buildDemoIdentity(profile);
		const { closure } = snapshotDemoSource(source, metadata, profile);
		assert.equal(closure.languageVersion, defaults.languageVersion);
		assert.equal(closure.dependencyArtifactsSha256, digest);
		assert.throws(() => snapshotDemoSource(source, { ...metadata, languageVersion: '1.1.0' }, profile),
			/identity does not match/);
	}
});

test('compiler reports newly used Network permission without claiming a public signature change', () => {
	const [change] = demo.comparisons;
	assert.equal(change.declaredSignature, 'fn() -> String uses Network');
	assert.equal(change.publicSignatureChanged, false);
	assert.deepEqual(change.observedAddedCallRequirements, ['Network']);
	assert.equal(change.sourceChanged, true);
	assert.equal(change.interopCoverage, 'opaque');
	assert.equal(change.transitiveEffectCoverage, 'partial');
	assert.deepEqual(change.after.roots[0].interop, [{ specifier: './client.js', tier: 'unknown', assumptions: [] }]);
	assert.equal(change.after.roots[0].discard, 'yes');
	assert.equal(change.after.roots[0].panic, 'unknown');
	assert.ok(change.after.roots[0].dimensions.directEffects.sourceEvidence.length > 0);
});

test('a call in a list literal carries its checked effect without marking a discard', () => {
	const source = `extern js "./client.js" {
    fn request() -> Result<String, JsError> uses Network = "request"
}
pub fn read() -> String uses Network {
    let responses = [request()]
    return "local"
}
`;
	const [root] = snapshotDemoSource(source, identity).roots;
	assert.deepEqual(root.directEffects, ['Network']);
	assert.equal(root.dimensions.directEffects.coverage, 'modeled');
	assert.equal(root.dimensions.interop.coverage, 'opaque');
	assert.equal(root.dimensions.transitiveEffects.coverage, 'partial');
	assert.equal(root.discard, 'no');
	const [span] = root.dimensions.directEffects.sourceEvidence;
	assert.equal(source.slice(span.startOffset, span.endOffset + 1), 'request()');
});

test('an unmodeled helper call in a list literal remains unknown', () => {
	const source = `fn helper() -> String => "ok"
pub fn read() -> String {
    let values = [helper()]
    return "local"
}
`;
	const [root] = snapshotDemoSource(source, identity).roots;
	assert.deepEqual(root.directEffects, []);
	assert.equal(root.dimensions.directEffects.coverage, 'partial');
	assert.equal(root.dimensions.interop.coverage, 'unknown');
	assert.equal(root.discard, 'unknown');
	const [span] = root.dimensions.directEffects.sourceEvidence;
	assert.equal(source.slice(span.startOffset, span.endOffset + 1), 'helper()');
});

test('match evidence observes the target, guards, and arm values', () => {
	const source = `extern js "./client.js" {
    fn request() -> Result<String, JsError> uses Network = "request"
}
pub fn read() -> Result<String, JsError> uses Network {
    return match request() {
        Ok(_) if (match request() {
            Ok(_) => true
            Err(_) => false
        }) => request()
        other => other
    }
}
`;
	const [root] = snapshotDemoSource(source, identity).roots;
	assert.deepEqual(root.directEffects, ['Network']);
	assert.equal(root.dimensions.directEffects.coverage, 'modeled');
	assert.equal(root.dimensions.interop.coverage, 'opaque');
	assert.equal(root.dimensions.transitiveEffects.coverage, 'partial');
	assert.deepEqual(
		root.dimensions.directEffects.sourceEvidence.map(span => span.startOffset),
		[...source.matchAll(/request\(\)/gu)].slice(1).map(match => match.index),
	);
});

test('a match guard outside the modeled calls keeps other observed effects partial', () => {
	const source = `extern js "./client.js" {
    fn request() -> Result<String, JsError> uses Network = "request"
}
fn allowed() -> Bool => true
pub fn read() -> String uses Network {
    return match request() {
        Ok(_) if allowed() => "remote"
        _ => "local"
    }
}
`;
	const [root] = snapshotDemoSource(source, identity).roots;
	assert.deepEqual(root.directEffects, ['Network']);
	assert.equal(root.dimensions.directEffects.coverage, 'partial');
	assert.equal(root.dimensions.interop.coverage, 'opaque');
	assert.equal(root.discard, 'unknown');
	const unresolvedCall = source.lastIndexOf('allowed()');
	const checkedCall = source.lastIndexOf('request()');
	for (const name of ['directEffects', 'transitiveEffects', 'interop']) {
		assert.deepEqual(root.dimensions[name].sourceEvidence.map(span => span.startOffset), [checkedCall, unresolvedCall]);
	}
});

test('a true local rename changes source, not the tracked API/effect facts', () => {
	const [, rename] = demo.comparisons;
	assert.equal(rename.publicSignatureChanged, false);
	assert.deepEqual(rename.observedAddedCallRequirements, []);
	assert.equal(rename.sourceChanged, true);
	assert.equal(rename.after.rootScope.status, 'partial');
	assert.equal(rename.after.coverage.allEnumeratedRootsModeled, false);
});

test('unsupported syntax and dynamic call targets do not count as effect-free', () => {
	const snapshot = snapshotDemoSource('fn helper() -> String => "ok"\npub fn read() -> String => helper()\n', identity);
	assert.equal(snapshot.roots[0].dimensions.directEffects.coverage, 'partial');
	assert.equal(snapshot.roots[0].dimensions.transitiveEffects.coverage, 'unknown');
	assert.equal(snapshot.roots[0].dimensions.interop.coverage, 'unknown');
});

test('an unresolved call in an alternate branch keeps static coverage partial', () => {
	const source = 'fn helper() -> String => "ok"\npub fn read() -> String => if false then "local" else helper()\n';
	const [root] = snapshotDemoSource(source, identity).roots;
	assert.deepEqual(root.directEffects, []);
	assert.equal(root.dimensions.directEffects.coverage, 'partial');
	assert.equal(root.dimensions.transitiveEffects.coverage, 'unknown');
	assert.equal(root.discard, 'unknown');
});

test('invalid source is rejected rather than producing evidence', () => {
	assert.throws(() => snapshotDemoSource('pub fn read() -> String => missing\n', identity), /Cannot compare invalid Virune.*L1010/u);
});

test('CLI output is reproducible and distinguishes a local rename from an opaque call', () => {
	const command = args => spawnSync(process.execPath, ['scripts/demo-semantic-evidence.mjs', ...args], { encoding: 'utf8' });
	const human = command([]);
	assert.equal(human.status, 0, human.stderr);
	assert.match(human.stdout, /observed added call requirements: Network/u);
	assert.match(human.stdout, /interop: opaque; transitive effects: partial/u);
	assert.match(human.stdout, /local variable rename[\s\S]+none observed in this scope/u);
	const first = command(['--json']);
	assert.equal(first.status, 0, first.stderr);
	assert.equal(first.stdout, command(['--json']).stdout);
	assert.deepEqual(JSON.parse(first.stdout), demo);
});

test('a historical official example compares the pinned sources without overstating effect coverage', () => {
	const fixture = JSON.parse(readFileSync(new URL('./fixtures/semantic-evidence/showcase-hello-v1.json', import.meta.url), 'utf8'));
	const profile = 'official-hello-example';
	const showcaseIdentity = buildDemoIdentity(profile);
	assert.equal(fixture.schemaVersion, 1);
	assert.equal(fixture.sourcePath, 'examples/hello.virune');
	assert.throws(() => snapshotDemoSource(fixture.before.source, identity, profile), /identity does not match/u);
	assert.throws(() => buildDemoIdentity('constructor'), /Unknown experimental single-file profile/u);

	const snapshots = [fixture.before, fixture.after].map(({ commit, blob, source, sourceSha256 }) => {
		assert.match(commit, /^[a-f0-9]{40}$/u);
		assert.match(blob, /^[a-f0-9]{40}$/u);
		assert.equal(createHash('sha256').update(source).digest('hex'), sourceSha256);
		return snapshotDemoSource(source, showcaseIdentity, profile);
	});
	const [before, after] = snapshots.map(snapshot => snapshot.roots[0]);
	assert.equal(before.root, 'main');
	assert.equal(after.root, 'main');
	assert.equal(before.publicAbi[0].signature, 'fn() -> Unit uses Console');
	assert.deepEqual(after.publicAbi, before.publicAbi);
	assert.notEqual(after.implementationSha256, before.implementationSha256);
	for (const root of [before, after]) {
		assert.equal(root.dimensions.directEffects.coverage, 'partial');
		assert.equal(root.dimensions.transitiveEffects.coverage, 'unknown');
		assert.equal(root.dimensions.interop.coverage, 'unknown');
		assert.ok(root.dimensions.publicAbi.sourceEvidence.every(item => item.sourcePath === fixture.sourcePath));
	}
});
