import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runDemo, snapshotDemoSource } from './demo-semantic-evidence.mjs';

const fixture = new URL('./fixtures/semantic-evidence/starter-v1.json', import.meta.url);
const corpus = JSON.parse(readFileSync(fixture, 'utf8'));
const identity = runDemo().before.closure;

test('the versioned starter corpus has unique case IDs and pins the supported analysis profile', () => {
	assert.equal(corpus.schemaVersion, 1);
	assert.equal(corpus.profile, identity.profile);
	assert.equal(corpus.target, identity.platform);
	const ids = [...corpus.pairs, ...corpus.rejections].map(entry => entry.id);
	assert.equal(new Set(ids).size, ids.length);
});

function assertExpectedState(sourceKey) {
	const expected = corpus.expectedStates[sourceKey];
	assert.ok(Object.hasOwn(corpus.sources, sourceKey), `Missing source ${sourceKey}`);
	assert.ok(expected, `Missing expected state for ${sourceKey}`);
	const snapshot = snapshotDemoSource(corpus.sources[sourceKey], identity);
	const [root] = snapshot.roots;
	assert.equal(snapshot.rootScope.status, 'partial');
	assert.equal(snapshot.coverage.allEnumeratedRootsModeled, false);
	assert.equal(root.panic, 'unknown');
	assert.equal(root.dimensions.reachableFailures.coverage, 'unknown');
	assert.ok(root.interop.every(entry => entry.tier === 'unknown'));
	const actual = {
		checkedSignature: root.publicAbi[0].signature,
		callRequirements: root.directEffects,
		directCoverage: root.dimensions.directEffects.coverage,
		transitiveCoverage: root.dimensions.transitiveEffects.coverage,
		interopCoverage: root.dimensions.interop.coverage,
		externalModules: root.interop.map(entry => entry.specifier),
		discard: root.discard,
	};
	assert.deepEqual(actual, expected, sourceKey);
	return root;
}

// These synthetic fixtures pin handwritten expectations, not saved analyzer output.
for (const entry of corpus.pairs) {
	test(entry.id, () => {
		const before = assertExpectedState(entry.base);
		const after = assertExpectedState(entry.head);
		assert.deepEqual({
			sourceChanged: before.implementationSha256 !== after.implementationSha256,
			checkedSignatureChanged: before.publicAbi[0].signature !== after.publicAbi[0].signature,
		}, entry.expected);
	});
}

for (const entry of corpus.rejections) {
	test(entry.id, () => {
		assert.ok(Object.hasOwn(corpus.sources, entry.source));
		assert.throws(() => snapshotDemoSource(corpus.sources[entry.source], identity), {
			message: new RegExp(`^Cannot compare invalid Virune: .*${entry.diagnostic}:`, 'u'),
		});
	});
}
