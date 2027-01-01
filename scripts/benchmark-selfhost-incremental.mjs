import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const virtualProject = resolve('/__virune_experimental_incremental_benchmark__');
const sharedWorkloads = Object.freeze({
	linked: 'linked-module-edits-v1',
	chain: 'transitive-module-edits-v1',
	membership: 'module-removal-and-restoration-v2',
	recovery: 'malformed-module-recovery-v1',
	configuration: 'entry-configuration-changes-v1',
});
// The promotion candidate consumes the shared set. Extra experiments do
// not change its workload list or the evidence accepted by its validator.
export const benchmarkWorkloads = Object.freeze(Object.keys(sharedWorkloads));
const workloads = Object.freeze({
	...sharedWorkloads,
	record: 'record-provider-edits-v1',
});
const paths = ['src/helper.virune', 'src/main.virune'];
const main = 'import { value } from "./helper.virune"\npub fn main() -> Unit {\n\tlet result = value()\n\treturn Unit\n}\n';
const initial = 'pub fn value() -> Int {\n\treturn 2\n}\n';
const implementation = 'pub fn value() -> Int {\n\treturn 42\n}\n';
const signature = 'pub fn value(x: Int) -> Int {\n\treturn x\n}\n';

function requestSources(sources) {
	return {
		contractVersion: '1', languageVersion: '1.0', platform: 'node',
		entryPath: paths[1], sources,
		interopManifest: { version: '1', modules: [] },
		emit: { target: 'es2022', sourceMap: false, sourcesContent: true },
	};
}

function request(helper, entry = main) {
	return requestSources([{ path: paths[0], text: helper }, { path: paths[1], text: entry }]);
}

function chainRequest(leaf, middle, entry) {
	return requestSources([
		{ path: 'src/adapter.virune', text: middle },
		{ path: paths[0], text: leaf },
		{ path: paths[1], text: entry },
	]);
}

function chainRevisions() {
	const first = 'import { value } from "./helper.virune"\npub fn adapted() -> Int {\n\treturn value()\n}\n';
	const middleRepair = first.replace('value()', 'value(7)');
	const changedMiddle = middleRepair.replace('adapted()', 'adapted(x: Int)').replace('value(7)', 'value(x)');
	const top = main.replace('./helper.virune', './adapter.virune').replaceAll('value', 'adapted');
	const topRepair = top.replace('adapted()', 'adapted(7)');
	return [
		{ name: 'cold', accepted: true, input: chainRequest(initial, first, top) },
		{ name: 'unchanged', accepted: true, input: chainRequest(initial, first, top) },
		{ name: 'implementation-edit', accepted: true, input: chainRequest(implementation, first, top) },
		{ name: 'leaf-signature-break', accepted: false, input: chainRequest(signature, first, top) },
		{ name: 'middle-repairs-leaf', accepted: true, input: chainRequest(signature, middleRepair, top) },
		{ name: 'middle-signature-break', accepted: false, input: chainRequest(signature, changedMiddle, top) },
		{ name: 'entry-repairs-middle', accepted: true, input: chainRequest(signature, changedMiddle, topRepair) },
	];
}

function membershipRevisions() {
	const adapterPath = 'src/adapter.virune';
	const linked = 'import { value } from "./helper.virune"\npub fn adapted() -> Int {\n\treturn value()\n}\n';
	const independent = 'pub fn adapted() -> Int {\n\treturn 11\n}\n';
	const entry = 'import { adapted } from "./adapter.virune"\npub fn main() -> Int {\n\treturn adapted()\n}\n';
	const removed = requestSources([{ path: adapterPath, text: independent }, { path: paths[1], text: entry }]);
	const original = chainRequest(initial, linked, entry);
	const edited = chainRequest(implementation, linked, entry);
	const missing = requestSources([{ path: adapterPath, text: linked }, { path: paths[1], text: entry }]);
	return [
		{ name: 'cold', accepted: true, input: original },
		{ name: 'unchanged', accepted: true, input: original },
		{ name: 'remove-leaf', accepted: true, input: removed },
		{ name: 'restore-leaf-edited', accepted: true, input: edited },
		{ name: 'remove-leaf-with-import', accepted: false, input: missing },
		{ name: 'restore-missing-leaf', accepted: true, input: edited },
	];
}

function recoveryRevisions() {
	const original = request(initial);
	const repaired = request(implementation);
	return [
		{ name: 'cold', accepted: true, input: original },
		{ name: 'unchanged', accepted: true, input: original },
		{ name: 'malformed-leaf', accepted: false, input: request('pub fn value( -> Int {\n') },
		{ name: 'repair-leaf', accepted: true, input: repaired },
		{ name: 'unchanged-after-repair', accepted: true, input: repaired },
	];
}

function configurationRevisions() {
	const alternate = { path: 'src/alternate.virune', text: main.replace('value()', 'value() + 1') };
	const sources = [alternate, { path: paths[0], text: initial }, { path: paths[1], text: main }];
	const original = requestSources(sources);
	const changed = { ...original, entryPath: alternate.path };
	return [
		{ name: 'cold', accepted: true, input: original },
		{ name: 'unchanged', accepted: true, input: original },
		{ name: 'switch-entry', accepted: true, input: changed },
		{ name: 'unchanged-alternate', accepted: true, input: changed },
		{ name: 'restore-entry', accepted: true, input: original },
	];
}

function recordRevisions() {
	function revision(name, file, type, literal, accepted = true, field = 'value') {
		const sources = [
			{ path: 'src/base.virune', text: 'pub fn base() -> Int => 1\n' },
			{ path: 'src/' + file + '.virune', text: `pub record Box { ${field}: ${type} }\n` },
			{ path: paths[1], text: `import { Box } from "./${file}.virune"
import { base } from "./base.virune"
pub fn main() -> Int {
	let box = Box { value: ${literal} }
	return base()
}
` },
		];
		return { name, input: requestSources(sources), accepted };
	}
	return [
		revision('cold', 'data', 'Int', '42'),
		revision('rename-provider', 'items', 'Int', '42'),
		revision('undo-rename', 'data', 'Int', '42'),
		revision('field-type-break', 'data', 'String', '42', false),
		revision('repair-constructor', 'data', 'String', '"42"'),
		revision('undo-both', 'data', 'Int', '42'),
		revision('unchanged-after-undo', 'data', 'Int', '42'),
		revision('rename-field', 'data', 'Int', '42', false, 'renamed'),
		revision('restore-field', 'data', 'Int', '42'),
	];
}

export function benchmarkRevisions(workload = 'linked') {
	assert(Object.hasOwn(workloads, workload), 'unknown benchmark workload');
	if (workload === 'chain') return chainRevisions();
	if (workload === 'membership') return membershipRevisions();
	if (workload === 'recovery') return recoveryRevisions();
	if (workload === 'configuration') return configurationRevisions();
	if (workload === 'record') return recordRevisions();
	return [
		{ name: 'cold', accepted: true, input: request(initial) },
		{ name: 'unchanged', accepted: true, input: request(initial) },
		{ name: 'implementation-edit', accepted: true, input: request(implementation) },
		{ name: 'signature-break', accepted: false, input: request(signature) },
		{ name: 'signature-repair', accepted: true, input: request(signature, main.replace('value()', 'value(7)')) },
	];
}

function digest(value) {
	return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function validateSourceCounts(stats, sourceCount, label, mode) {
	const bounded = ['parsedModules', 'reusedParsedModules', 'checkedModules', 'reusedCheckedModules', 'emittedModules', 'reusedEmittedModules'];
	if (mode !== 'legacy') bounded.push('invalidatedModules');
	for (const name of bounded) {
		assert(Number.isSafeInteger(stats?.[name]) && stats[name] >= 0 && stats[name] <= sourceCount, `${label}: invalid ${name}`);
	}
	if (mode !== 'legacy') {
		assert.equal(stats.parsedModules + stats.reusedParsedModules, sourceCount, `${label}: incomplete parse counts`);
	}
}

// Parser counts have already been checked against exact path and source identity.
export function validateCheckerReuse(stats, previous, current, priorStats) {
	assert(stats.reusedCheckedModules <= stats.reusedParsedModules, `${current.name}: checker hits exceed unchanged sources`);
	// Only the immediately preceding revision can supply checker packets.
	const available = priorStats.checkedModules + priorStats.reusedCheckedModules;
	assert(stats.reusedCheckedModules <= available, `${current.name}: checker hits exceed prior checked work`);
	// Rejections can omit receipts. With two complete accepted snapshots
	// every shared path contributes exactly one hit or invalidation.
	if (!previous.accepted || !current.accepted) return;
	if (isDeepStrictEqual(previous.input, current.input)) {
		assert.equal(stats.reusedCheckedModules, current.input.sources.length, `${current.name}: missed checker reuse`);
	}
	const paths = new Set(previous.input.sources.map(source => source.path));
	const shared = current.input.sources.filter(source => paths.has(source.path)).length;
	assert.equal(stats.invalidatedModules + stats.reusedCheckedModules, shared,
		`${current.name}: inconsistent checker invalidations`);
}

// The Self-host frontend retains only the previous revision in this session.
// Derive expected hits from inputs independently of the measured counters.
export function validateParserReuse(stats, previous, input, label) {
	const prior = new Map(previous.sources.map(source => [source.path, source.text]));
	const hits = input.sources.filter(source => prior.get(source.path) === source.text).length;
	assert.equal(stats.reusedParsedModules, hits, `${label}: incorrect parser reuse`);
}

export function validateSelfhostWork(stats, sourceCount, accepted, label) {
	const checked = stats.checkedModules + stats.reusedCheckedModules;
	const emitted = stats.emittedModules + stats.reusedEmittedModules;
	// Rejected builds can stop before checking all sources but never produce output.
	assert(accepted ? checked === sourceCount : checked <= sourceCount, `${label}: inconsistent checker coverage`);
	assert.equal(emitted, accepted ? sourceCount : 0, `${label}: inconsistent emission coverage`);
}

// Compare accepted Host requests, not the presentation captured by sourceSha256.
async function checkedEvidenceRevisions(revisions) {
	const { validateKernelInput } = await import('../packages/compiler/dist/src/selfhost/contract.js');
	return revisions.map(revision => {
		const input = validateKernelInput(revision.input);
		// Match projectCompilerRequest's code-unit ordering, including locale-equal paths.
		const sources = input.sources.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
		return { ...revision, input: { ...input, sources } };
	});
}

export async function measureRevisions({ incremental, fresh, mode, revisions = benchmarkRevisions(), artifactEvidence = false }) {
	const evidence = mode === 'legacy' ? revisions : await checkedEvidenceRevisions(revisions);
	const result = [];
	let previousPaths = new Set();
	for (const [index, { name, input, accepted }] of revisions.entries()) {
		const startedAt = performance.now();
		const measured = await incremental(input);
		const milliseconds = performance.now() - startedAt;
		assert(Number.isFinite(milliseconds) && milliseconds >= 0);
		const baseline = await fresh(input);
		assert.equal(measured.product.accepted, accepted, `${mode}/${name}: unexpected product acceptance: ${JSON.stringify(measured.product.diagnostics)}`);
		assert.deepEqual(measured.product, baseline.product, `${mode}/${name}: incremental product differs from fresh`);
		const freshLabel = `${mode}/${name} fresh`;
		validateSourceCounts(baseline.stats, input.sources.length, freshLabel, mode);
		for (const key of ['reusedParsedModules', 'reusedCheckedModules', 'reusedEmittedModules', 'invalidatedModules']) {
			assert.equal(baseline.stats[key], 0, `${freshLabel}: unexpected ${key}`);
		}
		const { stats } = measured;
		validateSourceCounts(stats, input.sources.length, `${mode}/${name}`, mode);
		if (mode === 'legacy') {
			for (const [performed, reused] of [
				['parsedModules', 'reusedParsedModules'],
				['checkedModules', 'reusedCheckedModules'],
				['emittedModules', 'reusedEmittedModules'],
			]) {
				assert.equal(stats[performed] + stats[reused], baseline.stats[performed],
					`${mode}/${name}: inconsistent Legacy ${performed} work`);
			}
			assert(stats.reusedCheckedModules <= stats.reusedParsedModules
				&& stats.reusedEmittedModules <= stats.reusedCheckedModules,
			`${mode}/${name}: inconsistent Legacy reuse hierarchy`);
			// Legacy prunes previously reached paths, even if they are still supplied.
			// Only a configuration error returns before pruning the cache.
			const { modules, diagnostics } = baseline.product;
			const skipped = modules.length === 0 && diagnostics.length === 1 && diagnostics[0].code === 'L5002';
			const reached = skipped ? previousPaths : new Set(modules.map(item => item.sourcePath));
			assert.equal(stats.invalidatedModules, previousPaths.difference(reached).size, `${mode}/${name}: invalid invalidatedModules`);
			previousPaths = reached;
		}
		// A partial measurement may begin at an explicitly named restart.
		const previous = evidence[index - 1];
		const current = evidence[index];
		const restarted = mode !== 'legacy' && (previous
			? current.input.entryPath !== previous.input.entryPath
			: name === 'switch-entry' || name === 'restore-entry');
		if (name === 'cold' || restarted) {
			assert.equal(stats.reusedParsedModules, 0, `${mode}/${name}: false parse reuse claim`);
			assert.equal(stats.reusedCheckedModules, 0, `${mode}/${name}: false checker reuse claim`);
			if (mode !== 'legacy') {
				assert.equal(stats.reusedEmittedModules, 0, `${mode}/${name}: false emission reuse claim`);
				assert.equal(stats.invalidatedModules, 0, `${mode}/${name}: false invalidation claim`);
			}
		} else if (name === 'unchanged' || name === 'unchanged-alternate' || name === 'implementation-edit') {
			assert(stats.reusedParsedModules > 0, `${mode}/${name}: no parser work was reused`);
			if (mode === 'selfhost-checked') assert(stats.reusedCheckedModules > 0, `${mode}/${name}: no checker work was reused`);
		}
		if (mode !== 'legacy' && previous && !restarted && name !== 'cold') {
			validateParserReuse(stats, previous.input, current.input, name);
		}
		if (mode === 'selfhost-parse-only') assert.equal(stats.reusedCheckedModules, 0, 'parse-only mode reported checker reuse');
		if (mode !== 'legacy') {
			validateSelfhostWork(baseline.stats, input.sources.length, accepted, freshLabel);
			validateSelfhostWork(stats, input.sources.length, accepted, `${mode}/${name}`);
		}
		const row = {
			revision: name, sourceSha256: digest(input), productSha256: digest(measured.product),
			accepted: measured.product.accepted, diagnosticCount: measured.product.diagnostics?.length ?? 0,
			stats, milliseconds,
			...(artifactEvidence ? {
				freshProductSha256: digest(baseline.product),
				...measureEmittedArtifact(measured.product, mode, input.emit.sourceMap),
			} : {}),
		};
		if (mode !== 'legacy') {
			const sameInput = previous !== undefined && isDeepStrictEqual(previous.input, current.input);
			validateFinalEmissionReuse(row, result.at(-1), input.sources.length, mode, sameInput);
		}
		if (mode === 'selfhost-checked' && previous && !restarted && name !== 'cold') {
			validateCheckerReuse(stats, previous, current, result.at(-1).stats);
		}
		result.push(row);
	}
	return result;
}

// Offline validation of the fixed canonical corpus supplies only the raw, verified rows.
export function validateFinalEmissionReuse(row, prior, size, mode, sameInput = prior?.sourceSha256 === row.sourceSha256) {
	const { stats } = row;
	if (stats.reusedEmittedModules === 0) {
		// The measured checked session enables unchanged-result replay. With
		// all checker hits on an identical accepted repeat it must also replay output.
		if (mode === 'selfhost-checked' && row.accepted && prior?.accepted
			&& sameInput && stats.reusedCheckedModules === size) {
			assert.fail(`${mode}/${row.revision}: missed final emission reuse`);
		}
		return;
	}
	// The checked Host currently reuses final output only by replaying
	// the entire previous accepted result. Body receipts are not final output.
	assert(mode === 'selfhost-checked' && row.accepted && prior?.accepted
		&& sameInput && prior.productSha256 === row.productSha256
		&& stats.reusedEmittedModules === size && stats.emittedModules === 0
		&& stats.reusedParsedModules === size && stats.parsedModules === 0
		&& stats.reusedCheckedModules === size && stats.checkedModules === 0
		&& stats.invalidatedModules === 0, `${mode}/${row.revision}: unproven final emission reuse`);
}

function measureEmittedArtifact(product, mode, includeSourceMap) {
	const modules = (product.emittedModules ?? product.modules).filter(({ code }) => typeof code === 'string');
	return {
		artifactSizeBytes: modules.reduce((bytes, { code, sourceMap }) =>
			bytes + Buffer.byteLength(code, 'utf8') + (includeSourceMap ? Buffer.byteLength(sourceMap ?? '', 'utf8') : 0), 0),
		emittedSourcePaths: modules.map(({ sourcePath }) =>
			mode === 'legacy' ? relative(virtualProject, sourcePath).replaceAll('\\', '/') : sourcePath).sort(),
	};
}

async function loadLegacyProject() {
	const [{ buildProject }, { IncrementalProjectBuilder }] = await Promise.all([
		import('../packages/compiler/dist/src/project/project.js'),
		import('../packages/compiler/dist/src/project/incremental.js'),
	]);
	return { buildProject, IncrementalProjectBuilder };
}

async function loadCompiler() {
	const [
		{ buildProject }, { IncrementalProjectBuilder }, { kernelInputFromProjectBuild },
		{ compileWithLegacyKernel }, { stageArtifact }, { materializeBootstrapStageCompiler },
	] = await Promise.all([
		import('../packages/compiler/dist/src/project/project.js'),
		import('../packages/compiler/dist/src/project/incremental.js'),
		import('../packages/compiler/dist/src/selfhost/bootstrap-stage-runner.js'),
		import('../packages/compiler/dist/src/selfhost/legacy-adapter.js'),
		import('../packages/compiler/dist/src/selfhost/bootstrap-stage-executor.js'),
		import('../packages/compiler/dist/src/selfhost/bootstrap-stage-loader.js'),
	]);
	return { buildProject, IncrementalProjectBuilder, kernelInputFromProjectBuild, compileWithLegacyKernel, stageArtifact, materializeBootstrapStageCompiler };
}

function legacyHost(project, input) {
	const sources = new Map(input.sources.map(source => [resolve(project, source.path), source.text]));
	sources.set(resolve(project, 'virune.json'), JSON.stringify({
		languageVersion: input.languageVersion, platform: input.platform, sourceDir: '.', outDir: '.selfhost-output',
		entry: input.entryPath, ...input.emit,
	}));
	return { async readFile(path) {
		const value = sources.get(resolve(path));
		if (value === undefined) throw Object.assign(new Error('Virtual benchmark source not found'), { code: 'ENOENT' });
		return value;
	} };
}

export function legacyProduct(result) {
	// File IDs are local to the compiler session and may be allocated in
	// a different order after changing the entry. Compare their source paths.
	const pathsById = new Map(result.modules.map(({ source }) => [source.id, source.path]));
	function sourceSpan({ fileId, ...range }) {
		const sourcePath = pathsById.get(fileId);
		assert(sourcePath !== undefined || fileId === 0, `unmapped Legacy file ID ${fileId}`);
		return { ...range, sourcePath: sourcePath ?? null };
	}
	return {
		accepted: !result.diagnostics.some(item => item.severity === 'error'),
		diagnostics: result.diagnostics.map(({ span, related, fixes, ...diagnostic }) => ({
			...diagnostic,
			span: sourceSpan(span),
			related: related?.map(item => ({ ...item, span: sourceSpan(item.span) })),
			fixes: fixes?.map(item => item.span === undefined ? item : { ...item, span: sourceSpan(item.span) }),
		})),
		modules: result.modules.map(item => ({
			sourcePath: item.source.path,
			outputPath: item.outputPath ?? null,
			code: item.output?.code ?? null,
			sourceMap: item.output?.map ?? null,
			imports: item.ast?.imports.map(declaration => ({
				...declaration,
				span: sourceSpan(declaration.span),
				items: declaration.items.map(binding => ({ ...binding, span: sourceSpan(binding.span) })),
			})) ?? [],
			publicNames: item.ast?.declarations.filter(value => value.public === true && 'name' in value).map(value => [value.kind, value.name]) ?? [],
		})),
	};
}

function selfhostProduct(result) {
	const { stats, ...product } = result;
	return { product, stats };
}

function median(values) {
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function compareMeasurements(records) {
	return records[0].legacy.map((reference, index) => {
		const legacy = records.map(record => record.legacy[index]);
		const selfhost = records.map(record => record.selfhost[index]);
		for (const row of [...legacy, ...selfhost]) {
			assert.equal(row.sourceSha256, reference.sourceSha256, 'implementation or sample did not use the same revision');
		}
		for (const rows of [legacy, selfhost]) {
			for (const row of rows) {
				assert.equal(row.productSha256, rows[0].productSha256, 'product changed across benchmark samples');
			}
		}
		const legacyMs = median(legacy.map(row => row.milliseconds));
		const selfhostMs = median(selfhost.map(row => row.milliseconds));
		return {
			revision: reference.revision, legacyMedianMs: legacyMs, selfhostMedianMs: selfhostMs,
			selfhostOverLegacy: legacyMs === 0 ? null : selfhostMs / legacyMs,
		};
	});
}

// Shared sessions for the experimental and promotion-candidate runners.
export async function measureBenchmarkWorkload({
	mode, revisions, open, compileFresh, artifactEvidence = false, compiler,
}) {
	if (mode === 'legacy') {
		const c = compiler ?? await loadLegacyProject();
		const legacy = new c.IncrementalProjectBuilder();
		const options = input => ({ write: false, host: legacyHost(virtualProject, input) });
		return measureRevisions({
			mode, revisions, artifactEvidence,
			incremental: async input => {
				const result = await legacy.build(virtualProject, options(input));
				return { product: legacyProduct(result), stats: result.stats };
			},
			fresh: async input => {
				const result = await c.buildProject(virtualProject, options(input));
				return { product: legacyProduct(result), stats: result.stats };
			},
		});
	}
	const { normalizeKernelPath } = await import('../packages/compiler/dist/src/selfhost/contract.js');
	const entries = new Map(revisions.map(({ input }) => [input, normalizeKernelPath(input.entryPath)]));
	let session = open();
	let entryPath = entries.get(revisions[0].input);
	return measureRevisions({
		mode, revisions, artifactEvidence,
		incremental: async input => {
			// The verified session binds entryPath for its lifetime.
			const nextEntry = entries.get(input);
			if (entryPath !== nextEntry) {
				session = open();
				entryPath = nextEntry;
			}
			return selfhostProduct(await session.compile(input));
		},
		fresh: async input => selfhostProduct(await compileFresh(input)),
	});
}

export async function runIncrementalBenchmark({ samples = 3, parseOnly = false, workload = 'linked' } = {}) {
	assert(Number.isSafeInteger(samples) && samples >= 1 && samples <= 10, 'samples must be 1–10');
	const revisions = benchmarkRevisions(workload);
	const workloadVersion = workloads[workload];
	// Retain the fresh product identity and output paths across a file
	// rename. Each implementation is compared to its own clean build.
	const artifactEvidence = workload === 'record';
	const c = await loadCompiler();
	const build = await c.buildProject(join(root, 'selfhost/mvp'), { write: false });
	const compiler = await c.compileWithLegacyKernel(c.kernelInputFromProjectBuild(build));
	assert.equal(compiler.accepted, true, JSON.stringify(compiler.diagnostics));
	const artifact = c.stageArtifact('stage1', {
		...compiler, diagnostics: [], dependencies: compiler.dependencies.map(item => ({ ...item, resolvedPath: item.resolvedPath ?? null })),
	});
	const scratch = join(root, '.test-tmp');
	await mkdir(scratch, { recursive: true });
	const temp = await mkdtemp(join(scratch, 'incremental-comparison-'));
	try {
		const loaded = await c.materializeBootstrapStageCompiler(artifact, temp);
		try {
			const mode = parseOnly ? 'selfhost-parse-only' : 'selfhost-checked';
			const open = parseOnly ? loaded.openProjectFrontendSession : loaded.openCheckedProjectSession;
			if (typeof open !== 'function') throw new Error('Checked session unavailable; use --parse-only for the explicitly labeled baseline');
			const records = [];
			for (let sample = 0; sample < samples; sample++) {
				const runLegacy = () => measureBenchmarkWorkload({ mode: 'legacy', revisions, compiler: c, artifactEvidence });
				const runSelfhost = () => measureBenchmarkWorkload({
					mode, revisions, open, artifactEvidence, compileFresh: input => loaded.compiler.compile(input),
				});
				let legacyRows;
				let selfhostRows;
				if (sample % 2 === 0) {
					legacyRows = await runLegacy();
					selfhostRows = await runSelfhost();
				} else {
					selfhostRows = await runSelfhost();
					legacyRows = await runLegacy();
				}
				records.push({ sample, legacy: legacyRows, selfhost: selfhostRows });
			}
			const benchmarkSha256 = createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex');
			const identity = {
				mode, workloadVersion, benchmarkSha256, artifactSha256: artifact.sha256,
				nodeVersion: process.version, platform: `${process.platform}-${process.arch}`,
			};
			const evidence = records.map(record => ({
				sample: record.sample,
				legacy: record.legacy.map(({ milliseconds, ...row }) => row),
				selfhost: record.selfhost.map(({ milliseconds, ...row }) => row),
			}));
			return {
				schemaVersion: 1, claim: 'experimental-selfhost-incremental-benchmark',
				productionEligible: false, ...identity,
				stableEvidenceSha256: digest({ identity, evidence }),
				summary: compareMeasurements(records), records,
			};
		} finally {
			await loaded.dispose();
		}
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	const args = process.argv.slice(2);
	const sampleFlags = args.filter(arg => /^--samples=\d+$/u.test(arg));
	const workloadFlags = args.filter(arg => arg.startsWith('--workload=') && Object.hasOwn(workloads, arg.slice('--workload='.length)));
	if (args.some(arg => arg !== '--parse-only' && !sampleFlags.includes(arg) && !workloadFlags.includes(arg))
		|| sampleFlags.length > 1 || workloadFlags.length > 1 || args.filter(arg => arg === '--parse-only').length > 1) {
		throw new Error('Usage: node scripts/benchmark-selfhost-incremental.mjs [--samples=1..10] [--workload=linked|chain|membership|recovery|configuration|record] [--parse-only]');
	}
	const result = await runIncrementalBenchmark({
		samples: sampleFlags.length ? Number(sampleFlags[0].slice('--samples='.length)) : 3,
		parseOnly: args.includes('--parse-only'),
		workload: workloadFlags[0]?.slice('--workload='.length) ?? 'linked',
	});
	console.log(JSON.stringify(result, null, 2));
}
