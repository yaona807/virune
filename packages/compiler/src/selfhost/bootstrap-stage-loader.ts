import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeKernelPath, type KernelInputV1 } from './contract.js';
import {
	compileWithProjectCompilerBoundary,
	createCheckedProjectSession,
	createProjectFrontendSession,
	hasSelfhostProjectCompilerExports,
	readProjectCompilerCapability,
	type ProjectCompilerCapabilityV1,
	type ProjectCompilerResultV1,
} from './project-compiler-adapter.js';
import { createFrontendParseSession, type FrontendParseSession } from './frontend-parse-session.js';
import type { SelfhostMvpModule, ViruneResultValue } from './mvp-adapter.js';
import {
	executeBootstrapStages,
	type BootstrapStageArtifact,
	type BootstrapStageCompiler,
	type BootstrapStageExecutionResult,
} from './bootstrap-stage-executor.js';

export interface MaterializedBootstrapStageCompiler {
	readonly root: string;
	readonly entryModulePath: string;
	readonly capability: ProjectCompilerCapabilityV1;
	readonly compiler: BootstrapStageCompiler;
	readonly openFrontendParseSession: () => FrontendParseSession;
	readonly openCheckedProjectSession: () => { readonly compile: (input: unknown) => ProjectCompilerResultV1 };
	readonly openProjectFrontendSession: () => { readonly compile: (input: unknown) => ProjectCompilerResultV1 };
	readonly dispose: () => Promise<void>;
}

export function verifyBootstrapStageArtifact(artifact: BootstrapStageArtifact): void {
	const serializedPayload = JSON.stringify({
		metadata: artifact.metadata,
		entryPath: artifact.entryPath,
		modules: artifact.modules,
		dependencies: artifact.dependencies,
		exportedSymbols: artifact.exportedSymbols,
	});
	if (artifact.serializedPayload !== serializedPayload) {
		throw new Error('Bootstrap stage artifact serialized payload does not match its fields');
	}
	const calculatedSha256 = createHash('sha256').update(serializedPayload, 'utf8').digest('hex');
	if (artifact.sha256 !== calculatedSha256) {
		throw new Error('Bootstrap stage artifact SHA-256 does not match its serialized payload');
	}
}

export async function materializeBootstrapStageCompiler(
	artifact: BootstrapStageArtifact,
	temporaryRoot: string,
): Promise<MaterializedBootstrapStageCompiler> {
	verifyBootstrapStageArtifact(artifact);
	// Use exactly the verified values even while the filesystem work yields.
	const { sha256: artifactSha256, entryPath } = artifact;
	const modules = artifact.modules.map(module => ({ ...module }));
	// Resolve the private typed reply only from an unambiguous runtime
	// dependency of the compiler entry. Snapshot the evidence before any await.
	const providers = new Set(artifact.exportedSymbols.filter(symbol =>
		symbol.name === 'compileProjectCheckedFrontendV3' && symbol.declarationKind === 'FunctionDeclaration'
	).map(symbol => symbol.modulePath));
	const contracts = new Set(artifact.dependencies.filter(edge =>
		edge.modulePath === entryPath && edge.sourceKind === 'virune' && !edge.typeOnly
		&& edge.resolvedPath !== null && providers.has(edge.resolvedPath)
	).map(edge => edge.resolvedPath));
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'selfhost-stage-'));
	try {
		await writeFile(join(root, 'package.json'), '{"type":"module"}\n', 'utf8');
		const outputPaths = new Set<string>();
		const entrySourcePath = normalizeKernelPath(entryPath, '$.entryPath');
		const entryCandidates: string[] = [];
		const contractModules: string[] = [];
		for (const [index, module] of modules.entries()) {
			const sourcePath = normalizeKernelPath(module.sourcePath, `$.modules[${index}].sourcePath`);
			const outputPath = normalizeKernelPath(module.outputPath, `$.modules[${index}].outputPath`);
			if (!outputPath.endsWith('.js')) {
				throw new Error(`Bootstrap stage module ${outputPath} must be JavaScript`);
			}
			if (outputPaths.has(outputPath)) {
				throw new Error(`Bootstrap stage output path ${outputPath} must be unique`);
			}
			outputPaths.add(outputPath);
			if (sourcePath === entrySourcePath) entryCandidates.push(outputPath);
			if (contracts.size === 1 && contracts.has(sourcePath)) contractModules.push(outputPath);
			const destination = join(root, outputPath);
			await mkdir(dirname(destination), { recursive: true });
			await writeFile(destination, module.code, 'utf8');
		}
		if (entryCandidates.length !== 1) {
			throw new Error(
				`Bootstrap stage entry ${entrySourcePath} must resolve to exactly one emitted module; found ${entryCandidates.length}`,
			);
		}
		const entryModulePath = entryCandidates[0]!;
		const moduleUrl = new URL(pathToFileURL(join(root, entryModulePath)).href);
		moduleUrl.searchParams.set('stage', `${artifactSha256}-${Date.now()}-${Math.random()}`);
		const loaded = await import(moduleUrl.href) as unknown;
		if (loaded === null || typeof loaded !== 'object') {
			throw new Error('Bootstrap stage compiler candidate must be an ES module object');
		}
		const candidate = loaded as SelfhostMvpModule;
		if (typeof candidate.compileMvp !== 'function' || !hasSelfhostProjectCompilerExports(candidate)) {
			throw new Error(
				'Bootstrap stage compiler candidate must export compileMvp, projectCompilerCapability, and compileProjectMvp',
			);
		}
		const capability = readProjectCompilerCapability(candidate);
		if (capability === null) {
			throw new Error('Bootstrap stage compiler candidate must expose a project compiler capability');
		}
		if (!capability.ready) {
			throw new Error(
				`Bootstrap stage compiler candidate is not ready: ${capability.blockers.join(', ')}`,
			);
		}
		let disposed = false;
		const { parseFrontendContract, compileProjectFrontendV1, compileProjectCheckedV1, compileProjectCheckedV2, compileProjectCheckedV3 } = loaded as {
			readonly parseFrontendContract?: (source: string) => ViruneResultValue<string>;
			readonly compileProjectCheckedV1?: (request: string) => ViruneResultValue<string>;
			readonly compileProjectCheckedV2?: (request: string) => ViruneResultValue<string>;
			readonly compileProjectCheckedV3?: (request: string) => ViruneResultValue<string>;
			readonly compileProjectFrontendV1?: (request: string) => ViruneResultValue<string>;
		};
		// Only resolve the checked transport inside this verified artifact. Older
		// stages can expose V3 solely through their serialized entry point.
		let checkedProjectReplyV3: ((request: string) => ViruneResultValue<unknown>) | undefined;
		if (typeof compileProjectCheckedV3 === 'function' && contractModules.length === 1) {
			const contract = await import(pathToFileURL(join(root, contractModules[0]!)).href) as {
				readonly compileProjectCheckedFrontendV3?: (request: string) => ViruneResultValue<unknown>;
			};
			if (typeof contract.compileProjectCheckedFrontendV3 === 'function') {
				checkedProjectReplyV3 = contract.compileProjectCheckedFrontendV3;
			}
		}
		const assertActive = () => {
			if (disposed) throw new Error('Materialized Self-host compiler has been disposed');
		};
		const openFrontendParseSession = () => {
			assertActive();
			if (typeof parseFrontendContract !== 'function') throw new Error('Self-host artifact has no frontend parser export');
			return createFrontendParseSession(artifactSha256, parseFrontendContract, assertActive);
		};
		return {
			root,
			entryModulePath,
			capability,
			compiler: {
				compile: input => compileWithProjectCompilerBoundary(candidate, input),
			},
			openFrontendParseSession,
			openCheckedProjectSession: () => {
				assertActive();
				if (typeof compileProjectCheckedV3 === 'function') {
					return createCheckedProjectSession(openFrontendParseSession(), compileProjectCheckedV3, {
						reuseUnchangedResult: true,
						reuseModuleBodies: true,
						...(checkedProjectReplyV3 ? { checkedProjectReplyV3 } : {}),
					});
				}
				if (typeof compileProjectCheckedV2 === 'function') {
					return createCheckedProjectSession(openFrontendParseSession(), compileProjectCheckedV2, {
						reuseUnchangedResult: true,
						reuseLoweringParses: true,
					});
				}
				if (typeof compileProjectCheckedV1 !== 'function') {
					throw new Error('Self-host artifact has no checked project build export');
				}
				return createCheckedProjectSession(openFrontendParseSession(), compileProjectCheckedV1, { reuseUnchangedResult: true });
			},
			openProjectFrontendSession: () => {
				assertActive();
				if (typeof compileProjectFrontendV1 !== 'function') {
					throw new Error('Self-host artifact has no prepared frontend build export');
				}
				return createProjectFrontendSession(openFrontendParseSession(), compileProjectFrontendV1);
			},
			dispose: async () => {
				if (disposed) return;
				disposed = true;
				await rm(root, { recursive: true, force: true });
			},
		};
	} catch (error) {
		await rm(root, { recursive: true, force: true });
		throw error;
	}
}

export async function executeBootstrapStagesWithArtifactLoader(
	stage0: BootstrapStageCompiler,
	input: KernelInputV1,
	temporaryRoot: string,
): Promise<BootstrapStageExecutionResult> {
	const candidates: MaterializedBootstrapStageCompiler[] = [];
	try {
		return await executeBootstrapStages(stage0, input, async artifact => {
			if (candidates.length > 0) {
				throw new Error('Bootstrap stage loader may materialize only one Stage 1 compiler');
			}
			const candidate = await materializeBootstrapStageCompiler(artifact, temporaryRoot);
			candidates.push(candidate);
			return candidate.compiler;
		});
	} finally {
		for (const candidate of candidates) await candidate.dispose();
		const remaining = await readdir(temporaryRoot).catch(() => [] as string[]);
		if (remaining.length === 0) {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	}
}
