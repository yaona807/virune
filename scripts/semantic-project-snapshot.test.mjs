import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { serializeExperimentalSemanticSnapshot } from '../packages/compiler/dist/src/semantic-evidence/snapshot.js';
import { measureExperimentalCallableCorpus } from './measure-semantic-project-snapshot.mjs';
import { projectCheckedCallable } from './semantic-project-signature.mjs';
import { snapshotExperimentalEntry as snapshot } from './semantic-project-snapshot.mjs';

const entry = 'src/main.virune';
const inputs = (text, extra = {}) => Object.entries({ 'virune.json': '{}', [entry]: text, ...extra })
	.map(([path, value]) => [path, Buffer.from(value)]);
const read = (...args) => snapshot(inputs(...args));
const first = async text => (await read(text)).snapshot.roots[0];
const signature = root => root.publicAbi[0].signature;
const digest = text => createHash('sha256').update(text).digest('hex');

test('bind checked local public functions, source inventory and explicit exclusions', async () => {
	// The expression declaration's CST includes its line terminator.
	const fn = 'pub fn get<T>(item: T) -> T => item\r\n';
	const text = '// 🌿\r\n' + fn + 'fn privateFn() -> Int => 0\n';
	const files = inputs('import { get } from "./lib.virune"\npub fn start() -> Int => get(3)\n', {
		'src/lib.virune': text, 'src/other.virune': 'invalid and unopened',
	});
	const a = await snapshot(files);
	assert.deepEqual(a, await snapshot(files.reverse()));
	const { roots, closure, rootScope, coverage } = a.snapshot;
	assert.equal(JSON.stringify(a.snapshot), serializeExperimentalSemanticSnapshot(a.snapshot));
	assert.equal(rootScope.status, 'partial');
	assert.equal(coverage.unknown, 2);
	assert.deepEqual(roots.map(x => x.root), ['src/lib.virune#get', entry + '#start']);
	assert.deepEqual(a.inventory.materials.map(x => x.path), ['src/lib.virune', entry, 'virune.json']);
	assert.equal(closure.languageVersion, '1.0');
	assert.equal(closure.projectManifestSha256, digest('{}'));
	assert.equal(closure.interopManifestSha256, null);
	assert.equal(closure.sourceManifestSha256, digest(JSON.stringify(a.inventory.materials.slice(0, 2))));
	assert.equal(roots[0].implementationSha256, digest(fn));
	const startOffset = text.indexOf(fn);
	const range = { sourcePath: 'src/lib.virune', startOffset, endOffset: startOffset + fn.length };
	for (const [name, state] of Object.entries(roots[0].dimensions)) {
		assert.deepEqual(state.sourceEvidence, [range]);
		assert.equal(state.coverage, name === 'publicAbi' ? 'modeled' : 'unknown');
	}
	assert.equal(roots[0].panic, 'unknown');
	assert.equal(roots[0].discard, 'unknown');
	assert.equal(JSON.stringify(a).includes('virune-evidence-input'), false);
});

test('a line before an attribute moves the declaration but a line after it changes the sentinel', async () => {
	const text = '@jsExport\npub fn keep(n: Int) -> Int => n\n';
	const a = await first(text);
	const before = await first('\n' + text);
	const inside = await first('@jsExport\n\npub fn keep(n: Int) -> Int => n\n');
	assert.equal(a.implementationSha256, digest(text));
	assert.equal(a.implementationSha256, before.implementationSha256);
	assert.notEqual(a.implementationSha256, inside.implementationSha256);
	assert.equal(before.dimensions.publicAbi.sourceEvidence[0].startOffset, 1);
	assert.equal(inside.dimensions.publicAbi.sourceEvidence[0].startOffset, 0);
	assert.equal(signature(a), signature(inside));
});

test('preserve async and unused binders independently of spelling and body', async () => {
	const plain = 'pub fn probe(item: Int) -> Int => 1\n';
	const a = await first(plain);
	const b = await first(plain.replace('item', 'count').replace('1', '2'));
	assert.equal(signature(a), signature(b));
	assert.notEqual(a.implementationSha256, b.implementationSha256);
	const asyncFn = await first(plain.replace('pub fn', 'pub async fn'));
	const generic = await first(plain.replace('probe', 'probe<Unused>'));
	assert.equal(new Set([a, asyncFn, generic].map(signature)).size, 3);
	const { root, nodes } = JSON.parse(signature(generic));
	assert.deepEqual(nodes[root], { kind: 'function', async: false, arity: 1, parameters: [0], result: 0, effects: [] });
	assert.deepEqual(nodes[0], { kind: 'primitive', name: 'Int' });
});

test('use ordered binder positions, nested slots and declared capabilities independently of calls', async () => {
	const text = 'pub fn probe<T, U>(f: fn(T) -> U, a: T) -> Int uses Clock, File => 1\n';
	const a = await first(text);
	const b = await first(text.replaceAll('T', 'A').replaceAll('U', 'B').replace('Clock, File', 'File, Clock'));
	assert.equal(signature(a), signature(b));
	assert.notEqual(signature(a), signature(await first(text.replace('fn(T)', 'fn(U)'))));
	assert.notEqual(signature(a), signature(await first(text.replace('Clock, ', ''))));
	assert.deepEqual(a.directEffects, []);
	assert.equal(a.dimensions.directEffects.coverage, 'unknown');
});

test('retain owner changes on a package export swap without treating package functions as roots', async () => {
	const pack = (x, y) => JSON.stringify({ exports: { './a': { virune: x }, './b': { virune: y } } });
	const lib = 'pub record Key { x: Int }\npub fn count() -> Int => 1\n';
	const code = 'import { Key as A } from "lib/a"\nimport { Key as B } from "lib/b"\n'
		+ 'pub fn probe(item: A) -> Int => 1\n';
	const make = manifest => read(code, {
		'node_modules/lib/package.json': manifest,
		'node_modules/lib/x.virune': lib, 'node_modules/lib/y.virune': lib,
	});
	const a = await make(pack('./x.virune', './y.virune'));
	const b = await make(pack('./y.virune', './x.virune'));
	assert.equal(a.modelSha256, b.modelSha256);
	assert.equal(a.snapshot.roots.length, 1);
	assert.equal(a.snapshot.closure.sourceManifestSha256, b.snapshot.closure.sourceManifestSha256);
	assert.notEqual(a.snapshot.closure.dependencyArtifactsSha256, b.snapshot.closure.dependencyArtifactsSha256);
	assert.equal(a.snapshot.roots[0].implementationSha256, b.snapshot.roots[0].implementationSha256);
	assert.match(signature(a.snapshot.roots[0]), /project:node_modules\/lib\/x\.virune#Key/u);
	assert.match(signature(b.snapshot.roots[0]), /project:node_modules\/lib\/y\.virune#Key/u);
});

test('retain distinct material changes without fabricating type changes or compatibility', async () => {
	const make = field => read('pub record Key { x: ' + field + ' }\npub fn probe(item: Key) -> Int => 1\n');
	const a = await make('Int');
	const b = await make('String');
	assert.equal(a.modelSha256, b.modelSha256);
	assert.equal(signature(a.snapshot.roots[0]), signature(b.snapshot.roots[0]));
	assert.notEqual(a.snapshot.closure.sourceManifestSha256, b.snapshot.closure.sourceManifestSha256);
	assert.match(a.snapshot.roots[0].dimensions.publicAbi.assumptions.join(' '), /members/u);
});

test('keep unresolved callable roots, empty discovery and failed checks distinct', async () => {
	const a = await first('pub fn probe(input: List<Stream<Int>>) -> Int => 1\n');
	assert.deepEqual(a.publicAbi, []);
	assert.equal(a.dimensions.publicAbi.coverage, 'unknown');
	assert.deepEqual(a.dimensions.publicAbi.reasons, ['unresolved-alias']);
	const b = await read('fn local() -> Int => 1\n');
	assert.deepEqual(b.snapshot.roots, []);
	assert.equal(b.snapshot.coverage.allEnumeratedRootsModeled, false);
	await assert.rejects(read('pub fn broken() -> Missing => 1\n'), /invalid project/u);
	await assert.rejects(snapshot(inputs('fn local() -> Int => 1\n').slice(1)), /explicit virune.json/u);
});

test('intern by structure and never report a prefix for unsupported, recursive or deep signatures', () => {
	const top = { kind: 'function', async: false, typeParameters: [], parameters: [1], result: 2, effects: [] };
	const int = { kind: 'primitive', name: 'Int' };
	const project = nodes => projectCheckedCallable({ get: id => nodes[id] }, 0, new Set());
	const same = project([top, int, { ...int }]);
	assert.equal(JSON.parse(same.signature).nodes.length, 2);
	assert.deepEqual(project([top, int, { kind: 'foreign' }]), { reason: 'foreign-type' });
	assert.deepEqual(project([top, int, { kind: 'typeVariable', name: 'T' }]), { reason: 'unbound-type-parameter' });
	assert.deepEqual(project([top, int, { kind: 'list', element: 2 }]), { reason: 'cyclic-signature' });
	const deep = Array.from({ length: 130 }, (_, i) => ({ kind: 'option', value: i + 3 }));
	assert.deepEqual(project([top, int, ...deep, int]), { reason: 'signature-limit' });
});

test('keep source labels and evaluation failures separate from compiler observations', async () => {
	const labels = JSON.parse(readFileSync(new URL('./fixtures/semantic-evidence/callable-expectations-v1.json', import.meta.url)));
	const { rows, evaluation } = await measureExperimentalCallableCorpus();
	assert.equal(rows.length, 54);
	assert.equal(rows.filter(x => x.id.startsWith('P')).length, 4);
	for (const label of labels.pairs) {
		const row = rows.find(item => item.id === label.id);
		assert.ok(label.reason);
		if (label.expected === 'invalid') {
			assert.equal(row.projected, 'unavailable', label.id);
			assert.match(row.head.rejected, /^L\d+$/u);
		} else if (row.projected === 'unavailable') {
			// Retain originally intended outcomes even when the current checker
			// rejects Future or a reference to an alias's type parameter.
			assert.ok(['T24', 'T44'].includes(label.id));
			assert.equal(row.base.rejected, 'L2040');
		} else {
			assert.equal(row.sentinel, label.sentinel, label.id);
			if (row.projected === 'unknown') {
				assert.equal(label.id, 'T46');
				assert.deepEqual(row.head.reasons, ['unresolved-alias']);
			} else assert.equal(row.projected, label.expected, label.id);
		}
	}
	for (const counts of Object.values(evaluation)) {
		assert.equal(Object.values(counts).reduce((a, b) => a + b), 46);
	}
	assert.equal(evaluation.projected.fp, 0);
	assert.equal(evaluation.projected.fn, 0);
	assert.ok(evaluation.projected.tp >= 28);
});
