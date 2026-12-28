import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { stageArtifact } from '../src/selfhost/bootstrap-stage-executor.js';
import { materializeBootstrapStageCompiler } from '../src/selfhost/bootstrap-stage-loader.js';
import type { KernelInputV1, KernelSourceV1 } from '../src/selfhost/contract.js';
import { createFrontendParseSession } from '../src/selfhost/frontend-parse-session.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import { executeKernelOutputWithNode } from '../src/selfhost/node-executor.js';
import { projectCompilerResultToKernelOutput } from '../src/selfhost/project-differential-adapter.js';

const entry = { path: 'src/main.virune', text: 'pub fn main() -> Int { return 1\n}\n' };
const helper = { path: 'src/helper.virune', text: 'pub fn value() -> Int { return 2\n}\n' };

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

		// The V1 projection is not a revision key. These edits are distinct to
		// Legacy diagnostics even when they happen to produce identical V1 bytes.
		const visibilitySession = materialized.openFrontendParseSession();
		const privateType = '// 😀\nrecord          Found { id: Int }\n';
		const signature = 'pub fn main(value: Found ) -> Int => 42\n';
		const sameProjection = [
			{ text: privateType + signature, exposed: 'private', endOffset: 63, endColumn: 25 },
			{ text: '// 😀\ninternal record Found { id: Int }\n' + signature, exposed: 'internal', endOffset: 63, endColumn: 25 },
			{ text: privateType + signature.replace(' )', ',)'), exposed: 'private', endOffset: 64, endColumn: 26 },
		];
		let previousProjection: string | undefined;
		for (const [index, fixture] of sameProjection.entries()) {
			const request = input([{ ...entry, text: fixture.text }, helper]);
			const revision = visibilitySession.parseRevision(request);
			assert.deepEqual([revision.parsedModules, revision.reusedParsedModules], index === 0 ? [2, 0] : [1, 1]);
			const parseJson = revision.modules.find(module => module.path === entry.path)?.parseJson;
			assert.ok(parseJson);
			assert.equal(JSON.parse(parseJson).accepted, true);
			if (previousProjection !== undefined) assert.equal(parseJson, previousProjection);
			previousProjection = parseJson;
			const legacy = await compileWithLegacyKernel(request);
			const leaks = legacy.diagnostics.filter(item => item.code === 'L4010');
			assert.deepEqual(leaks.map(item => [item.message, item.span]), [[
				`Public declaration main exposes ${fixture.exposed} type Found`,
				{ start: { offset: 52, line: 3, column: 13 }, end: { offset: fixture.endOffset, line: 3, column: fixture.endColumn } },
			]]);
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
		const firstChecks = materialized.openCheckedProjectSession();
		const firstFresh = await materialized.compiler.compile(input());
		assert.equal(firstFresh.accepted, true);
		assert.deepEqual(firstChecks.compile(input()), firstFresh);
		const firstWarm = firstChecks.compile(input());
		assert.equal(firstWarm.stats.reusedCheckedModules, 2);
		assert.equal(firstWarm.stats.reusedEmittedModules, 2);

		// The same inputs must start cold under the replacement compiler, even
		// with a live accepted snapshot and body receipts in the first session.
		const independent = other.openCheckedProjectSession();
		const independentFresh = await other.compiler.compile(input());
		assert.deepEqual(independent.compile(input()), independentFresh);
		const independentEdit = input([entry, edited]);
		const changedFresh = await other.compiler.compile(independentEdit);
		const changedWarm = independent.compile(independentEdit);
		assert.deepEqual({ ...changedWarm, stats: changedFresh.stats }, changedFresh);
		assert.equal(changedWarm.stats.reusedCheckedModules, 1);
		assert.equal(changedWarm.stats.reusedEmittedModules, 0);

		const linkedEntry = { ...entry, text: 'import { value } from "./helper.virune"\npub fn main() -> Int { return value()\n}\n' };
		// Warm one artifact before opening a checked session on the replacement.
		// Identical source paths and contents must not transfer any receipts.
		const requestBeforeSwap = input([linkedEntry, helper]);
		const beforeSwap = materialized.openCheckedProjectSession();
		const previousCold = beforeSwap.compile(requestBeforeSwap);
		assert.equal(previousCold.accepted, true);
		assert.equal(beforeSwap.compile(requestBeforeSwap).stats.reusedCheckedModules, 2);
		const replacement = other.openCheckedProjectSession();
		const afterSwap = replacement.compile(requestBeforeSwap);
		assert.deepEqual(afterSwap, await other.compiler.compile(requestBeforeSwap));
		assert.deepEqual(afterSwap, previousCold);
		assert.equal(afterSwap.stats.reusedParsedModules, 0);
		assert.equal(afterSwap.stats.reusedCheckedModules, 0);
		assert.equal(afterSwap.stats.reusedEmittedModules, 0);
		assert.equal(replacement.compile(requestBeforeSwap).stats.reusedCheckedModules, 2);
		await other.dispose();
		assert.throws(() => replacement.compile(requestBeforeSwap), /compiler has been disposed/u);
		assert.equal(beforeSwap.compile(requestBeforeSwap).stats.reusedCheckedModules, 2);
		assert.throws(() => independent.compile(independentEdit), /compiler has been disposed/u);
		assert.deepEqual(firstChecks.compile(input()), firstWarm);

		const projectSession = materialized.openProjectFrontendSession();
		const checkedSession = materialized.openCheckedProjectSession();
		const changedSignature = { ...helper, text: 'pub fn value(x: Int) -> Int { return x\n}\n' };
		const signatureEntry = { ...linkedEntry, text: linkedEntry.text.replace('value()', 'value(7)') };
		const extra = { path: 'src/extra.virune', text: 'pub fn extra() -> Int { return 11\n}\n' };
		const revisions = [
			{ sources: [linkedEntry, helper], parsed: 2, reused: 0, accepted: true },
			{ sources: [helper, linkedEntry], parsed: 0, reused: 2, accepted: true },
			{ sources: [linkedEntry, edited], parsed: 1, reused: 1, accepted: true },
			{ sources: [linkedEntry, changedSignature], parsed: 1, reused: 1, accepted: false },
			{ sources: [signatureEntry, changedSignature], parsed: 1, reused: 1, accepted: true },
			{ sources: [signatureEntry, changedSignature, extra], parsed: 1, reused: 2, accepted: true },
			{ sources: [signatureEntry, changedSignature], parsed: 0, reused: 2, accepted: true },
			{ sources: [signatureEntry, malformed], parsed: 1, reused: 1, accepted: false },
			{ sources: [signatureEntry, changedSignature], parsed: 1, reused: 1, accepted: true },
		];
		const checkCounts = [
			[2, 0], [0, 2], [1, 1], [2, 0], [1, 1],
			// A malformed helper leaves one importer to check for diagnostics.
			// Neither module can reuse a checked result on repair.
			[1, 2], [0, 2], [1, 0], [2, 0],
		];
		const invalidated = [0, 0, 1, 2, 1, 0, 0, 0, 0];
		for (const [index, revision] of revisions.entries()) {
			const request = input(revision.sources);
			const fresh = await materialized.compiler.compile(request);
			const incremental = projectSession.compile(request);
			assert.equal(incremental.accepted, revision.accepted, `revision ${index}: ${JSON.stringify(incremental.diagnostics)}`);
			assert.equal(incremental.stats.parsedModules, revision.parsed);
			assert.equal(incremental.stats.reusedParsedModules, revision.reused);
			assert.equal(incremental.stats.reusedCheckedModules, 0);
			assert.equal(incremental.stats.reusedEmittedModules, 0);
			assert.deepEqual({
				...incremental,
				stats: {
					...incremental.stats,
					parsedModules: fresh.stats.parsedModules,
					reusedParsedModules: fresh.stats.reusedParsedModules,
				},
			}, fresh, `incremental and fresh products diverged at revision ${index}`);
			const checked = checkedSession.compile(request);
			assert.deepEqual(
				[checked.stats.checkedModules, checked.stats.reusedCheckedModules],
				checkCounts[index],
				`checker work at revision ${index}`,
			);
			assert.equal(checked.stats.invalidatedModules, invalidated[index]);
			if (revision.sources.includes(malformed)) {
				const legacy = await compileWithLegacyKernel(request);
				const output = projectCompilerResultToKernelOutput(checked);
				const importer = output.diagnostics.filter(item => item.sourcePath === entry.path);
				assert.deepEqual(importer.map(item => item.code), ['L1010', 'L2012']);
				assert.deepEqual(importer, legacy.diagnostics.filter(item => item.sourcePath === entry.path));
				assert.deepEqual(output.dependencies, legacy.dependencies);
				assert.deepEqual(output.exportedSymbols, legacy.exportedSymbols);
				assert.deepEqual(checked.emittedModules, []);
			}
			const unchanged = index === 1;
			assert.equal(checked.stats.reusedEmittedModules, unchanged ? fresh.stats.emittedModules : 0);
			assert.equal(checked.stats.emittedModules, unchanged ? 0 : fresh.stats.emittedModules);
			assert.deepEqual({ ...checked, stats: fresh.stats }, fresh, `checked and fresh products diverged at revision ${index}`);
		}
		const alternateEntry = { ...linkedEntry, path: 'src/alternate.virune' };
		const originalProfile = input([linkedEntry, alternateEntry, helper]);
		const changedProfile = { ...originalProfile, entryPath: alternateEntry.path };
		const originalSession = materialized.openCheckedProjectSession();
		const original = originalSession.compile(originalProfile);
		assert.equal(original.accepted, true);
		const untouched = await materialized.compiler.compile(originalProfile);
		const firstModule = original.emittedModules[0];
		assert.ok(firstModule);
		Object.assign(firstModule, { code: 'caller-mutated output' });
		const reused = originalSession.compile(originalProfile);
		assert.equal(reused.stats.emittedModules, 0);
		assert.equal(reused.stats.reusedEmittedModules, untouched.emittedModules.length);
		assert.deepEqual({ ...reused, stats: untouched.stats }, untouched);
		assert.throws(() => originalSession.compile(changedProfile), /profile changed/u);
		const originalAgain = originalSession.compile(originalProfile);
		assert.equal(originalAgain.accepted, true);
		assert.equal(originalAgain.stats.reusedCheckedModules, 3);
		assert.equal(originalAgain.stats.reusedEmittedModules, 0);
		assert.equal(originalAgain.stats.emittedModules, untouched.emittedModules.length);
		const changed = materialized.openCheckedProjectSession().compile(changedProfile);
		const freshChanged = await materialized.compiler.compile(changedProfile);
		assert.equal(changed.accepted, true);
		assert.equal(changed.entryPath, alternateEntry.path);
		assert.equal(changed.stats.reusedParsedModules, 0);
		assert.equal(changed.stats.reusedCheckedModules, 0);
		assert.deepEqual({ ...changed, stats: freshChanged.stats }, freshChanged);

		const privateExport = { ...linkedEntry, text: linkedEntry.text.replace('pub fn main', '@jsExport\nfn main') };
		const attributeRevisions = [
			{ source: linkedEntry, codes: [], reused: 0 },
			{ source: privateExport, codes: ['L2053'], reused: 1 },
			{ source: privateExport, codes: ['L2053'], reused: 2 },
			{ source: linkedEntry, codes: [], reused: 1 },
		];
		const attributeSessions = [materialized.openProjectFrontendSession(), materialized.openCheckedProjectSession()];
		for (const { source, codes, reused } of attributeRevisions) {
			const request = input([source, helper]);
			const fresh = await materialized.compiler.compile(request);
			assert.deepEqual(fresh.diagnostics.map(diagnostic => diagnostic.code), codes);
			for (const session of attributeSessions) {
				const result = session.compile(request);
				assert.equal(result.accepted, codes.length === 0);
				assert.equal(result.stats.reusedParsedModules, reused);
				assert.deepEqual(result.diagnostics, fresh.diagnostics);
				assert.deepEqual(result.emittedModules, fresh.emittedModules);
			}
		}


		const awaitingEntry = {
			...linkedEntry,
			text: linkedEntry.text.replace('pub fn', 'pub async fn').replace('return value()', 'return await value()'),
		};
		const asyncHelper = { ...helper, text: helper.text.replace('pub fn', 'pub async fn') };
		const asyncSession = materialized.openCheckedProjectSession();
		const asyncRevisions = [
			{ source: asyncHelper, codes: [], parsedReuse: 0, checkedReuse: 0 },
			{ source: asyncHelper, codes: [], parsedReuse: 2, checkedReuse: 2 },
			{ source: helper, codes: ['L2023'], parsedReuse: 1, checkedReuse: 0 },
			{ source: asyncHelper, codes: [], parsedReuse: 1, checkedReuse: 0 },
		];
		for (const { source, codes, parsedReuse, checkedReuse } of asyncRevisions) {
			const request = input([awaitingEntry, source]);
			const fresh = await materialized.compiler.compile(request);
			const checked = asyncSession.compile(request);
			assert.deepEqual(checked.diagnostics.map(diagnostic => diagnostic.code), codes);
			assert.deepEqual(checked.diagnostics, fresh.diagnostics);
			assert.deepEqual(checked.emittedModules, fresh.emittedModules);
			assert.equal(checked.stats.reusedParsedModules, parsedReuse);
			assert.equal(checked.stats.reusedCheckedModules, checkedReuse);
		}

		const candidate = await import(pathToFileURL(join(materialized.root, materialized.entryModulePath)).href);
		const rawFrontend = candidate.compileProjectFrontendV1 as (request: string) => { $tag: string; $values: readonly [string] };
		const { interopManifest: _interop, ...rawRequest } = input([helper, linkedEntry]);
		const packets = cold.modules.map(module => ({
			...module,
			text: module.path === helper.path ? helper.text : entry.text,
		}));
		const stale = rawFrontend(JSON.stringify({
			schema: 'virune.selfhost.project-frontend.v1',
			request: rawRequest,
			packets,
			parsedModules: 0,
		}));
		assert.equal(stale.$tag, 'Ok');
		assert.equal(JSON.parse(stale.$values[0]).accepted, false);
		assert.equal(JSON.parse(stale.$values[0]).diagnostics[0].code, 'SHP1013');

		const danglingImport = input([signatureEntry]);
		const freshRejection = await materialized.compiler.compile(danglingImport);
		assert.equal(freshRejection.accepted, false);
		assert.deepEqual(freshRejection.diagnostics.map(item => item.code), ['SHP2104']);
		assert.deepEqual(freshRejection.emittedModules, []);
		assert.equal(freshRejection.dependencies.length, 1);
		assert.equal(freshRejection.dependencies[0]?.resolvedPath, null);
		for (const result of [projectSession.compile(danglingImport), checkedSession.compile(danglingImport)]) {
			assert.equal(result.accepted, false);
			assert.deepEqual(result.diagnostics.map(item => item.code), ['SHP2104']);
			assert.deepEqual(result.emittedModules, []);
			assert.equal(result.dependencies.length, 1);
			assert.equal(result.dependencies[0]?.resolvedPath, null);
		}
		assert.equal(projectSession.compile(input([signatureEntry, changedSignature])).accepted, true);
		assert.equal(checkedSession.compile(input([signatureEntry, changedSignature])).accepted, true);
		assert.throws(() => projectSession.compile({ ...input([signatureEntry, changedSignature]), cache: {} }), /unknown property/u);
		assert.throws(() => checkedSession.compile({ ...input([signatureEntry, changedSignature]), cache: {} }), /unknown property/u);

		const nestedHelper = { path: 'src/lib/helper.virune', text: 'pub fn value() -> Int => 2\n' };
		const regularSpecifier = './lib/helper.virune';
		const dotSpecifier = './lib/./helper.virune';
		const regularEntry = { ...entry, text: 'import { value as get } from "' + regularSpecifier + '"\n\npub fn main() -> Int => get()\n' };
		const dotEntry = { ...regularEntry, text: regularEntry.text.replace(regularSpecifier, dotSpecifier) };
		const editedNested = { ...nestedHelper, text: 'pub fn value() -> Int => 7\n' };
		const movedHelper = { ...nestedHelper, path: 'src/moved/helper.virune' };
		const movedSpecifier = './moved/helper.virune';
		const movedEntry = { ...regularEntry, text: regularEntry.text.replace(regularSpecifier, movedSpecifier) };
		const pathSession = materialized.openCheckedProjectSession();
		for (const [sources, specifier, resolvedPath, value, checkedReuse, parsedReuse] of [
			[[regularEntry, nestedHelper], regularSpecifier, nestedHelper.path, 2, 0, 0],
			[[dotEntry, nestedHelper], dotSpecifier, nestedHelper.path, 2, 1, 1],
			[[nestedHelper, dotEntry], dotSpecifier, nestedHelper.path, 2, 2, 2],
			[[dotEntry, editedNested], dotSpecifier, nestedHelper.path, 7, 1, 1],
			[[dotEntry], dotSpecifier, null, null, 0, 1],
			[[dotEntry, nestedHelper], dotSpecifier, nestedHelper.path, 2, 0, 1],
			// Move without changing the provider text, repair the import, then move back atomically.
			[[dotEntry, movedHelper], dotSpecifier, null, null, 0, 1],
			[[movedEntry, movedHelper], movedSpecifier, movedHelper.path, 2, 0, 1],
			[[regularEntry, nestedHelper], regularSpecifier, nestedHelper.path, 2, 0, 0],
		] as const) {
			const request = input(sources);
			const fresh = await materialized.compiler.compile(request);
			const warm = pathSession.compile(request);
			assert.deepEqual({ ...warm, stats: fresh.stats }, fresh);
			assert.equal(warm.stats.reusedParsedModules, parsedReuse);
			assert.equal(warm.stats.reusedCheckedModules, checkedReuse);
			assert.deepEqual(warm.dependencies.map(dependency => [dependency.specifier, dependency.resolvedPath]), [
				[specifier, resolvedPath],
			]);
			if (value === null) {
				assert.equal(warm.accepted, false);
				assert.deepEqual(warm.diagnostics.map(diagnostic => diagnostic.code), ['SHP2104']);
				assert.deepEqual(warm.emittedModules, []);
			} else {
				assert.equal(warm.accepted, true, JSON.stringify(warm.diagnostics));
				const legacy = await compileWithLegacyKernel(request);
				assert.equal(legacy.accepted, true, JSON.stringify(legacy.diagnostics));
				const outputs = await Promise.all([
					executeKernelOutputWithNode(request, projectCompilerResultToKernelOutput(warm)),
					executeKernelOutputWithNode(request, legacy),
				]);
				assert.deepEqual(outputs.map(output => [output.exitCode, output.returnValue]), [[0, value], [0, value]]);
			}
		}

		await materialized.dispose();
		assert.throws(() => session.parseRevision(input()), /compiler has been disposed/u);
		assert.throws(() => materialized.openFrontendParseSession(), /compiler has been disposed/u);
		assert.throws(() => projectSession.compile(input()), /compiler has been disposed/u);
		assert.throws(() => originalSession.compile(originalProfile), /compiler has been disposed/u);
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
		const nodes = source === 'nested module' ? [
			root,
			{ ...root, id: 1, children: [0] },
		] : source === 'accepted recovery' ? [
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
	assert.throws(() => session.parseRevision(input([entry, { ...helper, text: 'nested module' }])), /Malformed Self-host frontend AST node/u);
	const repeated = session.parseRevision(input());
	assert.deepEqual(repeated.modules, previous.modules);
	assert.equal(repeated.reusedParsedModules, 2);
	assert.equal(calls.length, 5);
});

test('empty diagnostic codes or messages cannot replace cached frontend packets', () => {
	const point = { offset: 0, line: 1, column: 1 };
	const span = { start: point, end: point };
	const root = { id: 0, kind: 'Module', text: '', span, children: [], documentation: [] };
	const diagnostic = { code: 'L0002', severity: 'error', message: 'Expected expression', span };
	for (const key of ['code', 'message']) {
		const session = createFrontendParseSession('a'.repeat(64), source => {
			const diagnostics = source === '?' ? [{ ...diagnostic, [key]: '' }] : [diagnostic];
			const packet = { accepted: false, root: 0, nodes: [root], diagnostics };
			return { $tag: 'Ok', $values: [JSON.stringify(packet)] };
		}, () => {});
		const original = input([{ ...entry, text: '!' }]);
		const previous = session.parseRevision(original);
		assert.throws(() => session.parseRevision(input([{ ...entry, text: '?' }])), /Malformed Self-host frontend parser diagnostic/u);
		const repeated = session.parseRevision(original);
		assert.equal(repeated.reusedParsedModules, 1);
		assert.deepEqual(repeated.modules, previous.modules);
	}
});

test('impossible parser positions never replace valid frontend packets', () => {
	const start = { offset: 0, line: 1, column: 1 };
	const end = { offset: 4, line: 2, column: 2 };
	const changed = { ...helper, text: '🌿\r\nx' };
	const valid = createFrontendParseSession('c'.repeat(64), () => {
		const root = { id: 0, kind: 'Module', text: '', span: { start, end }, children: [], documentation: [] };
		return { $tag: 'Ok', $values: [JSON.stringify({ accepted: true, root: 0, nodes: [root], diagnostics: [] })] };
	}, () => {});
	const request = input([{ ...entry, text: changed.text }]);
	assert.equal(valid.parseRevision(request).parsedModules, 1);
	assert.equal(valid.parseRevision(request).reusedParsedModules, 1);
	for (const bad of [
		{ start, end: { ...end, offset: 5, column: 3 } },
		{ start, end: { offset: 2, line: 1, column: 3 } },
		{ start, end: { ...end, column: 0 } },
		{ start, end: { ...end, line: 0 } },
		{ start, end: { ...end, column: 3 } },
		{ start: end, end: start },
	]) {
		for (const accepted of [true, false]) {
			const session = createFrontendParseSession('b'.repeat(64), source => {
				const corrupt = source === changed.text;
				const span = corrupt ? { start, end } : { start, end: start };
				const root = { id: 0, kind: 'Module', text: '', span: corrupt && accepted ? bad : span, children: [], documentation: [] };
				const diagnostics = corrupt && !accepted ? [{ code: 'L0002', severity: 'error', message: 'invalid', span: bad }] : [];
				const packet = { accepted: diagnostics.length === 0, root: 0, nodes: [root], diagnostics };
				return { $tag: 'Ok', $values: [JSON.stringify(packet)] };
			}, () => {});
			const before = session.parseRevision(input());
			assert.throws(() => session.parseRevision(input([entry, changed])), /Malformed Self-host frontend parser/u);
			const after = session.parseRevision(input());
			assert.deepEqual(after.modules, before.modules);
			assert.equal(after.reusedParsedModules, 2);
		}
	}
});
