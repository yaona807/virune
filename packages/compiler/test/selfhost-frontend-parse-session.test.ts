import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { stageArtifact } from '../src/selfhost/bootstrap-stage-executor.js';
import { materializeBootstrapStageCompiler } from '../src/selfhost/bootstrap-stage-loader.js';
import type { KernelInputV1, KernelSourceV1 } from '../src/selfhost/contract.js';
import { createFrontendParseSession } from '../src/selfhost/frontend-parse-session.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';

const entry = { path: 'src/main.virune', text: 'pub fn main() -> Int => 1\n' };
const helper = { path: 'src/helper.virune', text: 'pub fn value() -> Int => 2\n' };

function input(sources: readonly KernelSourceV1[] = [entry, helper]): KernelInputV1 {
	return {
		contractVersion: '1',
		languageVersion: '1.0',
		platform: 'node',
		entryPath: entry.path,
		sources,
		interopManifest: { version: '1', modules: [] },
		emit: { target: 'es2022', sourceMap: false, sourcesContent: true },
	};
}

test('verified Virune frontend parses only changed modules and matches fresh parser output', async () => {
	const sourceRoot = 'selfhost/mvp/src';
	const files = (await readdir(sourceRoot)).filter(path => path.endsWith('.virune')).sort();
	const compilerSources = await Promise.all(files.map(async file => ({
		path: `src/${file}`,
		text: await readFile(join(sourceRoot, file), 'utf8'),
	})));
	const compiler = await compileWithLegacyKernel(input(compilerSources));
	assert.equal(compiler.accepted, true, JSON.stringify(compiler.diagnostics));
	const compilerResult = {
		...compiler,
		platform: 'node' as const,
		diagnostics: [],
		dependencies: compiler.dependencies.map(dependency => ({
			...dependency,
			resolvedPath: dependency.resolvedPath ?? null,
		})),
	};
	const artifact = stageArtifact('stage1', compilerResult);
	await mkdir('.test-tmp', { recursive: true });
	const temporaryRoot = await mkdtemp('.test-tmp/selfhost-frontend-parse-session-');
	try {
		const materialized = await materializeBootstrapStageCompiler(artifact, temporaryRoot);
		const session = materialized.openFrontendParseSession();
		const cold = session.parseRevision(input());
		assert.equal(cold.schema, 'virune.selfhost.frontend-parse-session.v1');
		assert.equal(cold.artifactSha256, artifact.sha256);
		assert.deepEqual(cold.modules.map(module => module.path), [helper.path, entry.path]);
		assert.equal(cold.parsedModules, 2);
		assert.equal(cold.reusedParsedModules, 0);
		for (const module of cold.modules) {
			const packet = JSON.parse(module.parseJson);
			assert.equal(packet.accepted, true);
			assert.equal(packet.nodes[packet.root].kind, 'Module');
		}

		const unchanged = session.parseRevision(input([helper, entry]));
		assert.equal(unchanged.parsedModules, 0);
		assert.equal(unchanged.reusedParsedModules, 2);
		assert.deepEqual(unchanged.modules, cold.modules);

		const edited = { ...helper, text: helper.text.replace('2', '42') };
		const malformed = { ...helper, text: 'pub fn value(\n' };
		const incompleteReturnType = { ...helper, text: 'type Broken = () ->\n' };
		const incompleteListType = { ...helper, text: 'type Broken = [\n' };
		for (const changed of [edited, malformed, incompleteReturnType, incompleteListType, edited]) {
			const request = input([entry, changed]);
			const revision = session.parseRevision(request);
			const fresh = materialized.openFrontendParseSession().parseRevision(request);
			assert.equal(fresh.parsedModules, 2);
			assert.equal(fresh.reusedParsedModules, 0);
			assert.equal(revision.parsedModules, 1);
			assert.equal(revision.reusedParsedModules, 1);
			assert.deepEqual(revision.modules, fresh.modules);
			assert.equal(JSON.parse(revision.modules[0]!.parseJson).accepted, changed === edited);
		}

		const removed = session.parseRevision(input([entry]));
		assert.equal(removed.reusedParsedModules, 1);
		assert.deepEqual(removed.modules.map(module => module.path), [entry.path]);
		const readded = session.parseRevision(input([entry, edited]));
		assert.equal(readded.parsedModules, 1);
		assert.equal(readded.reusedParsedModules, 1);

		assert.throws(() => session.parseRevision({ ...input(), entryPath: helper.path }), /profile changed/u);
		assert.throws(() => session.parseRevision({ ...input(), cache: readded }), /unknown property/u);
		assert.throws(() => session.parseRevision(input([entry, entry])), /duplicate source path/u);
		assert.equal(session.parseRevision(input([entry, edited])).reusedParsedModules, 2);

		// A distinct, independently verified artifact never inherits the first session's state.
		const otherArtifact = stageArtifact('stage1', {
			...compilerResult,
			emittedModules: compiler.emittedModules.map(module =>
				module.sourcePath === compiler.entryPath ? { ...module, code: `${module.code}\n// identity test\n` } : module),
		});
		assert.notEqual(otherArtifact.sha256, artifact.sha256);
		const expectedDigest = otherArtifact.sha256;
		const materializing = materializeBootstrapStageCompiler(otherArtifact, temporaryRoot);
		Object.assign(otherArtifact, { sha256: artifact.sha256 });
		const other = await materializing;
		const otherCold = other.openFrontendParseSession().parseRevision(input());
		assert.equal(otherCold.artifactSha256, expectedDigest);
		assert.equal(otherCold.parsedModules, 2);
		await other.dispose();

		await materialized.dispose();
		assert.throws(() => session.parseRevision(input()), /compiler has been disposed/u);
		assert.throws(() => materialized.openFrontendParseSession(), /compiler has been disposed/u);
	} finally {
		await rm(temporaryRoot, { recursive: true, force: true });
	}
});

test('contradictory parser packets fail closed without replacing the previous revision', () => {
	const span = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } };
	const root = { id: 0, kind: 'Module', text: '', span, children: [], documentation: [] };
	const calls: string[] = [];
	const session = createFrontendParseSession('a'.repeat(64), source => {
		calls.push(source);
		const node = source === 'bad packet' ? { ...root, children: [0] } : root;
		const nodes = source === 'accepted recovery' ? [
			{ ...root, kind: 'FunctionTypeReference', children: [-1] },
			{ ...root, id: 1, children: [0] },
		] : [node];
		const packet = { accepted: true, root: nodes.length - 1, nodes, diagnostics: [] };
		return { $tag: 'Ok', $values: [JSON.stringify(packet)] };
	}, () => {});

	const previous = session.parseRevision(input());
	assert.equal(calls.length, 2);
	assert.throws(() => session.parseRevision(input([entry, { ...helper, text: 'bad packet' }])), /Malformed Self-host frontend AST node/u);
	assert.equal(calls.length, 3);
	assert.throws(() => session.parseRevision(input([entry, { ...helper, text: 'accepted recovery' }])), /Malformed Self-host frontend AST node/u);
	assert.deepEqual(session.parseRevision(input()).modules, previous.modules);
	assert.equal(calls.length, 4);
});
