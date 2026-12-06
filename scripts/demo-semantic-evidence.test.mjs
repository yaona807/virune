import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { runDemo, snapshotDemoSource } from './demo-semantic-evidence.mjs';

const demo = runDemo();
const identity = demo.before.closure;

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
