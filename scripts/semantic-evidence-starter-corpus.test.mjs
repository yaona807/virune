import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { compileSource } from '../packages/compiler/dist/src/compiler.js';
import { evaluatePureFunction } from '../packages/compiler/dist/src/reference/evaluator.js';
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

test('the fee threshold edit changes an observed result despite unchanged ABI and call requirements', async () => {
	const entry = corpus.pairs.find(pair => pair.id === 'fee-threshold-regression-outside-tracked-facts');
	assert.ok(entry);
	const before = assertExpectedState(entry.base);
	const after = assertExpectedState(entry.head);
	assert.deepEqual(before.publicAbi, after.publicAbi);
	assert.deepEqual(before.directEffects, []);
	assert.deepEqual(after.directEffects, []);
	assert.notEqual(before.implementationSha256, after.implementationSha256);

	const cache = fileURLToPath(new URL('../.cache/', import.meta.url));
	await mkdir(cache, { recursive: true });
	const directory = await mkdtemp(join(cache, 'semantic-fee-witness-'));
	try {
		for (const [side, sourceKey, expected] of [
			['before', entry.base, 0],
			['after', entry.head, 10],
		]) {
			const { ast, diagnostics, output } = compileSource(
				{ id: 1, path: 'example.virune', text: corpus.sources[sourceKey] },
				{ emit: true, platform: 'neutral' },
			);
			assert.deepEqual(diagnostics.filter(item => item.severity === 'error'), []);
			assert.ok(ast && output);
			assert.deepEqual(ast.declarations.map(item => item.kind), ['FunctionDeclaration']);
			assert.equal(evaluatePureFunction(ast, 'read'), expected, side);

			const emittedPath = join(directory, side + '.mjs');
			await writeFile(emittedPath, output.code, 'utf8');
			const { read } = await import(pathToFileURL(emittedPath).href);
			assert.equal(read(), expected, side);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a matching TypeScript fee edit passes type and declaration checks but fails the same boundary requirement', async t => {
	// Keep this counterfactual independent of the Virune compiler and its evidence.
	const directory = await mkdtemp(join(tmpdir(), 'virune-fee-typescript-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const sources = [
		['before', '>=', 0],
		['after', '>', 10],
	];
	for (const [side, comparison] of sources) {
		const source = `export function read(): number {
	const total = 100;
	return total ${comparison} 100 ? 0 : 10;
}
`;
		await writeFile(join(directory, side + '.mts'), source, 'utf8');
	}

	await writeFile(join(directory, 'tsconfig.json'), JSON.stringify({
		compilerOptions: {
			strict: true,
			noEmitOnError: true,
			declaration: true,
			module: 'NodeNext',
			newLine: 'lf',
			types: [],
		},
		files: ['before.mts', 'after.mts'],
	}), 'utf8');
	const compiler = fileURLToPath(import.meta.resolve('typescript/lib/tsc.js'));
	await promisify(execFile)(process.execPath, [compiler, '--project', directory], { cwd: directory, timeout: 30_000 });

	const declarations = await Promise.all(sources.map(([side]) => readFile(join(directory, side + '.d.mts'), 'utf8')));
	assert.equal(declarations[0], 'export declare function read(): number;\n');
	assert.equal(declarations[0], declarations[1]);
	for (const [side, , expected] of sources) {
		const { read } = await import(pathToFileURL(join(directory, side + '.mjs')).href);
		assert.equal(read(), expected, side);
	}
});
