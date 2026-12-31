import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDemoIdentity, snapshotDemoSource } from './demo-semantic-evidence.mjs';
import { sourceCases } from './fixtures/semantic-evidence/source-anchors-v1.mjs';

const identity = buildDemoIdentity();
const pairs = state => state.sourceEvidence.map(({ sourcePath, startOffset, endOffset }) => {
	assert.equal(sourcePath, 'example.virune');
	return [startOffset, endOffset];
});
const byPosition = (a, b) => a[0] - b[0] || a[1] - b[1];

for (const status of ['yes', 'no', 'unknown']) {
	test('single-file source evidence for discard = ' + status, () => {
		const selected = sourceCases.filter(row => row.status === status);
		assert.equal(selected.length, status === 'yes' ? 64 : 32);
		for (const { id, text, header, body, discards, gaps } of selected) {
			const [root] = snapshotDemoSource(text, identity).roots;
			const dimensions = root.dimensions;
			assert.equal(root.discard, status, id);
			assert.equal(dimensions.discard.coverage, status === 'unknown' ? 'unknown' : 'modeled', id);
			assert.deepEqual(pairs(dimensions.publicAbi), [header], id);
			assert.deepEqual(pairs(dimensions.panic), [body], id);
			assert.deepEqual(pairs(dimensions.reachableFailures), [body], id);
			const expected = status === 'no' ? [body] : [...discards, ...gaps].sort(byPosition);
			assert.deepEqual(pairs(dimensions.discard), expected, id);
			for (const [start, end] of discards) {
				assert.match(text.slice(start, end + 1), /^discard /u, id);
			}
		}
	});
}

test('a gap alongside a checked call keeps both call sites and cannot certify discard absence', () => {
	const { text } = sourceCases.find(t => t.id === 'both-7');
	const root = snapshotDemoSource(text, identity).roots[0];
	const snippets = key => pairs(root.dimensions[key]).map(([start, end]) => text.slice(start, end + 1));
	assert.equal(root.discard, 'unknown');
	assert.deepEqual(root.directEffects, ['Network']);
	assert.equal(root.dimensions.directEffects.coverage, 'partial');
	assert.equal(root.dimensions.interop.coverage, 'opaque');
	assert.deepEqual(snippets('directEffects'), ['request()', 'helper()']);
	assert.deepEqual(snippets('discard'), ['discard request()', 'helper()']);
	assert(root.dimensions.discard.reasons.length > 0);
});

test('attributes, sibling declarations and trailing comments stay outside a grouped expression', () => {
	const source = '/// A public function.\n@jsExport\npub fn read() -> Int => ((42)) // }\n'
		+ '/// Another declaration.\n@mustUse\nrecord Ticket { count: Int }\n';
	const { dimensions } = snapshotDemoSource(source, identity).roots[0];
	for (const key of ['publicAbi', 'discard', 'directEffects', 'transitiveEffects', 'interop']) {
		const ranges = pairs(dimensions[key]);
		assert.equal(ranges.length, 1);
		const [[start, end]] = ranges;
		assert.equal(source.slice(start, end + 1), key === 'publicAbi' ? 'pub fn read() -> Int' : '((42))');
	}
});

test('an empty function without final LF has a real body anchor', () => {
	const source = 'pub fn read() -> Unit {}';
	const { dimensions } = snapshotDemoSource(source, identity).roots[0];
	assert.deepEqual(pairs(dimensions.discard), [[source.length - 2, source.length - 1]]);
});

test('repeated sites on the same source survive across independent snapshots', () => {
	const n = 128;
	const source = 'pub fn read() -> Unit {\n' + 'discard 1\n'.repeat(n) + '}\n';
	const before = snapshotDemoSource(source, identity);
	const ranges = pairs(before.roots[0].dimensions.discard);
	assert.equal(ranges.length, n);
	assert.equal(new Set(ranges.map(r => r[0])).size, n);
	assert(ranges.every(([start, end]) => source.slice(start, end + 1) === 'discard 1'));
	assert.deepEqual(snapshotDemoSource(source, identity), before);
});
