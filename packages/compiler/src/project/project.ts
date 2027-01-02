import { EOF } from 'chevrotain';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import type * as A from '../ast/nodes.js';
import { checkModule, type SemanticModel } from '../checker/checker.js';
import { referencedTypeNames, type TypeDeclaration } from '../checker/type-declarations.js';
import { emitJavaScript, type EmitResult } from '../codegen/emitter.js';
import { DiagnosticBag, type Diagnostic } from '../diagnostics/diagnostic.js';
import { lowerToHir } from '../hir/lower.js';
import { validateFrontendComponentEmissionBoundary } from '../interop/frontend-component-emission.js';
import { validateFrontendJsxUsage } from '../interop/jsx-view-validation.js';
import { collectIdentityViewRepetitions, discoverRepetitionHostLocator, type RepetitionHostLocator, type RepetitionHostLocatorResolution } from '../interop/repetition-host-locator.js';
import { validateRepetitionHostTypeScriptUsage } from '../interop/repetition-host-usage-validation.js';
import { buildAst } from '../syntax/cst-to-ast.js';
import { attachDocumentation } from '../syntax/documentation.js';
import { FormattingSyntax } from '../syntax/formatting-syntax.js';
import { parse } from '../syntax/parser.js';
import { unsafeModifierSpanOf, type LocatedFunctionDeclaration } from '../syntax/syntax-metadata.js';
import { lex, type LexResult } from '../syntax/tokens.js';
import type { JsInteropProvider } from '../interop/types.js';
import type { FileId, SourceFile, SourceSpan } from '../source.js';
import { planGeneratedFiles, type GeneratedFile } from './generated-files.js';
import { ImportOrigins, refreshImports, rememberImports } from './import-locations.js';
import { syntaxForRecheck } from './recheck-ast.js';

export interface ViruneConfig {
	readonly languageVersion: '1.0';
	readonly platform: 'node' | 'browser' | 'neutral';
	readonly sourceDir: string;
	readonly outDir: string;
	readonly entry: string;
	readonly target: 'es2022';
	readonly sourceMap: boolean;
	readonly sourcesContent: boolean;
	readonly test?: { readonly include?: readonly string[] };
}

export interface ParsedModule {
	readonly source: SourceFile;
	readonly ast?: A.ModuleNode;
	readonly diagnostics: readonly Diagnostic[];
}

export interface BuiltModule extends ParsedModule {
	readonly semantic?: SemanticModel;
	readonly output?: EmitResult;
	readonly outputPath?: string;
}

export interface ProjectBuildStats {
	readonly parsedModules: number;
	readonly reusedParsedModules: number;
	readonly checkedModules: number;
	readonly reusedCheckedModules: number;
	readonly emittedModules: number;
	readonly reusedEmittedModules: number;
	readonly invalidatedModules: number;
}

export interface ProjectBuildResult {
	readonly root: string;
	readonly config: ViruneConfig;
	readonly modules: readonly BuiltModule[];
	readonly diagnostics: readonly Diagnostic[];
	readonly stats: ProjectBuildStats;
}

interface CachedProjectModule {
	readonly sourceHash: string;
	readonly parsed: ParsedModule;
	readonly interfaceHash: string;
	readonly buildFingerprint: string;
	readonly importDiagnostics: readonly Diagnostic[];
	readonly built: BuiltModule;
}

type DependencyFingerprint = readonly [target: string, interfaceHash: string | undefined, hasComponent: boolean | undefined] | null;

interface BuildFingerprintEvidence {
	readonly sourceHash: string;
	readonly dependencies: readonly DependencyFingerprint[] | undefined;
	readonly configFingerprint: string;
	readonly hostResolutionFingerprint: string;
	readonly hasProjectError: boolean;
	readonly nativeLinkKey: string;
	readonly buildFingerprint: string;
}

const fingerprintEvidence = new WeakMap<CachedProjectModule, BuildFingerprintEvidence>();

function dependenciesMatch(
	previous: readonly DependencyFingerprint[] | undefined,
	imports: readonly A.ImportDeclaration[] | undefined,
	resolvedImports: ReadonlyMap<A.ImportDeclaration, string>,
	interfaceHashes: ReadonlyMap<string, string>,
	moduleInterfaces: ReadonlyMap<string, ModuleInterface>,
): boolean {
	if (previous === undefined || imports === undefined) return previous === imports;
	if (previous.length !== imports.length) return false;
	// Package exports can swap targets or move an unresolved slot without changing the set of dependencies.
	for (let i = 0; i < imports.length; i++) {
		const dependency = previous[i];
		const target = resolvedImports.get(imports[i]!);
		if (target === undefined) {
			if (dependency !== null) return false;
		} else if (dependency?.[0] !== target || dependency[1] !== interfaceHashes.get(target)
			|| dependency[2] !== moduleInterfaces.get(target)?.hasComponent) return false;
	}
	return true;
}

interface Discovery {
	readonly order: readonly string[];
	readonly resolvedImports: ReadonlyMap<A.ImportDeclaration, string>;
}

// The diagnostic presentation layer copies the result but retains its module array.
const resolvedProjectImports = new WeakMap<ProjectBuildResult['modules'], ReadonlyMap<A.ImportDeclaration, string>>();

/** Use this build's actual import resolution, including type-only imports and package exports. */
export function projectImportTarget(result: ProjectBuildResult, declaration: A.ImportDeclaration): string | undefined {
	return resolvedProjectImports.get(result.modules)?.get(declaration);
}

const runtimeDependencies = new WeakMap<BuiltModule, readonly string[]>();
const repetitionSites = new WeakMap<ParsedModule, readonly A.ViewRepetition[]>();
const leafInterfaces = new WeakMap<ParsedModule, ModuleInterface>();
// Keep the exact text that was hashed, independently of the public cache entry.
// A caller can replace an entry or mutate a source object between builds.
const parsedDigests = new WeakMap<ParsedModule, { readonly text: string; readonly hash: string }>();
// Multiple loaded compiler instances may receive the same cache. The staging
// protocol is shared, but reuse evidence remains local to each compiler.
const beginBuild = Symbol.for('virune.project-cache.begin-build.v1');

// Provider handles belong to one checked interop model. Their lifetime is
// process-local and must stay out of deterministic fingerprints and output.
const interopScopeKey = Symbol.for('@virune/js-interop/checked-cache-scope/v1');
const outputPlanKey = Symbol.for('@virune/compiler/project-output-plan/v1');
const interopScopes = new WeakMap<SemanticModel['interop'], symbol | undefined>();

function interopProviderScope(provider: JsInteropProvider): symbol | undefined {
	// The token is optional private metadata, not part of the public
	// JsInteropProvider interface. A custom provider need not expose it.
	try {
		if (!Reflect.has(provider, interopScopeKey)) return undefined;
		const scope: unknown = Reflect.get(provider, interopScopeKey);
		return typeof scope === 'symbol' ? scope : undefined;
	} catch {
		return undefined;
	}
}

function sameInteropScope(semantic: SemanticModel | undefined, scope: symbol | undefined): boolean {
	return semantic === undefined || !interopScopes.has(semantic.interop) || interopScopes.get(semantic.interop) === scope;
}

/**
 * Return the exact modules that can be loaded from the supplied roots by emitted
 * Virune-to-Virune runtime imports in this ProjectBuildResult. The dependency
 * sidecar is attached to the same BuiltModule objects that own emitted output,
 * so execution checks do not need to rebuild or re-read project state.
 */
export function projectRuntimeModuleClosure(result: ProjectBuildResult, rootPaths: readonly string[]): readonly BuiltModule[] {
	const modulesByPath = new Map(result.modules.map(module => [resolve(module.source.path), module]));
	const reachable = new Set<string>();
	const visit = (path: string): void => {
		const normalized = resolve(path);
		if (reachable.has(normalized)) return;
		const module = modulesByPath.get(normalized);
		if (module === undefined) throw new Error(`Project runtime dependency ${normalized} is unavailable in this build result`);
		const dependencies = runtimeDependencies.get(module);
		if (dependencies === undefined) throw new Error(`Project runtime dependency evidence is unavailable for ${normalized}`);
		reachable.add(normalized);
		for (const dependency of dependencies) visit(dependency);
	};
	for (const rootPath of rootPaths) visit(isAbsolute(rootPath) ? rootPath : resolve(result.root, rootPath));
	return Object.freeze(result.modules.filter(module => reachable.has(resolve(module.source.path))));
}

/**
 * Reusable state for incremental project builds. The cache is intentionally
 * explicit so one-shot CLI builds remain deterministic and side-effect free.
 */
export class ProjectBuildCache {
	#entries = new Map<string, CachedProjectModule>();
	#fileIds = new Map<string, number>();
	#nextFileId = 1;
	#generation = 0;
	#committedRevision: object | undefined;
	#baseline: { host: ProjectHost; inputs: string; token: object; discovery: Discovery | undefined } | undefined;

	/** Stage all mutations, including pruning and FileId allocation, until success. */
	public [beginBuild]() {
		const generation = ++this.#generation;
		const revision = {};
		const cache = new ProjectBuildCache();
		cache.#entries = new Map(this.#entries);
		cache.#fileIds = new Map(this.#fileIds);
		cache.#nextFileId = this.#nextFileId;
		return {
			cache,
			revision,
			previousRevision: this.#committedRevision,
			baseline: this.#baseline,
			commit: (host: ProjectHost, inputs: string, token?: object, discovery?: Discovery) => {
				if (generation !== this.#generation) return false;
				this.#entries = cache.#entries;
				this.#fileIds = cache.#fileIds;
				this.#nextFileId = cache.#nextFileId;
				this.#committedRevision = revision;
				this.#baseline = token === undefined ? undefined : { host, inputs, token, discovery };
				return true;
			},
		};
	}

	public clear(): void {
		this.#generation++;
		this.#baseline = undefined;
		this.#entries.clear();
	}

	public invalidate(path?: string): void {
		if (path === undefined) this.clear();
		else {
			this.#generation++;
			this.#baseline = undefined;
			this.#entries.delete(resolve(path));
		}
	}

	public fileId(path: string): number {
		const normalized = resolve(path);
		const existing = this.#fileIds.get(normalized);
		if (existing !== undefined) return existing;
		const id = this.#nextFileId++;
		this.#fileIds.set(normalized, id);
		return id;
	}

	public get(path: string): CachedProjectModule | undefined { return this.#entries.get(resolve(path)); }
	public set(path: string, value: CachedProjectModule): void { this.#entries.set(resolve(path), value); }

	public prune(paths: ReadonlySet<string>): number {
		let removed = 0;
		for (const path of this.#entries.keys()) {
			if (paths.has(path)) continue;
			this.#entries.delete(path);
			removed++;
		}
		return removed;
	}
}

// File IDs belong to a cache, and the runtime dependency sidecar belongs to
// this compiler instance. A matching digest proves neither. Only reuse the
// exact entries of this cache's last completed build. In particular, a
// provider written before a failed emit must not make older diagnostics in
// an importer look current on the next build.
const completedBuilds = new WeakMap<ProjectBuildCache, { readonly revision: object; readonly entries: WeakSet<CachedProjectModule> }>();

function openProjectCache(cache: ProjectBuildCache | undefined, owner: ProjectBuildCache | undefined, previousRevision: object | undefined, revision: object | undefined) {
	if (cache === undefined || owner === undefined || revision === undefined) return undefined;
	const completed = completedBuilds.get(owner);
	const previous = completed?.revision === previousRevision ? completed?.entries : undefined;
	const current = new WeakSet<CachedProjectModule>();
	return {
		fileId: (path: string) => cache.fileId(path),
		get(path: string): CachedProjectModule | undefined {
			const entry = cache.get(path);
			return entry !== undefined && previous?.has(entry) && entry.parsed.source.path === path ? entry : undefined;
		},
		retain(entry: CachedProjectModule): void {
			current.add(entry);
		},
		set(path: string, entry: CachedProjectModule): void {
			cache.set(path, entry);
			current.add(entry);
		},
		prune(paths: ReadonlySet<string>): number { return cache.prune(paths); },
		publish(): void { completedBuilds.set(owner, { revision, entries: current }); },
	};
}

export interface ProjectHost {
	/** Opt in only when independent reads can safely overlap and start out of order. */
	readonly concurrentReads?: boolean;
	readFile(path: string): Promise<string>;
}

export interface BuildProjectOptions {
	/** Stable snapshot with a fresh identity. Supply previous only for a complete delta
	 * covering contents, overlays, resolution, readability and host state. Paths must
	 * be normalized absolute names as seen by readFile, including aliases. */
	readonly sourceSnapshot?: { readonly token: object; readonly previous?: object; readonly changed: readonly string[] };
	readonly onProfile?: (profile: { configMs: number; discoveryMs: number; interfacesMs: number; checkEmitMs: number; sourceReads: number; dfsVisits: number; builtInterfaces: number; reusedInterfaces: number }) => void;
	readonly write?: boolean;
	readonly additionalEntries?: readonly string[];
	readonly host?: ProjectHost;
	readonly includeConfigEntry?: boolean;
	/** Omit for one-shot builds: imports and Host resolution still run, but cache fingerprints are not computed. */
	readonly incrementalCache?: ProjectBuildCache;
	readonly jsInteropProvider?: JsInteropProvider;
}

export interface EntryPointValidationResult {
	readonly main?: A.FunctionDeclaration;
	readonly diagnostics: readonly Diagnostic[];
}

const nodeProjectHost: ProjectHost = {
	concurrentReads: true,
	readFile: path => readFile(path, 'utf8'),
};

const defaultConfig: ViruneConfig = {
	languageVersion: '1.0', platform: 'node', sourceDir: 'src', outDir: 'dist', entry: 'src/main.virune', target: 'es2022', sourceMap: true, sourcesContent: true,
};

export async function loadConfig(root: string, host: ProjectHost = nodeProjectHost): Promise<ViruneConfig> {
	let value: unknown;
	try { value = JSON.parse(await host.readFile(join(root, 'virune.json'))); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultConfig;
		throw new Error(`Invalid virune.json: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid virune.json: root value must be an object');
	const raw = value as Record<string, unknown>;
	const merged = { ...defaultConfig, ...raw } as Record<string, unknown>;
	if (merged.languageVersion !== '1.0') throw new Error('Invalid virune.json: languageVersion must be "1.0"');
	if (!['node', 'browser', 'neutral'].includes(String(merged.platform))) throw new Error('Invalid virune.json: platform must be node, browser, or neutral');
	if (merged.target !== 'es2022') throw new Error('Invalid virune.json: target must be "es2022"');
	for (const key of ['sourceDir', 'outDir', 'entry'] as const) if (typeof merged[key] !== 'string' || merged[key].length === 0) throw new Error(`Invalid virune.json: ${key} must be a non-empty string`);
	for (const key of ['sourceMap', 'sourcesContent'] as const) if (typeof merged[key] !== 'boolean') throw new Error(`Invalid virune.json: ${key} must be boolean`);
	return merged as unknown as ViruneConfig;
}

export function parseSource(source: SourceFile): ParsedModule {
	return parseLexedSource(source, lex(source.text));
}

interface FormattingParseResult extends ParsedModule {
	readonly lexed: LexResult;
	readonly syntax: FormattingSyntax;
}

/** Retain grouping information for formatting without changing the compiler AST. */
export function parseSourceForFormatting(source: SourceFile): FormattingParseResult {
	const lexed = lex(source.text);
	const syntax = new FormattingSyntax(lexed.tokens, lexed.comments);
	const parsed = parseLexedSource(source, lexed, lexed.comments.length === 0 ? undefined : syntax);
	return { ...parsed, lexed, syntax };
}

function parseLexedSource(source: SourceFile, lexed: LexResult, formatting?: FormattingSyntax): ParsedModule {
	const diagnostics = new DiagnosticBag();
	for (const error of lexed.errors) diagnostics.error('L0001', error.message, spanAt(source.id, error.offset, error.length, error.line ?? 1, error.column ?? 1));
	const parsed = parse(lexed.tokens);
	for (const error of parsed.errors) {
		const token = error.token;
		if (token.tokenType === EOF) {
			const offset = source.text.length;
			const column = offset === 0 ? 1 : columnAt(source.text, offset);
			diagnostics.error('L0002', error.message, spanAt(source.id, offset, 0, lineAt(source.text, offset), column));
			continue;
		}
		const offset = finitePosition(token.startOffset, source.text.length);
		const endOffset = Math.min(source.text.length, Math.max(offset, finitePosition(token.endOffset, offset)));
		const line = finitePosition(token.startLine, lineAt(source.text, offset));
		const column = finitePosition(token.startColumn, columnAt(source.text, offset));
		diagnostics.error('L0002', error.message, spanAt(source.id, offset, endOffset - offset, line, column));
	}
	if (diagnostics.hasErrors) return { source, diagnostics: diagnostics.items };
	try {
		const ast = attachDocumentation(buildAst(source.id, parsed.cst, formatting), source, lexed.comments, lexed.tokens, diagnostics);
		return { source, ast, diagnostics: diagnostics.items };
	}
	catch (error) { diagnostics.error('L9001', `AST construction failed: ${error instanceof Error ? error.message : String(error)}`, spanAt(source.id, 0, 1, 1, 1)); return { source, diagnostics: diagnostics.items }; }
}

// DiagnosticBag limits the number of messages it retains. A later
// project error still invalidates that source's output and cached result.
class ProjectDiagnostics extends DiagnosticBag {
	public readonly errorSources = new Set<FileId>();

	public override add(diagnostic: Diagnostic): void {
		if (diagnostic.severity === 'error') this.errorSources.add(diagnostic.span.fileId);
		super.add(diagnostic);
	}
}

export async function buildProject(rootDirectory: string, options?: BuildProjectOptions): Promise<ProjectBuildResult>;
export async function buildProject(rootDirectory: string, write?: boolean, additionalEntries?: readonly string[]): Promise<ProjectBuildResult>;
export async function buildProject(
	rootDirectory: string,
	optionsOrWrite: BuildProjectOptions | boolean = true,
	legacyAdditionalEntries: readonly string[] = [],
): Promise<ProjectBuildResult> {
	const options: BuildProjectOptions = typeof optionsOrWrite === 'boolean'
		? { write: optionsOrWrite, additionalEntries: legacyAdditionalEntries }
		: optionsOrWrite;
	const write = options.write ?? true;
	const started = performance.now();
	const additionalEntries = [...options.additionalEntries ?? []];
	const host = options.host ?? nodeProjectHost;
	const includeConfigEntry = options.includeConfigEntry ?? true;
	const root = resolve(rootDirectory);
	const projectDiagnostics = new ProjectDiagnostics();
	const transaction = options.incrementalCache?.[beginBuild]();
	const cache = openProjectCache(transaction?.cache, options.incrementalCache, transaction?.previousRevision, transaction?.revision);
	const snapshot = options.sourceSnapshot;
	const changed = snapshot && new Set(snapshot.changed);
	const jsInteropProvider = options.jsInteropProvider;
	const providerScope = cache === undefined || jsInteropProvider === undefined ? undefined : interopProviderScope(jsInteropProvider);
	const mutableStats = { parsedModules: 0, reusedParsedModules: 0, checkedModules: 0, reusedCheckedModules: 0, emittedModules: 0, reusedEmittedModules: 0, invalidatedModules: 0 };
	let config: ViruneConfig;
	try { config = await loadConfig(root, host); }
	catch (error) {
		config = defaultConfig;
		projectDiagnostics.error('L5002', error instanceof Error ? error.message : String(error), spanAt(0, 0, 1, 1, 1));
		return { root, config, modules: [], diagnostics: projectDiagnostics.items, stats: mutableStats };
	}
	const configured = performance.now();
	const entry = resolve(root, config.entry);
	const inputs = snapshot ? JSON.stringify([root, config, includeConfigEntry, additionalEntries]) : '';
	const baseline = transaction?.baseline;
	const canSkip = baseline !== undefined && baseline.host === host && baseline.inputs === inputs
		&& snapshot?.previous === baseline.token && snapshot.token !== baseline.token
		&& snapshot.changed.every(path => isAbsolute(path) && resolve(path) === path);
	const verifiedSource = (path: string) => {
		const cached = cache?.get(path);
		const prior = cached === undefined ? undefined : parsedDigests.get(cached.parsed);
		// A complete snapshot permits skipping I/O only for the exact trusted source.
		return cached !== undefined && prior !== undefined && cached.sourceHash === prior.hash
			&& cached.parsed.source.text === prior.text ? prior : undefined;
	};
	const reusableSource = (path: string) => canSkip && !changed?.has(path) ? verifiedSource(path) : undefined;
	let sourceReads = 0;
	let readFailed = false;
	const readSource = async (path: string) => {
		const prior = reusableSource(path);
		if (prior !== undefined) return { text: prior.text };
		sourceReads++;
		try { return { text: await host.readFile(path) }; }
		catch (error) { return { error }; }
	};
	// Reserve one of eight slots for DFS demand (including package resolution).
	// Consume once at the first visit, even if reached through an earlier sibling.
	const pending = new Map<string, ReturnType<typeof readSource>>();
	const parsedByPath = new Map<string, ParsedModule>();
	const sourceHashes = new Map<string, string>();
	const interfaceHashes = new Map<string, string>();
	// A reused parse proves exact source identity, including trivia and positions.
	// Imported declaration diagnostics can refer to providers whose interface hashes ignore spans.
	const origins = cache === undefined ? undefined : new ImportOrigins();
	const unchangedDiagnosticSources = new Set<FileId>([0]);
	let nextFileId = 1;
	let dfsVisits = 0;
	let discoveryEligible = true;
	const reuseParse = (path: string, cached: CachedProjectModule) => {
		const { parsed } = cached;
		parsedByPath.set(path, parsed);
		sourceHashes.set(path, cached.sourceHash);
		mutableStats.reusedParsedModules++;
		unchangedDiagnosticSources.add(parsed.source.id);
		if (cached.interfaceHash && parsed.ast && hasLocalInterface(parsed.ast)) {
			interfaceHashes.set(path, cached.interfaceHash);
		}
		return parsed;
	};
	const prepare = (normalized: string, source: { text: string }) => {
		const text = source.text;
		const cached = cache?.get(normalized);
		const prior = cached === undefined ? undefined : parsedDigests.get(cached.parsed);
		const sameText = prior !== undefined && prior.text === text;
		const sourceHash = cache === undefined ? undefined : sameText ? prior.hash : contentHash(text);
		// ProjectHost can supply an editor buffer with an unpaired surrogate.
		// Encoding it for the digest replaces it with U+FFFD. Compare the
		// original text before reusing the parse or any facts derived from it.
		// An AST construction exception can be transient even for identical
		// text. Retry it without discarding ordinary lexer or parser diagnostics.
		if (sameText && cached !== undefined && cached.sourceHash === sourceHash && cached.parsed.source.path === normalized && cached.parsed.source.text === prior.text
			&& (cached.parsed.ast !== undefined || !cached.parsed.diagnostics.some(item => item.code === 'L9001'))) {
			return reuseParse(normalized, cached);
		}
		const parsed = parseSource({ id: cache?.fileId(normalized) ?? nextFileId++, path: normalized, text });
		if (sourceHash !== undefined) parsedDigests.set(parsed, { text, hash: sourceHash });
		mutableStats.parsedModules++;
		if (sourceHash !== undefined) sourceHashes.set(normalized, sourceHash);
		parsedByPath.set(normalized, parsed);
		return parsed;
	};

	const validate = (path: string, ast: A.ModuleNode, diagnostics: DiagnosticBag) => {
		validateModulePolicy(root, config, path, ast, diagnostics);
		validateSignatureVisibility(ast, diagnostics);
	};
	const reuseDiscovery = async (): Promise<Discovery | undefined> => {
		if (!baseline?.discovery || !cache || !snapshot || snapshot.changed.length > 1) return;
		const previous = baseline.discovery;
		const path = snapshot.changed[0];
		// Every graph node must still belong to this compiler's last completed
		// generation and have the original exact source; otherwise run DFS.
		if (previous.order.some(item => verifiedSource(item) === undefined)) return;
		if (path === undefined) return previous;
		const before = cache.get(path)?.parsed.ast;
		if (!before || !previous.order.includes(path)) return;

		// Leave the demand read (even a rejection) for DFS on a miss. A prepared
		// parse is already counted, but diagnostics belong at its DFS position.
		const demand = readSource(path);
		pending.set(path, demand);
		const source = await demand;
		if ('error' in source) return;
		const parsed = prepare(path, source);
		const ast = parsed.ast;
		if (!ast || parsed.diagnostics.length || ast.imports.length !== before.imports.length) return;
		if (ast.imports.some((item, index) => item.sourceKind !== before.imports[index]!.sourceKind
			|| item.source !== before.imports[index]!.source)) return;
		const diagnostics = new DiagnosticBag();
		validate(path, ast, diagnostics);
		if (diagnostics.items.length) return;
		if (ast === before || !ast.imports.length) return previous;
		const targets = new Map(previous.resolvedImports);
		for (const [index, declaration] of ast.imports.entries()) {
			const old = before.imports[index]!;
			targets.set(declaration, previous.resolvedImports.get(old)!);
			targets.delete(old);
		}
		return { order: previous.order, resolvedImports: targets };
	};

	const visiting = new Set<string>();
	const visited = new Set<string>();
	const dfsOrder: string[] = [];
	const dfsImports = new Map<A.ImportDeclaration, string>();
	const visit = async (path: string, fromImport?: A.ImportDeclaration): Promise<void> => {
		const normalized = resolve(path);
		if (visiting.has(normalized)) {
			projectDiagnostics.error('L4002', `Module cycle detected at ${normalized}`, fromImport?.span ?? spanAt(0, 0, 1, 1, 1)); return;
		}
		if (visited.has(normalized)) return;
		dfsVisits++;
		visiting.add(normalized);
		const source = await (pending.get(normalized) ?? readSource(normalized));
		pending.delete(normalized);
		if ('error' in source) {
			readFailed = true;
			const { error } = source;
			projectDiagnostics.error('L5001', `Cannot read module ${normalized}: ${error instanceof Error ? error.message : String(error)}`, fromImport?.span ?? spanAt(0, 0, 1, 1, 1));
			visiting.delete(normalized);
			return;
		}
		const parsed = parsedByPath.get(normalized) ?? prepare(normalized, source);
		if (!parsed.ast || parsed.diagnostics.length) discoveryEligible = false;
		if (parsed.ast !== undefined) {
			validate(normalized, parsed.ast, projectDiagnostics);
			const imports = parsed.ast.imports;
			let lookahead = 0;
			for (const [index, declaration] of imports.entries()) {
				if (declaration.sourceKind !== 'virune' || !declaration.source.startsWith('.')) discoveryEligible = false;
				if (declaration.sourceKind === 'javascript') continue;
				if (host.concurrentReads) {
					lookahead = Math.max(index, lookahead);
					while (lookahead < imports.length && pending.size < 7) {
						const sibling = imports[lookahead++]!;
						if (sibling.sourceKind === 'javascript' || !sibling.source.startsWith('.')) continue;
						const path = relativeImport(normalized, sibling.source);
						if (!path || visited.has(path) || visiting.has(path) || pending.has(path)) continue;
						if (reusableSource(path)) continue;
						pending.set(path, readSource(path));
					}
				}
				const dependency = declaration.source.startsWith('.') ? relativeImport(normalized, declaration.source)
					: await resolvePackageImport(root, declaration.source, host);
				if (dependency === undefined) projectDiagnostics.error('L4003', `Cannot resolve import ${declaration.source}`, declaration.span);
				else { dfsImports.set(declaration, dependency); await visit(dependency, declaration); }
			}
		}
		visiting.delete(normalized); visited.add(normalized); dfsOrder.push(normalized);
	};
	const reused = canSkip ? await reuseDiscovery() : undefined;
	if (reused) {
		for (const path of reused.order) {
			if (parsedByPath.has(path)) continue;
			reuseParse(path, cache!.get(path)!);
		}
	} else {
		if (includeConfigEntry) await visit(entry);
		for (const additionalEntry of additionalEntries) await visit(isAbsolute(additionalEntry) ? additionalEntry : resolve(root, additionalEntry));
	}
	const { order, resolvedImports } = reused ?? { order: dfsOrder, resolvedImports: dfsImports };
	const discovery = discoveryEligible && !projectDiagnostics.items.length ? { order, resolvedImports } : undefined;
	const discovered = performance.now();
	const repetitionHostLocator = discoverRepetitionHostLocator(
		order.flatMap(path => {
			const ast = parsedByPath.get(path)?.ast;
			return ast === undefined || modulePackageScope(root, path) !== 'project' ? [] : [{ path, ast }];
		}),
	);
	const sourceRoot = resolve(root, config.sourceDir);
	const { moduleInterfaces, reusedInterfaces, nativeLinks } = buildModuleInterfaces(root, sourceRoot, order, parsedByPath, resolvedImports, projectDiagnostics,
		cache === undefined ? undefined : leafInterfaces);
	const internalSignatures = createInternalSignatureResolver(root, moduleInterfaces);
	let repetitionHostFingerprint: string | undefined;
	let configFingerprint: string | undefined;
	if (cache !== undefined) {
		repetitionHostFingerprint = fingerprintRepetitionHostResolution(repetitionHostLocator);
		const reexportTypes = new WeakMap<ExportEntry, string>();
		for (const path of order) {
			if (interfaceHashes.has(path)) continue;
			interfaceHashes.set(path, moduleInterfaceHash(path, moduleInterfaces.get(path), internalSignatures, reexportTypes));
		}
		configFingerprint = contentHash(JSON.stringify({ root, config, jsInterop: jsInteropProvider === undefined ? null : { id: jsInteropProvider.id, version: jsInteropProvider.version, generation: jsInteropProvider.generation } }));
	}

	const interfaced = performance.now();
	const builtByPath = new Map<string, BuiltModule>();
	let cloneId = -1;
	for (const path of order) {
		const parsed = parsedByPath.get(path)!;
		const hasProjectError = projectDiagnostics.errorSources.has(parsed.source.id);
		const hasComponent = moduleInterfaces.get(path)?.hasComponent === true;
		// Repetition sites belong to the parse. The project-wide Host locator
		// and its fingerprint still come from the current build.
		const identityRepetitions = repetitionSites.get(parsed) ?? (parsed.ast === undefined ? [] : collectIdentityViewRepetitions(parsed.ast));
		const links = nativeLinks.get(path);
		let cached = cache?.get(path);
		let evidence: BuildFingerprintEvidence | undefined;
		if (cache !== undefined) {
			const sourceHash = sourceHashes.get(path)!;
			const hostResolutionFingerprint = identityRepetitions.length === 0 ? '' : repetitionHostFingerprint!;
			// Providers can gain consumers without changing source. A re-export
			// can also cross a package boundary without changing its signature.
			const nativeLinkKey = links === undefined ? '' : JSON.stringify([[...links.imports].sort(), [...links.exports].sort()]);
			const previous = cached?.parsed === parsed ? fingerprintEvidence.get(cached) : undefined;
			if (previous !== undefined && previous.sourceHash === sourceHash && previous.configFingerprint === configFingerprint
				&& previous.hostResolutionFingerprint === hostResolutionFingerprint && previous.hasProjectError === hasProjectError
				&& previous.nativeLinkKey === nativeLinkKey
				&& dependenciesMatch(previous.dependencies, parsed.ast?.imports, resolvedImports, interfaceHashes, moduleInterfaces)) {
				evidence = previous;
			} else {
				const dependencies = parsed.ast?.imports.map((declaration): DependencyFingerprint => {
					const target = resolvedImports.get(declaration);
					return target === undefined ? null : [target, interfaceHashes.get(target), moduleInterfaces.get(target)?.hasComponent];
				});
				// A change in traversal order can move a cycle error between unchanged sources.
				const buildFingerprint = contentHash(JSON.stringify([sourceHash, dependencies, configFingerprint, hostResolutionFingerprint, hasProjectError, nativeLinkKey]));
				evidence = { sourceHash, dependencies, configFingerprint: configFingerprint!, hostResolutionFingerprint, hasProjectError, nativeLinkKey, buildFingerprint };
			}
		}
		let reusable = cached !== undefined && cached.parsed === parsed && evidence !== undefined
			&& cached.buildFingerprint === evidence.buildFingerprint
			&& cached.built.source === parsed.source && runtimeDependencies.has(cached.built)
			&& cached.built.diagnostics.every(diagnostic => diagnosticSourcesUnchanged(diagnostic, unchangedDiagnosticSources))
			&& sameInteropScope(cached.built.semantic, providerScope)
			&& cached.importDiagnostics.every(diagnostic => diagnosticSourcesUnchanged(diagnostic, unchangedDiagnosticSources));
		if (reusable && cached !== undefined && origins !== undefined) {
			const hasImportDiagnostics = cached.importDiagnostics.length > 0;
			const current = refreshImports(cached.built, origins.sources, unchangedDiagnosticSources, (initialId, paths) => {
				if (parsed.ast === undefined || hasImportDiagnostics) return undefined;
				const diagnostics = new DiagnosticBag();
				const ast = parsed.ast;
				const module = paths === undefined ? ast : { ...ast, imports: ast.imports.filter(item => {
					const dependency = resolvedImports.get(item);
					return dependency !== undefined && paths.has(dependency);
				}) };
				const model = buildImportModel(root, path, module, resolvedImports, moduleInterfaces, internalSignatures, diagnostics, initialId, origins);
				return diagnostics.items.length === 0 ? model.importedDeclarations : undefined;
			});
			if (current === undefined) reusable = false;
			else if (current !== cached.built) {
				runtimeDependencies.set(current, runtimeDependencies.get(cached.built)!);
				cached = { ...cached, built: current };
				if (evidence !== undefined) fingerprintEvidence.set(cached, evidence);
				cache?.set(path, cached);
			}
		}
		if (reusable && cached !== undefined) {
			origins?.record(parsed, cached.built);
			builtByPath.set(path, cached.built);
			for (const diagnostic of cached.importDiagnostics) projectDiagnostics.add(diagnostic);
			if (cached.built.semantic !== undefined) mutableStats.reusedCheckedModules++;
			if (cached.built.output !== undefined) mutableStats.reusedEmittedModules++;
			cache?.retain(cached);
			continue;
		}
		let built: BuiltModule;
		const importDiagnostics = new DiagnosticBag();
		let moduleRuntimeDependencies: readonly string[] = Object.freeze([]);
		if (parsed.ast === undefined || parsed.diagnostics.some(item => item.severity === 'error')) {
			built = parsed;
		} else {
			const ast = cached?.parsed === parsed ? syntaxForRecheck(parsed.ast) : parsed.ast;
			const importModel = buildImportModel(root, path, ast, resolvedImports, moduleInterfaces, internalSignatures, importDiagnostics, cloneId, origins);
			for (const diagnostic of importDiagnostics.items) projectDiagnostics.add(diagnostic);
			cloneId = importModel.nextId;
			const { signatureOnly, typeOnlyNodeIds, signatureDependencyNodeIds, signatureTypeBindings, importedDeclarations, emissionImports } = importModel;
			moduleRuntimeDependencies = importModel.runtimeDependencies;
			const synthetic: A.ModuleNode = { ...ast, imports: ast.imports.filter(item => item.sourceKind === 'javascript'), declarations: [...importedDeclarations, ...ast.declarations] };
			const semantic = checkModule(synthetic, { signatureOnlyNodeIds: signatureOnly, typeOnlyNodeIds, signatureDependencyNodeIds, signatureTypeBindings, platform: config.platform, moduleId: moduleIdentity(root, path), containingFile: path, ...(jsInteropProvider === undefined ? {} : { jsInteropProvider }) });
			if (cache !== undefined && (hasComponent || identityRepetitions.length > 0 || synthetic.imports.length > 0)) {
				interopScopes.set(semantic.interop, providerScope);
			}
			mutableStats.checkedModules++;
			const inSourceDirectory = isWithin(sourceRoot, path);
			if (!semantic.diagnostics.hasErrors && hasComponent && inSourceDirectory) {
				validateFrontendComponentEmissionBoundary(ast, semantic, semantic.diagnostics);
			}
			if (!semantic.diagnostics.hasErrors && identityRepetitions.length > 0 && inSourceDirectory && repetitionHostLocator.status !== 'ready') {
				const message = repetitionHostLocator.status === 'none'
					? 'Identity-bearing View repetition requires exactly one project @repetitionHost locator'
					: 'Identity-bearing View repetition cannot emit while the project @repetitionHost locator is ambiguous';
				for (const repetition of identityRepetitions) semantic.diagnostics.error('L2135', message, repetition.span);
			}
			const repetitionHostValidation = identityRepetitions.length > 0 && inSourceDirectory && repetitionHostLocator.status === 'ready'
				? {
					moduleSpecifier: rebaseRepetitionHostModuleSpecifierForValidation(repetitionHostLocator.locator, path),
					exportName: repetitionHostLocator.locator.exportName,
				}
				: undefined;
			if (!semantic.diagnostics.hasErrors && repetitionHostValidation !== undefined) {
				const accepted = validateRepetitionHostTypeScriptUsage({
					containingFile: path,
					platform: config.platform,
					...repetitionHostValidation,
					...(jsInteropProvider === undefined ? {} : { jsInteropProvider }),
				});
				if (!accepted) {
					for (const repetition of identityRepetitions) semantic.diagnostics.error('L2136', 'TypeScript whole-usage validation rejected the project @repetitionHost export', repetition.span);
				}
			}
			if (!semantic.diagnostics.hasErrors) {
				validateFrontendJsxUsage(ast, semantic, {
					containingFile: path,
					platform: config.platform,
					...(jsInteropProvider === undefined ? {} : { jsInteropProvider }),
					...(repetitionHostValidation === undefined ? {} : { repetitionHost: repetitionHostValidation }),
				});
			}
			if (origins !== undefined) rememberImports(semantic, importedDeclarations, origins.sources);
			const diagnostics = [...parsed.diagnostics, ...semantic.diagnostics.items];
			let output: EmitResult | undefined; let outputPath: string | undefined;
			if (!hasProjectError && !importDiagnostics.hasErrors && !diagnostics.some(item => item.severity === 'error') && inSourceDirectory) {
				const relativePath = relative(sourceRoot, path);
				outputPath = resolve(root, config.outDir, relativePath.replace(/\.virune$/u, hasComponent ? '.jsx' : '.js'));
				const emissionModule: A.ModuleNode = { ...ast, imports: emissionImports };
				const repetitionHost = identityRepetitions.length > 0 && repetitionHostLocator.status === 'ready'
					? { moduleSpecifier: rebaseRepetitionHostModuleSpecifier(repetitionHostLocator.locator, outputPath, root, config), exportName: repetitionHostLocator.locator.exportName }
					: undefined;
				output = emitJavaScript(lowerToHir(emissionModule, semantic), parsed.source, outputPath, {
					sourceMap: config.sourceMap,
					sourcesContent: config.sourcesContent,
					sourcePath: relative(root, path).replaceAll('\\', '/'),
					...(repetitionHost === undefined ? {} : { repetitionHost }),
					...(links === undefined ? {} : { nativeLinks: links }),
				});
				mutableStats.emittedModules++;
			}
			built = { ...parsed, ast, semantic, ...(output === undefined ? {} : { output }), ...(outputPath === undefined ? {} : { outputPath }), diagnostics };
		}
		runtimeDependencies.set(built, moduleRuntimeDependencies);
		origins?.record(parsed, built);
		builtByPath.set(path, built);
		if (cache !== undefined && evidence !== undefined) {
			repetitionSites.set(parsed, identityRepetitions);
			const entry = { sourceHash: evidence.sourceHash, parsed, interfaceHash: interfaceHashes.get(path) ?? '', buildFingerprint: evidence.buildFingerprint, importDiagnostics: importDiagnostics.items, built };
			// A diagnostic source change can require a new entry even when its fingerprint is unchanged.
			fingerprintEvidence.set(entry, evidence);
			cache.set(path, entry);
		}
	}
	const modules = order.map(path => builtByPath.get(path) ?? parsedByPath.get(path)!).filter((item): item is BuiltModule => item !== undefined);
	const diagnostics = [...projectDiagnostics.items, ...modules.flatMap(item => item.diagnostics)];
	if (write) {
		const outputs = await planProjectOutputs({ root, modules, config });
		if (outputs.diagnostics.length) diagnostics.push(...outputs.diagnostics);
		else await outputs.write();
	}
	mutableStats.invalidatedModules = cache?.prune(new Set(order)) ?? 0;
	options.onProfile?.({ configMs: configured - started, discoveryMs: discovered - configured,
		interfacesMs: interfaced - discovered, checkEmitMs: performance.now() - interfaced, sourceReads, dfsVisits,
		builtInterfaces: moduleInterfaces.size - reusedInterfaces, reusedInterfaces });
	if (transaction?.commit(host, inputs, readFailed ? undefined : snapshot?.token, discovery)) cache?.publish();
	resolvedProjectImports.set(modules, resolvedImports);
	const result: ProjectBuildResult = { root, config, modules, diagnostics, stats: mutableStats };
	if ((options as BuildProjectOptions & { readonly [outputPlanKey]?: boolean })[outputPlanKey]) {
		Object.defineProperty(result, outputPlanKey, { value: () => planProjectOutputs(result) });
	}
	return result;
}

Object.defineProperty(buildProject, outputPlanKey, { value: true });

function diagnosticSourcesUnchanged(diagnostic: Diagnostic, sources: ReadonlySet<FileId>): boolean {
	return sources.has(diagnostic.span.fileId)
		&& !(diagnostic.related?.some(item => !sources.has(item.span.fileId)) ?? false)
		&& !(diagnostic.fixes?.some(item => item.span !== undefined && !sources.has(item.span.fileId)) ?? false);
}

function contentHash(value: string): string {
	return createHash('sha256').update(value).digest('hex');
}

function fingerprintRepetitionHostResolution(resolution: RepetitionHostLocatorResolution): string {
	if (resolution.status === 'none') return contentHash('none');
	// Escape lone surrogates before UTF-8 hashing. Encoding fields together
	// also keeps embedded separators distinct from the locator boundaries.
	const locatorKey = (locator: RepetitionHostLocator) => JSON.stringify([locator.declarationFile, locator.module, locator.exportName, locator.protocolVersion]);
	if (resolution.status === 'ready') return contentHash(`ready\u0000${locatorKey(resolution.locator)}`);
	return contentHash(`ambiguous\u0000${resolution.locators.map(locatorKey).sort().join('\u0001')}`);
}

function rebaseRepetitionHostModuleSpecifier(locator: RepetitionHostLocator, outputPath: string, root: string, config: ViruneConfig): string {
	if (!locator.module.startsWith('.')) return locator.module;
	const absoluteTarget = resolve(dirname(locator.declarationFile), locator.module);
	const sourceRoot = resolve(root, config.sourceDir);
	const emittedTarget = isWithin(sourceRoot, absoluteTarget)
		? resolve(root, config.outDir, relative(sourceRoot, absoluteTarget))
		: absoluteTarget;
	const rebased = relative(dirname(outputPath), emittedTarget).replaceAll('\\', '/');
	return rebased.startsWith('.') ? rebased : `./${rebased}`;
}

function rebaseRepetitionHostModuleSpecifierForValidation(locator: RepetitionHostLocator, containingFile: string): string {
	if (!locator.module.startsWith('.')) return locator.module;
	const absoluteTarget = resolve(dirname(locator.declarationFile), locator.module);
	const rebased = relative(dirname(containingFile), absoluteTarget).replaceAll('\\', '/');
	return rebased.startsWith('.') ? rebased : `./${rebased}`;
}

function hasLocalInterface(module: A.ModuleNode): boolean {
	// The hash below follows provider declarations for re-exports and
	// internal function signatures. Inspect the syntax, since a missing
	// provider can make a re-export disappear from the resolved table.
	return !module.imports.some(item => item.public)
		&& !module.declarations.some(item => item.kind === 'FunctionDeclaration' && item.internal === true);
}

// Interface fingerprints are part of the incremental build identity.
// Order both the export names and the fields of each signature by code unit.
function compareEntryNames([left]: [string, unknown], [right]: [string, unknown]): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function moduleInterfaceHash(path: string, moduleInterface: ModuleInterface | undefined, resolveSignature: InternalSignatureResolver, reexportTypes: WeakMap<ExportEntry, string>): string {
	if (moduleInterface === undefined) return contentHash('missing');
	const entries = [...moduleInterface.exports.entries()]
		.sort(compareEntryNames)
		.map(([name, entry]) => {
			const signature = { name, visibility: entry.visibility, originPath: entry.originPath, declaration: canonicalAst(publicSignatureAst(entry.declaration)) };
			if (entry.visibility === 'public' && entry.originPath !== path) {
				let types = reexportTypes.get(entry);
				if (types === undefined) {
					const roots = new Set<string>();
					addSignatureTypeRoots(roots, entry.declaration);
					const closure = collectTypeClosure(entry.originModule, roots);
					types = contentHash(JSON.stringify([...closure].map(([name, declaration]) => [name, canonicalAst(publicSignatureAst(declaration))])));
					reexportTypes.set(entry, types);
				}
				return { ...signature, types, typeOnly: entry.typeOnly };
			}
			if (entry.visibility !== 'internal' || entry.declaration.kind !== 'FunctionDeclaration') return signature;
			const resolved = resolveSignature(entry);
			return {
				...signature,
				references: [...resolved.references],
				types: [...resolved.types].map(([id, type]) => [id, canonicalAst(publicSignatureAst(type.declaration)), [...type.references]]),
				unavailable: resolved.unavailable,
			};
		});
	const hidden = localSignatureTypes(path, moduleInterface);
	return contentHash(JSON.stringify([entries, hidden]));
}

// Importing a newtype also clones its private representation. Collect the
// reached local types once per module, including through private aliases.
// Re-exports and internal function signatures have their own resolution above.
function localSignatureTypes(path: string, moduleInterface: ModuleInterface): readonly unknown[] {
	const local = [...moduleInterface.exports.values()].filter(entry => entry.originPath === path);
	const module = local[0]?.originModule;
	if (module === undefined || !module.declarations.some(declaration =>
		isTypeDeclaration(declaration) && moduleInterface.exports.get(declaration.name)?.declaration !== declaration)) return [];

	const roots = new Set<string>();
	for (const { declaration, visibility } of local) {
		if (visibility === 'internal' && declaration.kind === 'FunctionDeclaration') continue;
		addSignatureTypeRoots(roots, declaration);
	}
	return [...collectTypeClosure(module, roots)]
		.filter(([name, declaration]) => moduleInterface.exports.get(name)?.declaration !== declaration)
		.map(([name, declaration]) => [name, canonicalAst(publicSignatureAst(declaration))]);
}

function publicSignatureAst(declaration: A.Declaration): unknown {
	switch (declaration.kind) {
		case 'FunctionDeclaration': {
			// The complete source range follows the implementation, not the interface.
			const { body: _body, expressionBody: _expressionBody, expressionBodySpan: _expressionBodySpan, attributes, ...signature } = declaration as LocatedFunctionDeclaration;
			return attributes.some(attribute => attribute.name === 'jsExport') ? { ...signature, jsExport: true } : signature;
		}
		case 'ComponentDeclaration': {
			const { body: _body, attributes: _attributes, ...signature } = declaration;
			return signature;
		}
		case 'TopLevelLetDeclaration': {
			const { value: _value, attributes: _attributes, ...signature } = declaration;
			return signature;
		}
		case 'RecordDeclaration':
		case 'NewtypeDeclaration':
			return declaration;
		default: {
			const { attributes: _attributes, ...signature } = declaration;
			return signature;
		}
	}
}

function canonicalAst(value: unknown): unknown {
	// A referenced private declaration can still contain an invalid attribute.
	// Hash its literal without letting JSON serialization replace diagnostics.
	if (typeof value === 'bigint') return { bigint: value.toString() };
	if (Array.isArray(value)) return value.map(canonicalAst);
	if (value === null || typeof value !== 'object') return value;
	const result: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value as Record<string, unknown>).sort(compareEntryNames)) {
		if (['id', 'span', 'documentation', 'symbolId', 'inferredTypeId', 'resolvedTypeId'].includes(key)) continue;
		result[key] = canonicalAst(child);
	}
	return result;
}

/** Check destinations before the driver copies any runtime assets. */
async function planProjectOutputs({ root, modules, config }: Pick<ProjectBuildResult, 'root' | 'modules' | 'config'>) {
	const files: Array<GeneratedFile & { source: SourceFile }> = [];
	for (const { source, outputPath, output } of modules) {
		if (outputPath === undefined || output === undefined) continue;
		files.push({ source, sourcePath: source.path, path: outputPath, text: output.code });
		if (config.sourceMap) files.push({ source, sourcePath: source.path, path: outputPath + '.map', text: output.map });
	}
	const sourceRoot = resolve(root, config.sourceDir);
	const outputRoot = resolve(root, config.outDir);
	const inPlace = relative(sourceRoot, outputRoot) === '';
	const parent = !inPlace && isWithin(outputRoot, sourceRoot);
	const plan = await planGeneratedFiles(root, files, file => inPlace || (parent && isWithin(sourceRoot, file.path)));
	const diagnostics: Diagnostic[] = plan.conflicts.map(({ source, path }) => ({
		code: 'L4022', severity: 'error', span: spanAt(source.id, 0, 0, 1, 1),
		message: `Cannot overwrite ${relative(root, path)} inside the source directory`,
		help: 'Choose a separate outDir or move the existing file before rebuilding.',
	}));
	return { diagnostics, write: plan.write };
}

/**
 * Validate the executable entry point without making library builds depend on
 * the presence of `main`. The CLI invokes this only for `virune run`.
 */
export function validateEntryPoint(module: BuiltModule): EntryPointValidationResult {
	const diagnostics = new DiagnosticBag();
	const moduleSpan = module.ast?.span ?? spanAt(module.source.id, 0, 1, 1, 1);
	if (module.ast === undefined || module.semantic === undefined) {
		diagnostics.error('L5010', 'Entry module could not be analyzed', moduleSpan);
		return { diagnostics: diagnostics.items };
	}

	const namedMain = module.ast.declarations.find(declaration => 'name' in declaration && declaration.name === 'main');
	if (namedMain === undefined || namedMain.kind !== 'FunctionDeclaration') {
		diagnostics.error('L5011', 'Entry module must declare pub fn main', namedMain?.span ?? moduleSpan);
		return { diagnostics: diagnostics.items };
	}
	if (!namedMain.public) diagnostics.error('L5012', 'Entry function main must be public', namedMain.span);
	if (namedMain.typeParameters.length > 0) diagnostics.error('L5013', 'Entry function main cannot be generic', namedMain.span);

	if (namedMain.parameters.length > 1) {
		diagnostics.error('L5014', 'Entry function main accepts zero parameters or one List<String> parameter', namedMain.span);
	} else if (namedMain.parameters.length === 1) {
		const parameter = namedMain.parameters[0]!;
		const typeId = parameter.type.resolvedTypeId;
		const type = typeId === undefined ? undefined : module.semantic.arena.get(typeId);
		const valid = type?.kind === 'list' && module.semantic.arena.equals(type.element, module.semantic.arena.string);
		if (!valid) diagnostics.error('L5015', 'Entry function main parameter must be List<String>', parameter.span);
	}

	const returnTypeId = namedMain.inferredTypeId;
	const returnType = returnTypeId === undefined ? undefined : module.semantic.arena.get(returnTypeId);
	const validReturn = returnTypeId !== undefined && (
		module.semantic.arena.equals(returnTypeId, module.semantic.arena.unit)
		|| (returnType?.kind === 'result' && module.semantic.arena.equals(returnType.value, module.semantic.arena.unit))
	);
	if (!validReturn) diagnostics.error('L5016', 'Entry function main must return Unit or Result<Unit, E>', namedMain.returnType?.span ?? namedMain.span);

	return diagnostics.hasErrors ? { diagnostics: diagnostics.items } : { main: namedMain, diagnostics: diagnostics.items };
}

function relativeImport(importer: string, specifier: string): string | undefined {
	return extname(specifier) === '.virune' ? resolve(dirname(importer), specifier) : undefined;
}

async function resolvePackageImport(projectRoot: string, specifier: string, host: ProjectHost): Promise<string | undefined> {
	const segments = specifier.split('/');
	const packageName = specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]!;
	const subpathSegments = specifier.startsWith('@') ? segments.slice(2) : segments.slice(1);
	const exportKey = subpathSegments.length === 0 ? '.' : `./${subpathSegments.join('/')}`;
	const packageRoot = join(projectRoot, 'node_modules', packageName);
	try {
		const packageJson = JSON.parse(await host.readFile(join(packageRoot, 'package.json'))) as { exports?: unknown; virune?: string };
		if (exportKey === '.' && typeof packageJson.virune === 'string') return resolve(packageRoot, packageJson.virune);
		const target = resolveViruneExport(packageJson.exports, exportKey);
		return target === undefined ? undefined : resolve(packageRoot, target);
	} catch { return undefined; }
}

function resolveViruneExport(exportsValue: unknown, key: string): string | undefined {
	if (typeof exportsValue === 'string') return key === '.' ? undefined : undefined;
	if (exportsValue === null || typeof exportsValue !== 'object' || Array.isArray(exportsValue)) return undefined;
	const record = exportsValue as Record<string, unknown>;
	const selected = Object.keys(record).some(item => item.startsWith('.')) ? record[key] : key === '.' ? exportsValue : undefined;
	if (typeof selected === 'string') return undefined;
	if (selected === null || typeof selected !== 'object' || Array.isArray(selected)) return undefined;
	const virune = (selected as Record<string, unknown>).virune;
	return typeof virune === 'string' ? virune : undefined;
}

function isWithin(parent: string, child: string): boolean {
	return isWithinRelativePath(relative(parent, child));
}

function isWithinRelativePath(value: string): boolean {
	return value === '' || (!value.startsWith('..') && !isAbsolute(value));
}

function modulePackageScope(root: string, path: string): string | undefined {
	const relativePath = relative(root, path);
	if (!isWithinRelativePath(relativePath)) return undefined;
	const segments = relativePath.replaceAll('\\', '/').split('/');
	const nodeModulesIndex = segments.lastIndexOf('node_modules');
	if (nodeModulesIndex < 0) return 'project';
	const first = segments[nodeModulesIndex + 1];
	if (first === undefined || first.length === 0) return undefined;
	const packageEnd = first.startsWith('@') ? nodeModulesIndex + 3 : nodeModulesIndex + 2;
	if (first.startsWith('@') && (segments[nodeModulesIndex + 2]?.length ?? 0) === 0) return undefined;
	return `package:${segments.slice(0, packageEnd).join('/')}`;
}

function samePackageScope(root: string, left: string, right: string): boolean {
	const leftScope = modulePackageScope(root, left);
	return leftScope !== undefined && leftScope === modulePackageScope(root, right);
}

function validateModulePolicy(root: string, config: ViruneConfig, path: string, module: A.ModuleNode, diagnostics: DiagnosticBag): void {
	const sourceRelative = relative(resolve(root, config.sourceDir), path).replaceAll('\\', '/');
	const inFfiDirectory = sourceRelative === 'ffi' || sourceRelative.startsWith('ffi/');
	for (const declaration of module.imports) {
		if (declaration.internal === true) diagnostics.error('L4019', '`internal` is a declaration visibility modifier and cannot be applied to imports', declaration.span);
	}
	for (const declaration of module.declarations) {
		if (declaration.kind !== 'ExternDeclaration') continue;
		if (declaration.module.startsWith('node:') && config.platform !== 'node') diagnostics.error('L4006', `Node.js module ${declaration.module} is not available for platform ${config.platform}`, declaration.span);
		if (declaration.unsafe && !module.unsafe) diagnostics.error('L4007', 'unsafe extern requires an unsafe module declaration', unsafeModifierSpanOf(declaration));
		if (declaration.unsafe && !inFfiDirectory) diagnostics.error('L4008', 'unsafe extern is allowed only under the source ffi/ directory', unsafeModifierSpanOf(declaration));
	}
	if (module.unsafe && !inFfiDirectory) diagnostics.error('L4009', 'unsafe module is allowed only under the source ffi/ directory', unsafeModifierSpanOf(module));
}

function declarationHasRuntimeExport(declaration: A.Declaration): boolean {
	return declaration.kind === 'FunctionDeclaration' || declaration.kind === 'ComponentDeclaration' || declaration.kind === 'RecordDeclaration' || declaration.kind === 'EnumDeclaration' || declaration.kind === 'NewtypeDeclaration' || (declaration.kind === 'TopLevelLetDeclaration' && (declaration.public || declaration.internal === true));
}

type ExportVisibility = 'internal' | 'public';

interface ExportEntry {
	// A type-only edge removes the runtime binding for every downstream hop.
	readonly typeOnly?: boolean;
	readonly declaration: A.Declaration;
	readonly originPath: string;
	readonly originModule: A.ModuleNode;
	readonly visibility: ExportVisibility;
}


interface ModuleInterface {
	readonly hasComponent: boolean;
	readonly exports: ReadonlyMap<string, ExportEntry>;
	readonly localTypes: ReadonlyMap<string, TypeDeclaration>;
	readonly importedTypes: ReadonlyMap<string, ExportEntry>;
}

function exportVisibleTo(root: string, importerPath: string, entry: ExportEntry): boolean {
	return entry.visibility === 'public' || samePackageScope(root, importerPath, entry.originPath);
}

function buildModuleInterfaces(
	root: string,
	sourceRoot: string,
	order: readonly string[],
	parsedByPath: ReadonlyMap<string, ParsedModule>,
	resolvedImports: ReadonlyMap<A.ImportDeclaration, string>,
	diagnostics: DiagnosticBag,
	cache: WeakMap<ParsedModule, ModuleInterface> | undefined,
) {
	const interfaces = new Map<string, ModuleInterface>();
	const nativeLinks = new Map<string, { imports: Set<string>; exports: Set<string> }>();
	function linksFor(path: string) {
		let links = nativeLinks.get(path);
		if (links === undefined) {
			links = { imports: new Set(), exports: new Set() };
			nativeLinks.set(path, links);
		}
		return links;
	}
	let reusedInterfaces = 0;
	for (const path of order) {
		const parsed = parsedByPath.get(path);
		if (parsed?.ast === undefined) continue;
		const module = parsed.ast;
		// Only local syntax contributes here: no provider bindings, re-export
		// diagnostics or imported signature visibility checks to replay.
		const reusable = cache !== undefined && parsed.source.path === path && !parsed.diagnostics.length
			&& !module.imports.some(item => item.sourceKind === 'virune' || item.public);
		const cached = reusable ? cache.get(parsed) : undefined;
		if (cached !== undefined) {
			interfaces.set(path, cached);
			reusedInterfaces++;
			continue;
		}
		const exports = new Map<string, ExportEntry>();
		const localTypes = new Map<string, TypeDeclaration>();
		for (const declaration of module.declarations) {
			if (isTypeDeclaration(declaration)) localTypes.set(declaration.name, declaration);
			if (!('name' in declaration) || !('public' in declaration)) continue;
			const visibility: ExportVisibility | undefined = declaration.public ? 'public' : declaration.internal === true ? 'internal' : undefined;
			if (visibility === undefined) continue;
			exports.set(declaration.name, { declaration, originPath: path, originModule: module, visibility });
		}
		const importedTypeVisibilities = new Map<string, ExportVisibility>();
		const importedTypes = new Map<string, ExportEntry>();
		for (const importDeclaration of module.imports.filter(item => item.sourceKind === 'virune' && item.internal !== true)) {
			const dependencyPath = resolvedImports.get(importDeclaration);
			if (dependencyPath === undefined) continue;
			const dependencyInterface = interfaces.get(dependencyPath);
			if (dependencyInterface === undefined) continue;
			for (const item of importDeclaration.items) {
				const exported = dependencyInterface.exports.get(item.imported);
				const visible = exported !== undefined && exportVisibleTo(root, path, exported);
				// Only a provider emitted in this build can supply the native name.
				// A local alias of a package export still carries just its public wrapper.
				if (!importDeclaration.typeOnly && exported?.visibility === 'public' && !exported.typeOnly
					&& exported.declaration.kind === 'FunctionDeclaration' && exported.declaration.attributes.some(item => item.name === 'jsExport')
					&& importDeclaration.source.startsWith('.') && isWithin(sourceRoot, path) && isWithin(sourceRoot, dependencyPath)
					&& (exported.originPath === dependencyPath || nativeLinks.get(dependencyPath)?.imports.has(item.imported))) {
					linksFor(dependencyPath).exports.add(item.imported);
					linksFor(path).imports.add(item.local);
				}
				if (visible && exported !== undefined && isTypeDeclaration(exported.declaration)) {
					const previous = importedTypeVisibilities.get(item.local);
					if (previous === undefined || exported.visibility === 'internal') importedTypeVisibilities.set(item.local, exported.visibility);
					importedTypes.set(item.local, exported);
				}
				if (!importDeclaration.public) continue;
				if (!visible || exported === undefined) { diagnostics.error('L4004', `Module ${importDeclaration.source} does not export ${item.imported}`, item.span); continue; }
				if (exported.visibility === 'internal') { diagnostics.error('L4018', `Public import cannot re-export internal declaration ${item.imported}`, item.span); continue; }
				if (importDeclaration.typeOnly && !isTypeDeclaration(exported.declaration)) {
					diagnostics.error('L4015', `Type-only re-export ${item.local} must refer to a type`, item.span);
					continue;
				}
				if (exports.has(item.local)) { diagnostics.error('L4016', `Duplicate public export ${item.local}`, item.span); continue; }
				exports.set(item.local, importDeclaration.typeOnly ? { ...exported, typeOnly: true } : exported);
			}
		}
		validateImportedSignatureVisibility(module, importedTypeVisibilities, diagnostics);
		const hasComponent = module.declarations.some(declaration => declaration.kind === 'ComponentDeclaration');
		const moduleInterface = { exports, localTypes, importedTypes, hasComponent };
		interfaces.set(path, moduleInterface);
		if (reusable) cache.set(parsed, moduleInterface);
	}
	return { moduleInterfaces: interfaces, reusedInterfaces, nativeLinks };
}

interface ImportModel {
	readonly signatureOnly: ReadonlySet<number>;
	readonly typeOnlyNodeIds: ReadonlySet<number>;
	readonly signatureDependencyNodeIds: ReadonlySet<number>;
	readonly signatureTypeBindings: ReadonlyMap<number, string | null>;
	readonly importedDeclarations: readonly A.Declaration[];
	readonly emissionImports: readonly A.ImportDeclaration[];
	readonly runtimeDependencies: readonly string[];
	readonly nextId: number;
}

const builtinTypeNames = new Set([
	'Bool', 'Int', 'Float', 'BigInt', 'String', 'Unit', 'Unknown', 'Never', 'Option', 'Result', 'List', 'Map', 'Set', 'Stream',
	'JsError', 'JsonError', 'Duration', 'TaskTimeoutError', 'SupervisorRestartLimitError', 'HttpResponse', 'HttpBody', 'FileHandle', 'Bytes', 'MutableBytes', 'ByteOrder', 'BytesError', 'IntegerRangeError', 'Byte', 'Int8', 'UInt8', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Int64', 'UInt64',
]);

function buildImportModel(
	root: string,
	importerPath: string,
	module: A.ModuleNode,
	resolvedImports: ReadonlyMap<A.ImportDeclaration, string>,
	moduleInterfaces: ReadonlyMap<string, ModuleInterface>,
	resolveSignature: InternalSignatureResolver,
	diagnostics: DiagnosticBag,
	initialId: number,
	origins?: ImportOrigins,
): ImportModel {
	const current = <T extends A.Declaration>(item: T): T => origins?.current(item) ?? item;
	let nextId = initialId;
	const next = (): number => nextId--;
	const signatureOnly = new Set<number>();
	const typeOnlyNodeIds = new Set<number>();
	const signatureDependencyNodeIds = new Set<number>();
	const signatureTypeBindings = new Map<number, string | null>();
	const importedDeclarations: A.Declaration[] = [];
	const emissionImports: A.ImportDeclaration[] = [];
	const runtimeDependencyPaths: string[] = [];
	const emittedTypeDefinitions = new Set<string>();
	const explicitTypeNames = new Map<string, string>();
	for (const [local, imported] of moduleInterfaces.get(importerPath)?.importedTypes ?? []) {
		if (isTypeDeclaration(imported.declaration)) {
			const id = typeDefinitionId(root, imported.originPath, imported.declaration.name);
			if (!explicitTypeNames.has(id)) explicitTypeNames.set(id, local);
		}
	}

	for (const importDeclaration of module.imports) {
		if (importDeclaration.internal === true) continue;
		if (importDeclaration.sourceKind === 'javascript') { emissionImports.push(importDeclaration); continue; }
		const dependencyPath = resolvedImports.get(importDeclaration);
		const dependencyInterface = dependencyPath === undefined ? undefined : moduleInterfaces.get(dependencyPath);
		if (dependencyPath === undefined || dependencyInterface === undefined) continue;
		const runtimeItems: A.ImportItem[] = [];
		const groups = new Map<string, { readonly module: A.ModuleNode; readonly entries: Array<{ readonly item: A.ImportItem; readonly exported: ExportEntry }> }>();

		for (const item of importDeclaration.items) {
			const exported = dependencyInterface.exports.get(item.imported);
			if (exported === undefined || !exportVisibleTo(root, importerPath, exported)) { diagnostics.error('L4004', `Module ${importDeclaration.source} does not export ${item.imported}`, item.span); continue; }
			if (importDeclaration.public && exported.visibility === 'internal') continue;
			const group = groups.get(exported.originPath) ?? { module: exported.originModule, entries: [] };
			group.entries.push({ item, exported });
			groups.set(exported.originPath, group);
			if (!importDeclaration.typeOnly && !exported.typeOnly && declarationHasRuntimeExport(exported.declaration)) runtimeItems.push(item);
		}

		const internalFunctions: Array<{ readonly item: A.ImportItem; readonly exported: ExportEntry }> = [];
		let unavailable: Set<string> | undefined;
		for (const [originPath, group] of groups) {
			const explicitAliases = new Map<string, string>();
			const valueTypes = new Set<string>();
			const roots = new Set<string>();
			const valueImports: Array<{ readonly declaration: A.Declaration; readonly localName: string }> = [];

			for (const entry of group.entries) {
				const declaration = entry.exported.declaration;
				if (declaration.kind === 'FunctionDeclaration' && entry.exported.visibility === 'internal') {
					internalFunctions.push(entry);
					continue;
				}
				if (isTypeDeclaration(declaration)) {
					const previous = explicitAliases.get(declaration.name);
					if (previous !== undefined && previous !== entry.item.local) diagnostics.error('L4012', `Type ${declaration.name} cannot be imported under multiple local names`, entry.item.span);
					else explicitAliases.set(declaration.name, entry.item.local);
					if (!importDeclaration.typeOnly && !entry.exported.typeOnly) valueTypes.add(declaration.name);
				} else valueImports.push({ declaration, localName: entry.item.local });
				addSignatureTypeRoots(roots, declaration);
			}

			const rename = new Map<string, string | null>();
			const requiredTypes = collectTypeClosure(group.module, roots, name => {
				// A failed lookup in the owner must not fall back to the caller's scope.
				rename.set(name, null);
				// Multiple signatures and nested fields can reach the same name.
				// Keep each owner's failed binding, but report it once at this import.
				if (unavailable?.has(name)) return;
				(unavailable ??= new Set()).add(name);
				diagnostics.error('L4011', `Public signature refers to imported or unavailable type ${name}; re-exported signature types are not supported in Virune 1.0`, importDeclaration.span);
			});
			const hasUnavailable = rename.size > 0;
			for (const name of requiredTypes.keys()) rename.set(name, explicitAliases.get(name) ?? hiddenImportName(root, originPath, name));
			const cloneReference = typeReferenceCloner(rename, next, hasUnavailable ? signatureTypeBindings : undefined);
			const cloneReferencesFor = (declaration: A.Declaration): TypeReferenceCloner => {
				// The group shares a rename map, not a type-parameter scope.
				// Match the checker: alias targets resolve in module scope.
				if (declaration.kind !== 'FunctionDeclaration' && declaration.kind !== 'RecordDeclaration' && declaration.kind !== 'EnumDeclaration') return cloneReference;
				if (declaration.typeParameters.length === 0) return cloneReference;
				const parameters = new Set(declaration.typeParameters.map(item => item.name));
				return typeReferenceCloner(rename, next, signatureTypeBindings, parameters);
			};

			for (const [name, declaration] of requiredTypes) {
				const definitionId = typeDefinitionId(root, originPath, name);
				const emittedKey = `${definitionId}:${rename.get(name)}`;
				if (emittedTypeDefinitions.has(emittedKey)) continue;
				emittedTypeDefinitions.add(emittedKey);
				const clone = cloneTypeSignature(current(declaration), rename.get(name)!, definitionId, cloneReferencesFor(declaration), next);
				signatureOnly.add(clone.id);
				if (!explicitAliases.has(name)) signatureDependencyNodeIds.add(clone.id);
				if (!valueTypes.has(name)) typeOnlyNodeIds.add(clone.id);
				importedDeclarations.push(clone);
			}

			for (const valueImport of valueImports) {
				const clone = cloneValueSignature(current(valueImport.declaration), valueImport.localName, cloneReferencesFor(valueImport.declaration), next);
				signatureOnly.add(clone.id);
				if (importDeclaration.typeOnly) typeOnlyNodeIds.add(clone.id);
				importedDeclarations.push(clone);
			}
		}
		for (const { item, exported } of internalFunctions) {
			const resolved = resolveSignature(exported);
			for (const name of resolved.unavailable) diagnostics.error('L4011', `Internal signature refers to an unavailable type ${name}`, item.span);
			if (resolved.unavailable.length > 0) continue;

			// Reuse the explicit spelling of the same declaration when it exists.
			// Otherwise use the same hidden binding as other imported signatures.
			const names = new Map<string, string>();
			for (const [id, type] of resolved.types) {
				names.set(id, explicitTypeNames.get(id) ?? hiddenImportName(root, type.originPath, type.declaration.name));
			}
			const cloneResolvedReference = (references: ReadonlyMap<string, string>): TypeReferenceCloner =>
				typeReferenceCloner(new Map([...references].map(([spelling, id]) => [spelling, names.get(id)!])), next, signatureTypeBindings);

			for (const [id, type] of resolved.types) {
				if (explicitTypeNames.has(id)) continue;
				const localName = names.get(id)!;
				const emittedKey = `${id}:${localName}`;
				if (emittedTypeDefinitions.has(emittedKey)) continue;
				emittedTypeDefinitions.add(emittedKey);
				const clone = cloneTypeSignature(current(type.declaration), localName, id, cloneResolvedReference(type.references), next);
				signatureOnly.add(clone.id);
				signatureDependencyNodeIds.add(clone.id);
				typeOnlyNodeIds.add(clone.id);
				importedDeclarations.push(clone);
			}
			const clone = cloneValueSignature(current(exported.declaration), item.local, cloneResolvedReference(resolved.references), next);
			signatureOnly.add(clone.id);
			if (importDeclaration.typeOnly) typeOnlyNodeIds.add(clone.id);
			importedDeclarations.push(clone);
		}
		if (runtimeItems.length > 0) {
			const source = dependencyInterface.hasComponent && importDeclaration.source.endsWith('.virune') ? `${importDeclaration.source.slice(0, -7)}.jsx` : importDeclaration.source;
			emissionImports.push({ ...importDeclaration, source, items: runtimeItems });
			if (importDeclaration.source.endsWith('.virune') && !runtimeDependencyPaths.includes(dependencyPath)) runtimeDependencyPaths.push(dependencyPath);
		}
	}

	return { signatureOnly, typeOnlyNodeIds, signatureDependencyNodeIds, signatureTypeBindings, importedDeclarations, emissionImports, runtimeDependencies: Object.freeze(runtimeDependencyPaths), nextId };
}

interface ResolvedSignatureType {
	readonly originPath: string;
	readonly declaration: TypeDeclaration;
	readonly references: ReadonlyMap<string, string>;
}

interface ResolvedInternalSignature {
	readonly references: ReadonlyMap<string, string>;
	readonly types: ReadonlyMap<string, ResolvedSignatureType>;
	readonly unavailable: readonly string[];
}

type InternalSignatureResolver = (owner: ExportEntry) => ResolvedInternalSignature;

function typeDefinitionId(root: string, path: string, name: string): string {
	return `${moduleIdentity(root, path)}#${name}`;
}

// Resolve in the declaration's scope, not in an importer's scope. This
// per-build fact is shared by signature construction and cache invalidation.
function createInternalSignatureResolver(root: string, interfaces: ReadonlyMap<string, ModuleInterface>): InternalSignatureResolver {
	const cache = new WeakMap<ExportEntry, ResolvedInternalSignature>();
	return owner => {
		const previous = cache.get(owner);
		if (previous !== undefined) return previous;
		const seen = new Set<string>();
		const types = new Map<string, ResolvedSignatureType>();
		const unavailable = new Set<string>();
		const referencesOf = (declaration: A.Declaration, originPath: string): ReadonlyMap<string, string> => {
			const scope = interfaces.get(originPath);
			const references = new Map<string, string>();
			for (const name of referencedTypeNames(declaration)) {
				if (builtinTypeNames.has(name)) continue;
				const local = scope?.localTypes.get(name);
				const imported = local === undefined ? scope?.importedTypes.get(name) : undefined;
				const target = local ?? imported?.declaration;
				if (target === undefined || !isTypeDeclaration(target)) {
					unavailable.add(name);
					continue;
				}
				const path = imported?.originPath ?? originPath;
				const id = typeDefinitionId(root, path, target.name);
				references.set(name, id);
				if (seen.has(id)) continue;
				seen.add(id);
				// A nominal type's private representation is needed for checking,
				// but never creates a source binding outside that module.
				types.set(id, { originPath: path, declaration: target, references: referencesOf(target, path) });
			}
			return references;
		};
		const resolved = { references: referencesOf(owner.declaration, owner.originPath), types, unavailable: [...unavailable] };
		cache.set(owner, resolved);
		return resolved;
	};
}

function isTypeDeclaration(declaration: A.Declaration): declaration is TypeDeclaration {
	return declaration.kind === 'RecordDeclaration' || declaration.kind === 'EnumDeclaration' || declaration.kind === 'NewtypeDeclaration' || declaration.kind === 'TypeAliasDeclaration';
}

// Fingerprinting and import cloning must start from the same names. With a
// duplicate declaration the name can select the first definition while the
// exported signature still contributes its own references and diagnostics.
function addSignatureTypeRoots(roots: Set<string>, declaration: A.Declaration): void {
	if (isTypeDeclaration(declaration)) roots.add(declaration.name);
	for (const name of referencedTypeNames(declaration)) if (!builtinTypeNames.has(name)) roots.add(name);
}

function collectTypeClosure(module: A.ModuleNode, roots: ReadonlySet<string>, onUnavailable?: (name: string) => void): ReadonlyMap<string, TypeDeclaration> {
	const declarations = new Map<string, TypeDeclaration>();
	for (const declaration of module.declarations) {
		if (isTypeDeclaration(declaration) && !declarations.has(declaration.name)) declarations.set(declaration.name, declaration);
	}
	const result = new Map<string, TypeDeclaration>();
	// A local signature can reach a long chain even without any consumers.
	// Push in reverse order to preserve the previous depth-first declaration
	// and unavailable-name diagnostic order without using the JS call stack.
	const pending = [...roots].reverse();
	while (pending.length > 0) {
		const name = pending.pop()!;
		if (builtinTypeNames.has(name) || result.has(name)) continue;
		const declaration = declarations.get(name);
		if (declaration === undefined) {
			onUnavailable?.(name);
			continue;
		}
		result.set(name, declaration);
		for (const dependency of [...referencedTypeNames(declaration)].reverse()) pending.push(dependency);
	}
	return result;
}

function cloneValueSignature(declaration: A.Declaration, localName: string, cloneReference: TypeReferenceCloner, next: () => number): A.Declaration {
	if (declaration.kind === 'TopLevelLetDeclaration') {
		const id = next();
		return {
			...declaration,
			id,
			name: localName,
			public: false,
			attributes: [],
			...(declaration.annotation === undefined ? {} : { annotation: cloneReference(declaration.annotation) }),
			value: { id: next(), kind: 'LiteralExpression', span: declaration.span, literalKind: 'Bool', value: false },
		};
	}
	if (declaration.kind === 'ComponentDeclaration') {
		return {
			...declaration,
			id: next(),
			name: localName,
			public: false,
			attributes: [],
			parameters: declaration.parameters.map(parameter => ({ ...parameter, type: cloneReference(parameter.type) })),
			effects: declaration.effects,
			body: { id: next(), kind: 'BlockStatement', span: declaration.span, statements: [] },
		};
	}
	if (declaration.kind !== 'FunctionDeclaration') throw new Error(`Declaration ${declaration.kind} cannot be imported as a value signature`);
	const id = next();
	return {
		...declaration,
		id,
		name: localName,
		public: false,
		attributes: declaration.attributes.filter(attribute => attribute.name === 'jsExport'),
		parameters: declaration.parameters.map(parameter => ({ ...parameter, type: cloneReference(parameter.type) })),
		...(declaration.returnType === undefined ? {} : { returnType: cloneReference(declaration.returnType) }),
		effects: declaration.effects,
		body: { id: next(), kind: 'LiteralExpression', span: declaration.span, literalKind: 'Bool', value: false },
		expressionBody: true,
	};
}

function cloneTypeSignature(
	declaration: A.RecordDeclaration | A.EnumDeclaration | A.NewtypeDeclaration | A.TypeAliasDeclaration,
	localName: string,
	definitionId: string,
	cloneReference: TypeReferenceCloner,
	next: () => number,
): A.Declaration {
	const id = next();
	switch (declaration.kind) {
		case 'RecordDeclaration': return { ...declaration, id, name: localName, definitionId, public: false, attributes: declaration.attributes, fields: declaration.fields.map(field => ({ ...field, type: cloneReference(field.type), attributes: field.attributes })) };
		case 'EnumDeclaration': return { ...declaration, id, name: localName, definitionId, public: false, attributes: [], variants: declaration.variants.map(variant => ({ ...variant, values: variant.values.map(cloneReference) })) };
		case 'NewtypeDeclaration': return { ...declaration, id, name: localName, definitionId, public: false, attributes: declaration.attributes, underlying: cloneReference(declaration.underlying) };
		case 'TypeAliasDeclaration': return { ...declaration, id, name: localName, definitionId, public: false, attributes: [], target: cloneReference(declaration.target) };
	}
}

type TypeReferenceCloner = (reference: A.TypeReferenceNode) => A.TypeReferenceNode;

function typeReferenceCloner(
	rename: ReadonlyMap<string, string | null>,
	next: () => number,
	bindings?: Map<number, string | null>,
	parameters?: ReadonlySet<string>,
): TypeReferenceCloner {
	const clone: TypeReferenceCloner = reference => {
		const id = next();
		const name = parameters?.has(reference.name) ? undefined : rename.get(reference.name);
		// A resolved import refers to a declaration, even if its spelling in the
		// consumer also names a type parameter in this signature.
		if (name !== undefined && reference.functionType === undefined) bindings?.set(id, name);
		return {
			id, kind: 'TypeReference', span: reference.span, name: name ?? reference.name,
			arguments: reference.arguments.map(clone), optional: reference.optional,
			...(reference.functionType === undefined ? {} : { functionType: {
				async: reference.functionType.async,
				parameters: reference.functionType.parameters.map(clone),
				result: clone(reference.functionType.result),
				effects: reference.functionType.effects,
			} }),
		};
	};
	return clone;
}

function hiddenImportName(root: string, dependencyPath: string, name: string): string {
	const hash = createHash('sha256').update(moduleIdentity(root, dependencyPath)).digest('hex').slice(0, 10);
	return `$import_${hash}_${name}`;
}

function moduleIdentity(root: string, path: string): string {
	const relativePath = relative(root, path).replaceAll('\\', '/');
	return relativePath.startsWith('../') ? `external:${createHash('sha256').update(path).digest('hex').slice(0, 16)}` : `project:${relativePath}`;
}

function declarationVisibilityRank(declaration: A.Declaration): 0 | 1 | 2 {
	return 'public' in declaration && declaration.public ? 2 : 'internal' in declaration && declaration.internal === true ? 1 : 0;
}

function validateSignatureVisibility(module: A.ModuleNode, diagnostics: DiagnosticBag): void {
	const localTypes = new Map(module.declarations.filter(isTypeDeclaration).map(declaration => [declaration.name, declaration]));
	for (const declaration of module.declarations) {
		const rank = declarationVisibilityRank(declaration);
		if (rank === 0 || declaration.kind === 'NewtypeDeclaration' || !('name' in declaration)) continue;
		for (const name of referencedTypeNames(declaration)) {
			const local = localTypes.get(name);
			if (local === undefined || declarationVisibilityRank(local) >= rank) continue;
			const owner = rank === 2 ? 'Public' : 'Internal';
			const exposed = local.internal === true ? 'internal' : 'private';
			diagnostics.error('L4010', `${owner} declaration ${declaration.name} exposes ${exposed} type ${name}`, declaration.span);
		}
	}
}

function validateImportedSignatureVisibility(
	module: A.ModuleNode,
	importedTypes: ReadonlyMap<string, ExportVisibility>,
	diagnostics: DiagnosticBag,
): void {
	for (const declaration of module.declarations) {
		const rank = declarationVisibilityRank(declaration);
		if (rank === 0 || declaration.kind === 'NewtypeDeclaration' || !('name' in declaration)) continue;
		for (const name of referencedTypeNames(declaration)) {
			const importedVisibility = importedTypes.get(name);
			if (importedVisibility === undefined) continue;
			const importedRank = importedVisibility === 'public' ? 2 : 1;
			if (importedRank >= rank) continue;
			const owner = rank === 2 ? 'Public' : 'Internal';
			diagnostics.error('L4010', `${owner} declaration ${declaration.name} exposes internal type ${name}`, declaration.span);
		}
	}
}

function finitePosition(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function lineAt(text: string, offset: number): number {
	let line = 1;
	for (let index = 0; index < offset; index++) if (text[index] === '\n') line++;
	return line;
}

function columnAt(text: string, offset: number): number {
	return offset - text.lastIndexOf('\n', Math.max(0, offset - 1));
}

function spanAt(fileId: FileId, offset: number, length: number, line: number, column: number): SourceSpan {
	return { fileId, start: { offset, line, column }, end: { offset: offset + length, line, column: column + length } };
}
