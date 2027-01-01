import { safeName } from '../codegen/helpers.js';
import { BASE_RUNTIME_IMPORT_LINE } from '../codegen/runtime-imports.js';
import {
	KERNEL_LANGUAGE_VERSION,
	compareKernelDiagnostics,
	type KernelDiagnosticV1,
	normalizeKernelPath,
	validateKernelInput,
	type KernelInputV1,
} from './contract.js';
import { FRONTEND_PARSE_SESSION_VERSION, validatedSyntax, type FrontendParseSession } from './frontend-parse-session.js';
import {
	SelfhostMvpError,
	type SelfhostMvpModule,
	type ViruneResultValue,
} from './mvp-adapter.js';

export const PROJECT_COMPILER_CONTRACT_VERSION = '1' as const;
export const PROJECT_COMPILER_REQUEST_SCHEMA = 'virune.selfhost.project-compiler.request.v1' as const;
export const PROJECT_COMPILER_RESULT_SCHEMA = 'virune.selfhost.project-compiler.result.v2' as const;

export interface SelfhostProjectCompilerModule extends SelfhostMvpModule {
	readonly projectCompilerCapability: () => ViruneResultValue<string>;
	readonly compileProjectMvp: (request: string) => ViruneResultValue<string>;
}

export interface ProjectCompilerCapabilityV1 {
	readonly contractVersion: typeof PROJECT_COMPILER_CONTRACT_VERSION;
	readonly ready: boolean;
	readonly requestSchema: typeof PROJECT_COMPILER_REQUEST_SCHEMA;
	readonly resultSchema: typeof PROJECT_COMPILER_RESULT_SCHEMA;
	readonly blockers: readonly string[];
}

export interface ProjectCompilerPositionV1 {
	readonly offset: number;
	readonly line: number;
	readonly column: number;
}

export interface ProjectCompilerSpanV1 {
	readonly start: ProjectCompilerPositionV1;
	readonly end: ProjectCompilerPositionV1;
}

export interface ProjectCompilerDiagnosticV1 {
	readonly code: string;
	readonly severity: 'error';
	readonly message: string;
	readonly sourcePath: string | null;
	readonly span: ProjectCompilerSpanV1;
	readonly notes: readonly string[];
}

export function projectDiagnosticKernelSpan(diagnostic: ProjectCompilerDiagnosticV1): ProjectCompilerSpanV1 {
	const { span } = diagnostic;
	// Legacy CST spans include the last token offset but keep the column
	// exclusive. Preserve the raw project's half-open ranges until this boundary.
	const tokenRange = diagnostic.code === 'L2013'
		|| (diagnostic.code === 'L1010' && diagnostic.message.startsWith('Unknown name '));
	const unsafeKeyword = diagnostic.code === 'L4007' || diagnostic.code === 'L4008' || diagnostic.code === 'L4009';
	const endOffset = diagnostic.sourcePath !== null && (tokenRange || unsafeKeyword) && span.end.offset > span.start.offset
		? span.end.offset - 1 : span.end.offset;
	return { start: { ...span.start }, end: { ...span.end, offset: endOffset } };
}

export function projectKernelDiagnostics(
	values: readonly ProjectCompilerDiagnosticV1[],
	{ includeNotes }: { readonly includeNotes: boolean },
): KernelDiagnosticV1[] {
	const diagnostics = values.map((value): KernelDiagnosticV1 => ({
		code: value.code,
		severity: value.severity,
		message: value.message,
		...(value.sourcePath === null ? {} : { sourcePath: value.sourcePath }),
		span: projectDiagnosticKernelSpan(value),
		...(includeNotes && value.notes.length > 0 ? { help: value.notes.join('\n') } : {}),
	}));
	// Project order is checked at the boundary. An exclusive end can move
	// back by one, so only adjacent ranges that now tie can change order.
	// Preserve the caller's sequence across distinct locations.
	for (let start = 0; start < diagnostics.length;) {
		const first = diagnostics[start]!;
		let end = start + 1;
		while (end < diagnostics.length) {
			const next = diagnostics[end]!;
			if (next.sourcePath !== first.sourcePath || next.span.start.offset !== first.span.start.offset
				|| next.span.end.offset !== first.span.end.offset) break;
			end++;
		}
		if (end > start + 1) {
			const group = diagnostics.slice(start, end).sort(compareKernelDiagnostics);
			for (let i = start; i < end; i++) diagnostics[i] = group[i - start]!;
		}
		start = end;
	}
	return diagnostics;
}

export interface ProjectCompilerEmittedModuleV1 {
	readonly sourcePath: string;
	readonly outputPath: string;
	readonly code: string;
	readonly sourceMap: string;
}

export interface ProjectCompilerDependencyV1 {
	readonly modulePath: string;
	readonly sourceKind: 'virune' | 'javascript';
	readonly specifier: string;
	readonly resolvedPath: string | null;
	readonly typeOnly: boolean;
	readonly public: boolean;
}

export interface ProjectCompilerExportedSymbolV1 {
	readonly modulePath: string;
	readonly name: string;
	readonly declarationKind: string;
}

export interface ProjectCompilerStatsV1 {
	readonly parsedModules: number;
	readonly reusedParsedModules: number;
	readonly checkedModules: number;
	readonly reusedCheckedModules: number;
	readonly emittedModules: number;
	readonly reusedEmittedModules: number;
	readonly invalidatedModules: number;
}

export interface ProjectCompilerResultV1 {
	readonly contractVersion: typeof PROJECT_COMPILER_CONTRACT_VERSION;
	readonly languageVersion: typeof KERNEL_LANGUAGE_VERSION;
	readonly platform: 'node';
	readonly entryPath: string;
	readonly accepted: boolean;
	readonly diagnostics: readonly ProjectCompilerDiagnosticV1[];
	readonly emittedModules: readonly ProjectCompilerEmittedModuleV1[];
	readonly dependencies: readonly ProjectCompilerDependencyV1[];
	readonly exportedSymbols: readonly ProjectCompilerExportedSymbolV1[];
	readonly stats: ProjectCompilerStatsV1;
}

export function hasSelfhostProjectCompilerExports(
	module: SelfhostMvpModule,
): module is SelfhostProjectCompilerModule {
	const candidate = module as {
		readonly projectCompilerCapability?: unknown;
		readonly compileProjectMvp?: unknown;
	};
	return typeof candidate.projectCompilerCapability === 'function'
		&& typeof candidate.compileProjectMvp === 'function';
}

export function readProjectCompilerCapability(
	module: SelfhostMvpModule,
): ProjectCompilerCapabilityV1 | null {
	if (!hasSelfhostProjectCompilerExports(module)) return null;
	const encoded = unwrapResult(
		module.projectCompilerCapability(),
		'Virune project compiler capability failed',
	);
	return validateCapability(JSON.parse(encoded) as unknown);
}

export function compileWithProjectCompilerBoundary(
	module: SelfhostMvpModule,
	value: unknown,
): ProjectCompilerResultV1 {
	if (!hasSelfhostProjectCompilerExports(module)) {
		throw new SelfhostMvpError('Self-host compiler does not export the project compiler boundary');
	}
	const input = validateProjectCompilerInput(value);
	const encoded = unwrapResult(
		module.compileProjectMvp(JSON.stringify(projectCompilerRequest(input))),
		'Virune project compiler request failed',
	);
	const result = validateProjectCompilerResult(JSON.parse(encoded) as unknown, input);
	// This one-shot boundary receives no session state, including on rejection.
	const stats = result.stats;
	if (stats.reusedParsedModules !== 0 || stats.reusedCheckedModules !== 0
		|| stats.reusedEmittedModules !== 0 || stats.invalidatedModules !== 0) {
		throw new SelfhostMvpError('Unexpected cache activity in fresh project compilation');
	}
	return result;
}

function projectCompilerRequest(input: KernelInputV1) {
	return {
		contractVersion: input.contractVersion,
		languageVersion: input.languageVersion,
		platform: input.platform,
		entryPath: input.entryPath,
		// Kernel input uses locale order, but the project boundary compares paths with <.
		sources: input.sources.map(source => ({ path: source.path, text: source.text }))
			.sort((left, right) => compareText(left.path, right.path)),
		emit: input.emit,
	};
}

function projectRequestCacheKey({ sources, ...header }: ReturnType<typeof projectCompilerRequest>) {
	// Keep header encoding exact without serializing all the source texts.
	return { headerJson: JSON.stringify(header), sources };
}

function sameProjectRequestCacheKey(
	left: ReturnType<typeof projectRequestCacheKey>,
	right: ReturnType<typeof projectRequestCacheKey>,
): boolean {
	return left.headerJson === right.headerJson && left.sources.length === right.sources.length
		&& left.sources.every((source, index) => {
			const current = right.sources[index];
			return source.path === current?.path && source.text === current.text;
		});
}

// Check the revision before either the unchanged snapshot or a kernel call.
// The materializer owns the verified parser. Its identity is fixed for this session.
function bindFrontend(parseSession: FrontendParseSession) {
	let identity: string | undefined;
	let previous = new Map<string, { text: string; parseJson: string }>();
	return (input: KernelInputV1) => {
		const revision = parseSession.parseRevision(input);
		const { artifactSha256, parsedModules, reusedParsedModules, modules } = revision;
		if (revision.schema !== FRONTEND_PARSE_SESSION_VERSION
			|| typeof artifactSha256 !== 'string' || artifactSha256.length === 0
			|| (identity !== undefined && identity !== artifactSha256)
			|| !Number.isInteger(parsedModules) || parsedModules < 0
			|| !Number.isInteger(reusedParsedModules) || reusedParsedModules < 0
			|| parsedModules + reusedParsedModules !== input.sources.length
			|| !Array.isArray(modules) || modules.length !== input.sources.length) {
			throw new SelfhostMvpError('Inconsistent frontend revision identity, version or coverage');
		}
		const frontend = prepareFrontend(input, revision);
		// The bound parser keeps exactly the preceding revision, keyed by path
		// and source text. Verify its counters independently before snapshot reuse.
		const current = new Map<string, { text: string; parseJson: string }>();
		let reused = 0;
		for (const packet of frontend.packets) {
			const prior = previous.get(packet.path);
			if (prior?.text === packet.text) {
				if (prior.parseJson !== packet.parseJson) {
					throw new SelfhostMvpError('Inconsistent frontend revision packet for unchanged source');
				}
				reused++;
			}
			current.set(packet.path, packet);
		}
		if (reused !== reusedParsedModules) {
			throw new SelfhostMvpError('Inconsistent frontend revision reuse count');
		}
		previous = current;
		identity = artifactSha256;
		return frontend;
	};
}

function prepareFrontend(input: KernelInputV1, revision: ReturnType<FrontendParseSession['parseRevision']>) {
	const request = projectCompilerRequest(input);
	const packetsByPath = new Map(revision.modules.map(module => [module.path, module.parseJson]));
	const packets = request.sources.map(source => {
		const parseJson = packetsByPath.get(source.path);
		if (parseJson === undefined) throw new SelfhostMvpError('Prepared frontend packet is missing');
		return { ...source, parseJson };
	});
	return {
		schema: 'virune.selfhost.project-frontend.v1',
		request,
		packets,
		parsedModules: revision.parsedModules,
	};
}

function validateFrontendCounts(frontend: ReturnType<typeof prepareFrontend>, result: ProjectCompilerResultV1) {
	if (result.stats.parsedModules !== frontend.parsedModules
		|| result.stats.reusedParsedModules !== frontend.packets.length - frontend.parsedModules
		// Only the Host can compare prior receipts and count invalidations.
		|| result.stats.invalidatedModules !== 0
		|| result.stats.reusedEmittedModules !== 0) {
		throw new SelfhostMvpError('Prepared frontend build reuse statistics contradict the Host session');
	}
}

export function createProjectFrontendSession(
	parseSession: FrontendParseSession,
	compilePrepared: (request: string) => ViruneResultValue<string>,
) {
	const prepare = bindFrontend(parseSession);
	return {
		compile(value: unknown): ProjectCompilerResultV1 {
			const input = validateProjectCompilerInput(value);
			const frontend = prepare(input);
			const encoded = unwrapResult(compilePrepared(JSON.stringify(frontend)), 'Virune prepared frontend build failed');
			const result = validateProjectCompilerResult(JSON.parse(encoded) as unknown, input);
			validateFrontendCounts(frontend, result);
			if (result.stats.reusedCheckedModules !== 0) {
				throw new SelfhostMvpError('Frontend-only builds cannot report checked module reuse');
			}
			return result;
		},
	};
}

// Local metadata only. Symbol keys never enter the JSON request or artifact.
const declarations = Symbol('validated function declarations');
const loweringHeader = Symbol('validated lowering header');

interface CheckedPacket {
	readonly [declarations]: string | undefined;
	readonly path: string;
	readonly text: string;
	readonly externalJson: string;
	readonly checkedJson: string;
}

interface LoweringParsePacket {
	readonly [loweringHeader]: string | undefined;
	readonly [declarations]: string;
	readonly path: string;
	readonly text: string;
	readonly aliasesJson: string;
	readonly parsedJson: string;
}

interface BodyPacket {
	readonly path: string;
	readonly jsExportsJson: string;
	readonly nativeExportsJson: string;
	readonly codeBody: string;
	readonly reused: boolean;
}

type SyntaxPacket = { readonly path: string; readonly source: string; readonly parse: ReturnType<typeof validatedSyntax> };
type CompileSyntax = (request: string, packets: readonly SyntaxPacket[]) => ViruneResultValue<string>;

// No parser object can be mutated between calls, even if the receiving
// compiler retains a packet. These are validated flat JSON trees.
function freezeSyntax<T>(value: T): T {
	if (value !== null && typeof value === 'object') {
		for (const child of Object.values(value)) freezeSyntax(child);
		Object.freeze(value);
	}
	return value;
}

function createDeltaEncoder(compileText: (request: string) => ViruneResultValue<string>, compileSyntax?: CompileSyntax) {
	type Frontend = ReturnType<typeof prepareFrontend>;
	type Packet = Frontend['packets'][number];
	type Entry = { packet: Packet; value: SyntaxPacket | string };
	let previous = new Map<string, Entry>();
	const lowering = new WeakMap<LoweringParsePacket, string>();
	return (frontend: Frontend, checks: readonly CheckedPacket[], parses: readonly LoweringParsePacket[], bodies: readonly BodyPacket[],
		headerPaths: Set<string> | undefined, compact: ReadonlySet<string>) => {
		const current = new Map<string, Entry>();
		const schema = compileSyntax ? 'virune.selfhost.project-frontend.v3'
			: headerPaths ? 'virune.selfhost.project-frontend.v2' : frontend.schema;
		const syntax: SyntaxPacket[] = [];
		const packets: string[] = [];
		for (const packet of frontend.packets) {
			let entry = previous.get(packet.path);
			if (!entry || entry.packet.text !== packet.text || entry.packet.parseJson !== packet.parseJson) {
				const value = compileSyntax
					? freezeSyntax({ path: packet.path, source: packet.text, parse: validatedSyntax(packet.parseJson, packet.text) })
					: JSON.stringify(headerPaths
						? { path: packet.path, source: packet.text, parse: JSON.parse(packet.parseJson) as unknown }
						: packet);
				entry = { packet, value };
			}
			current.set(packet.path, entry);
			if (typeof entry.value === 'string') packets.push(entry.value);
			else syntax.push(entry.value);
		}
		// readLoweringParsePacket preserves object identity on exact hits.
		const lowered: string[] = [];
		const headers: string[] = [];
		for (const packet of parses) {
			if (headerPaths && packet[loweringHeader] !== undefined && compact.has(packet.path)) {
				headerPaths.add(packet.path);
				headers.push(packet[loweringHeader]);
				continue;
			}
			let encoded = lowering.get(packet);
			if (encoded === undefined) {
				encoded = JSON.stringify(packet);
				lowering.set(packet, encoded);
			}
			lowered.push(encoded);
		}
		previous = current;
		const version = compileSyntax ? 'v6' : headerPaths ? 'v5' : 'v4';
		const wire = '{"schema":"virune.selfhost.project-checked.' + version + '","frontend":{"schema":' + JSON.stringify(schema)
			+ ',"request":' + JSON.stringify(frontend.request) + ',"packets":[' + packets.join(',')
			+ '],"parsedModules":' + JSON.stringify(frontend.parsedModules) + '},"checks":' + JSON.stringify(checks)
			+ ',"loweringParses":[' + lowered.join(',') + ']'
			+ (headerPaths ? ',"headers":[' + headers.join(',') + ']' : '')
			+ ',"bodies":' + JSON.stringify(bodies) + '}';
		return compileSyntax ? compileSyntax(wire, syntax) : compileText(wire);
	};
}

/** The checked transport stays private to the Host session and its verified compiler module. */
export function createCheckedProjectSession(
	parseSession: FrontendParseSession,
	compileChecked: (request: string) => ViruneResultValue<string>,
	options: {
		readonly reuseUnchangedResult?: boolean;
		readonly reuseLoweringParses?: boolean;
		readonly reuseModuleBodies?: boolean;
		/** V4+ may refer to previously validated JSON by path, source and key. */
		readonly deltaReply?: boolean;
		/** V5 can offer a scope projection in place of a full, session-owned syntax packet. */
		readonly loweringHeaders?: boolean;
		/** V6 consumes validated syntax separately from the encoded envelope. */
		readonly compileSyntax?: CompileSyntax;
	} = {},
) {
	if (options.loweringHeaders && !options.deltaReply) throw new SelfhostMvpError('Lowering headers require a delta session');
	if (options.compileSyntax && !options.loweringHeaders) throw new SelfhostMvpError('Syntax packets require lowering headers');
	const encodeDelta = options.deltaReply ? createDeltaEncoder(compileChecked, options.compileSyntax) : undefined;
	const bodiesEnabled = options.reuseModuleBodies === true;
	if (options.deltaReply && !bodiesEnabled) throw new SelfhostMvpError('Delta replies require a checked body session');
	const loweringParses = options.reuseLoweringParses === true || bodiesEnabled;
	let previous: readonly CheckedPacket[] = [];
	let previousLoweringParses: readonly LoweringParsePacket[] = [];
	let previousBodies: readonly BodyPacket[] = [];
	let previousPublicAliases = false;
	let acceptedSnapshot: {
		readonly key: ReturnType<typeof projectRequestCacheKey>;
		readonly resultJson: string;
	} | undefined;
	const prepare = bindFrontend(parseSession);
	return {
		compile(value: unknown): ProjectCompilerResultV1 {
			const snapshot = acceptedSnapshot;
			const priorBodies = previousBodies;
			acceptedSnapshot = undefined;
			// Drop all body offers before validation. Exceptions and malformed
			// replies cannot leave an old offer live.
			previousBodies = [];
			const input = validateProjectCompilerInput(value);
			const frontend = prepare(input);
			const key = options.reuseUnchangedResult === true ? projectRequestCacheKey(frontend.request) : undefined;
			if (snapshot !== undefined && key !== undefined && frontend.parsedModules === 0
				&& sameProjectRequestCacheKey(snapshot.key, key)) {
				// Re-decode the validated snapshot so callers never share mutable outputs.
				const result = validateProjectCompilerResult(JSON.parse(snapshot.resultJson) as unknown, input);
				acceptedSnapshot = snapshot;
				previousBodies = priorBodies;
				return { ...result, stats: {
					parsedModules: 0,
					reusedParsedModules: frontend.packets.length,
					checkedModules: 0,
					reusedCheckedModules: previous.length,
					emittedModules: 0,
					reusedEmittedModules: result.emittedModules.length,
					invalidatedModules: 0,
				} };
			}
			const sources = new Map(input.sources.map(source => [source.path, source.text]));
			const prior = new Map(previous.map(packet => [packet.path, packet]));
			const offeredBodies = priorBodies.filter(packet => {
				const previousCheck = prior.get(packet.path);
				return previousCheck !== undefined && sources.get(packet.path) === previousCheck.text;
			});
			// Keep the full checked payload in this session. The kernel only
			// needs its key when it can reuse the corresponding emitted body.
			const compact = new Set(options.deltaReply ? offeredBodies.map(body => body.path) : []);
			const request = {
				schema: options.deltaReply ? 'virune.selfhost.project-checked.v4' : bodiesEnabled ? 'virune.selfhost.project-checked.v3'
					: loweringParses ? 'virune.selfhost.project-checked.v2' : 'virune.selfhost.project-checked.v1',
				frontend,
				// Keep the complete prior map for invalidation accounting. The kernel
				// can only reuse a check for identical source at the same path.
				checks: previous.filter(packet => sources.get(packet.path) === packet.text)
					.map(packet => compact.has(packet.path) ? { ...packet, checkedJson: '' } : packet),
				...(loweringParses ? { loweringParses: previousLoweringParses.filter(packet => sources.get(packet.path) === packet.text) } : {}),
				...(bodiesEnabled ? { bodies: offeredBodies } : {}),
			};
			const headerPaths = options.loweringHeaders ? new Set<string>() : undefined;
			const raw = encodeDelta && request.loweringParses && request.bodies
				? encodeDelta(frontend, request.checks, request.loweringParses, request.bodies, headerPaths, compact)
				: compileChecked(JSON.stringify(request));
			const encoded = unwrapResult(raw, 'Virune checked project build failed');
			const reply = object(JSON.parse(encoded) as unknown, '$');
			exactKeys(reply, [
				'resultJson', 'checks', ...(loweringParses ? ['loweringParses'] : []), ...(bodiesEnabled ? ['bodies'] : []),
			], '$');
			const references = options.deltaReply ? expandCheckedReferences(reply.checks, prior) : undefined;
			const resultJson = text(reply.resultJson, '$.resultJson');
			const result = validateProjectCompilerResult(JSON.parse(resultJson) as unknown, input);
			validateFrontendCounts(frontend, result);
			const checks = array(reply.checks, '$.checks').map((item, index) =>
				readCheckedPacket(item, sources, prior, index, result.accepted));
			assertCanonical(checks, packet => packet.path, '$.checks');
			const priorParses = new Map(previousLoweringParses.map(packet => [packet.path, packet]));
			const nextLoweringParses = loweringParses
				? array(reply.loweringParses, '$.loweringParses').map((item, index) =>
					readLoweringParsePacket(item, sources, priorParses, index, options.deltaReply === true, headerPaths, references))
				: [];
			if (loweringParses) {
				assertCanonical(nextLoweringParses, packet => packet.path, '$.loweringParses');
				if (nextLoweringParses.length !== (result.accepted ? sources.size : 0)) {
					throw new SelfhostMvpError('Lowering parse coverage contradicts the compilation result');
				}
				for (const [index, packet] of nextLoweringParses.entries()) {
					// Both arrays must be canonical and cover every accepted source.
					const check = checks[index];
					if (check?.path !== packet.path || check[declarations] !== packet[declarations]) {
						throw new SelfhostMvpError('Checked function declarations disagree with the lowering parse');
					}
					const cached = priorParses.get(packet.path);
					if (cached?.text === packet.text && cached.aliasesJson === packet.aliasesJson && cached.parsedJson !== packet.parsedJson) {
						throw new SelfhostMvpError('Lowering parse packet changed for identical parser inputs');
					}
				}
			}
			// V1's existing checked packet has no lowering-input evidence. For the
			// newly supported public alias case, it is deliberately cold.
			const publicAliases = result.exportedSymbols.some(item => item.declarationKind === 'TypeAliasDeclaration');
			const freshV1AliasChecks = !loweringParses && publicAliases;
			// A rejection can report checked work, but the existing reply deliberately
			// returns no lowering receipts. Only bound those hits by the exact old and
			// new check packets; never retain a check whose alias proof is unavailable.
			const rejectedAliasChecks = loweringParses && (publicAliases || previousPublicAliases) && !result.accepted;
			let priorCoverage = 0;
			let compatibleRejectedChecks = 0;
			const currentParses = new Map(nextLoweringParses.map(packet => [packet.path, packet]));
			const rechecked = new Set<string>();
			const reusedChecks = new Set<string>();
			let reused = 0;
			let invalidatedModules = 0;
			for (const packet of checks) {
				const cached = prior.get(packet.path);
				if (cached === undefined) continue;
				if (rejectedAliasChecks) {
					priorCoverage++;
					if (cached.text === packet.text && cached.externalJson === packet.externalJson && cached.checkedJson === packet.checkedJson) {
						compatibleRejectedChecks++;
					}
					continue;
				}
				const oldParse = priorParses.get(packet.path);
				const currentParse = currentParses.get(packet.path);
				const sameLowering = !loweringParses || !result.accepted || (!publicAliases && oldParse === undefined) || (oldParse !== undefined && currentParse !== undefined
					&& oldParse.text === currentParse.text && oldParse.aliasesJson === currentParse.aliasesJson);
				if (!sameLowering && references?.has(packet.path)) {
					throw new SelfhostMvpError('Referenced check has different lowering inputs');
				}
				if (freshV1AliasChecks || !sameLowering || cached.text !== packet.text || cached.externalJson !== packet.externalJson) {
					invalidatedModules++;
					continue;
				}
				if (cached.checkedJson !== packet.checkedJson) throw new SelfhostMvpError('Checked packet changed for identical checker inputs');
				if (compact.has(packet.path) && !references?.has(packet.path)) {
					// A body miss requires fresh HIR. Validate the changed emitter
					// inputs against the receipt below on accepted builds.
					rechecked.add(packet.path);
					invalidatedModules++;
					continue;
				}
				reused++;
				reusedChecks.add(packet.path);
			}
			const { checkedModules, reusedCheckedModules } = result.stats;
			if (rejectedAliasChecks) {
				if (reusedCheckedModules > compatibleRejectedChecks) {
					throw new SelfhostMvpError('Rejected project claimed more hits than its compatible check packets');
				}
				reused = reusedCheckedModules;
				invalidatedModules = priorCoverage - reused;
			}
			if ((references && references.size !== reusedCheckedModules) || reused !== reusedCheckedModules
				|| (checks.length === 0 ? result.accepted : checks.length !== checkedModules + reusedCheckedModules)) {
				throw new SelfhostMvpError('Checked project coverage contradicts the returned checker packets');
			}
			const nextBodies: BodyPacket[] = [];
			if (bodiesEnabled) {
				const bodies = array(reply.bodies, '$.bodies').map(readBodyPacket);
				assertCanonical(bodies, packet => packet.path, '$.bodies');
				if (bodies.length !== (result.accepted ? sources.size : 0)) {
					throw new SelfhostMvpError('Module body receipts must cover exactly the accepted output');
				}
				const currentChecks = new Map(checks.map(packet => [packet.path, packet]));
				const emittedSources = new Map(result.emittedModules.map(module => [module.sourcePath, module.code]));
				const offered = new Map(offeredBodies.map(packet => [packet.path, packet]));
				for (const body of bodies) {
					const current = currentChecks.get(body.path);
					const emittedCode = emittedSources.get(body.path);
					if (current === undefined || emittedCode === undefined) {
						throw new SelfhostMvpError('Module body receipt lacks its current checker packet or emitted module');
					}
					const old = prior.get(body.path);
					const cached = offered.get(body.path);
					const identicalExports = cached !== undefined
						&& body.jsExportsJson === cached.jsExportsJson && body.nativeExportsJson === cached.nativeExportsJson;
					if (compact.has(body.path) && references?.has(body.path) && !identicalExports) {
						throw new SelfhostMvpError('Compact check referenced without a matching body');
					}
					if (rechecked.has(body.path) && identicalExports) {
						throw new SelfhostMvpError('Compact check was recomputed for identical body inputs');
					}
					const expectedReuse = reusedChecks.has(body.path) && old !== undefined && current.text === old.text
						&& current.externalJson === old.externalJson && current.checkedJson === old.checkedJson
						&& identicalExports;
					if (body.reused !== expectedReuse || (expectedReuse && body.codeBody !== cached.codeBody)) {
						throw new SelfhostMvpError('Module body receipt contradicts the validated session state');
					}
					const emittedBody = checkedEmittedBody(emittedCode, body.path);
					if (emittedBody !== undefined && emittedBody !== body.codeBody) {
						throw new SelfhostMvpError('Module body receipt does not match the full emitted body');
					}
					// Unknown shapes and valid empty bodies confer no reuse.
					if (emittedBody) nextBodies.push(body);
				}
			}
			// Rejections return neither bodies nor lowering parses. Only V4
			// references attest to an exact prior check across the edit. Keep
			// the old validated packets for those paths, never rejected output.
			// Alias-dependent rejections lack the required lowering proof.
			if (!result.accepted && references && !rejectedAliasChecks) {
				const retained = (packet: { readonly path: string }) =>
					references.has(packet.path) && reusedChecks.has(packet.path);
				previousBodies = offeredBodies.filter(retained);
				previousLoweringParses = previousLoweringParses.filter(retained);
			} else {
				previousBodies = nextBodies;
				previousLoweringParses = nextLoweringParses;
			}
			previous = freshV1AliasChecks || rejectedAliasChecks ? [] : checks;
			previousPublicAliases = result.accepted && publicAliases;
			if (key !== undefined && result.accepted && !freshV1AliasChecks) acceptedSnapshot = { key, resultJson };
			return { ...result, stats: { ...result.stats, invalidatedModules } };
		},
	};
}

function checkedEmittedBody(code: string, path: string): string | undefined {
	// emitFunction is the first body line, including for exported/async functions.
	// Its task-context parameter distinguishes it from the preamble FFI helper.
	// splitLines/appendLines preserve the LF-terminated body exactly.
	const first = /(?:^|\n)(?=(?:export )?(?:async )?function [^\n(]+\([^\n]*\$ctx = rootTaskContext\(\)\) \{\n)/u.exec(code);
	const start = first === null ? code.length : first.index + first[0].length;
	const preamble = code.slice(0, start);
	if (!preamble.startsWith(BASE_RUNTIME_IMPORT_LINE + '\n')) return;
	// Only the known modulePreamble and record declaration shapes may precede
	// that boundary. A new output shape keeps ordinary output, but cannot mint
	// a receipt on the strength of a later function with a matching header.
	let expectedRecordExport: string | undefined;
	for (const line of preamble.slice(BASE_RUNTIME_IMPORT_LINE.length + 1).split('\n')) {
		const expected = expectedRecordExport;
		expectedRecordExport = undefined;
		if (line.startsWith('// record ')) {
			const name = line.slice('// record '.length);
			if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)) return;
			const identity = JSON.stringify(`project:${path}#${name}`);
			expectedRecordExport = `export const ${safeName(name)} = Object.freeze({ name: ${JSON.stringify(name)}, typeId: ${identity} });`;
			continue;
		}
		if (line === '' || line === expected
			|| (line.startsWith('import { ') && line.endsWith(';'))
			|| line === 'const $viruneEncodeSafeFfiValue = encodeFfiValue;'
			|| line === 'const $viruneValidateSafeFfiValue = validateFfiValue;'
			|| line === 'let $virunePanicConstructor;'
			|| line.startsWith('function $viruneExternalizeInteropError($error) { ')) continue;
		return;
	}
	return code.slice(start);
}

function readBodyPacket(value: unknown, index: number): BodyPacket {
	const at = `$.bodies[${index}]`;
	const raw = object(value, at);
	exactKeys(raw, ['path', 'jsExportsJson', 'nativeExportsJson', 'codeBody', 'reused'], at);
	const path = text(raw.path, `${at}.path`);
	const jsExportsJson = string(raw.jsExportsJson, `${at}.jsExportsJson`);
	const nativeExportsJson = string(raw.nativeExportsJson, `${at}.nativeExportsJson`);
	for (const [field, encoded] of [['jsExportsJson', jsExportsJson], ['nativeExportsJson', nativeExportsJson]] as const) {
		const fieldPath = `${at}.${field}`;
		for (const [i, item] of array(JSON.parse(encoded) as unknown, fieldPath).entries()) {
			text(item, `${fieldPath}[${i}]`);
		}
	}
	return { path, jsExportsJson, nativeExportsJson, codeBody: string(raw.codeBody, `${at}.codeBody`), reused: boolean(raw.reused, `${at}.reused`) };
}

// Expand only session-local references in the freshly decoded reply.
// A hit still goes through the normal packet reader and coverage checks.
function expandCheckedReferences(value: unknown, prior: ReadonlyMap<string, CheckedPacket>): Set<string> {
	const references = new Set<string>();
	for (const [index, item] of array(value, '$.checks').entries()) {
		const at = `$.checks[${index}]`;
		const raw = object(item, at);
		if (raw.checkedJson !== '') continue;
		const path = string(raw.path, `${at}.path`);
		const cached = prior.get(path);
		if (!cached || cached.text !== raw.text || cached.externalJson !== raw.externalJson) {
			throw new SelfhostMvpError(`${at} has no matching prior packet`);
		}
		raw.checkedJson = cached.checkedJson;
		references.add(path);
	}
	return references;
}

function readLoweringParsePacket(
	value: unknown,
	sources: ReadonlyMap<string, string>,
	prior: ReadonlyMap<string, LoweringParsePacket>,
	index: number,
	deltaReply: boolean,
	headerPaths: ReadonlySet<string> | undefined,
	references: ReadonlySet<string> | undefined,
): LoweringParsePacket {
	const at = `$.loweringParses[${index}]`;
	const raw = object(value, at);
	exactKeys(raw, ['path', 'text', 'aliasesJson', 'parsedJson'], at);
	const path = string(raw.path, `${at}.path`);
	const source = string(raw.text, `${at}.text`);
	if (sources.get(path) !== source) throw new SelfhostMvpError(`${at} does not match an exact current source`);
	const aliasesJson = string(raw.aliasesJson, `${at}.aliasesJson`);
	const parsedJson = string(raw.parsedJson, `${at}.parsedJson`);
	const cached = prior.get(path);
	if (deltaReply && parsedJson === '') {
		if (headerPaths?.has(path) && !references?.has(path)) {
			throw new SelfhostMvpError(at + ' requires a complete lowering parse after a header miss');
		}
		if (cached?.text !== source || cached.aliasesJson !== aliasesJson) throw new SelfhostMvpError(`${at} has no matching prior packet`);
		return cached;
	}
	// The envelope and current source were checked above. Only identical payloads
	// already validated in this artifact-bound session can skip decoding again.
	if (cached?.text === source && cached.aliasesJson === aliasesJson && cached.parsedJson === parsedJson) return cached;
	const aliases = array(JSON.parse(aliasesJson) as unknown, `${at}.aliasesJson`);
	if (aliases.length % 2 !== 0) throw new SelfhostMvpError(`${at} must contain alias name/target pairs`);
	for (const [index, alias] of aliases.entries()) text(alias, `${at}.aliasesJson[${index}]`);
	const parsed = object(JSON.parse(parsedJson) as unknown, `${at}.parsedJson`);
	exactKeys(parsed, ['parsedModule', 'diagnostics'], `${at}.parsedJson`);
	if (array(parsed.diagnostics, `${at}.parsedJson.diagnostics`).length !== 0) {
		throw new SelfhostMvpError(`${at} cannot cache a rejected lowering parse`);
	}
	const modulePath = `${at}.parsedJson.parsedModule`;
	const module = successfulModule(parsed.parsedModule, modulePath);
	exactKeys(module, ['imports', 'functions'], modulePath);
	const imports = array(module.imports, `${modulePath}.imports`);
	const header: unknown[] | undefined = headerPaths ? [] : undefined;
	const signature = functionDeclarations(module, modulePath, parsedStatements, undefined, header);
	const encodedHeader = header
		? JSON.stringify({ path, text: source, aliasesJson, imports, functions: header })
		: undefined;
	return { path, text: source, aliasesJson, parsedJson, [declarations]: signature, [loweringHeader]: encodedHeader };
}

function validateArenaReferences(value: unknown, limit: number, path: string): void {
	const ids = array(value, path);
	for (let i = 0; i < ids.length; i++) {
		const id = ids[i];
		if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id >= limit) {
			throw new SelfhostMvpError(`${path}[${i}] must reference an existing arena entry below ${limit}`);
		}
	}
}

// The wire variants in model.virune differ where checking inserts a type.
// Nested blocks are built before their containing statement in both arenas.
type StatementLayouts = ReadonlyMap<string, readonly [arity: number, expression: number | null, ...blocks: number[]]>;
const parsedStatements: StatementLayouts = new Map([
	['LetValue', [5, 3]], ['AssignValue', [3, 1]], ['ForValue', [4, 1, 2]],
	['WhileValue', [3, 0, 1]], ['IfValue', [4, 0, 1, 2]], ['ReturnValue', [2, 0]],
	['BreakValue', [1, null]], ['ContinueValue', [1, null]],
	['DiscardValue', [2, 0]],
	['CallStatement', [2, 0]],
]);
const checkedStatements: StatementLayouts = new Map([
	['HirLet', [5, 3]], ['HirAssign', [4, 2]], ['HirFor', [5, 2, 3]],
	['HirWhile', [3, 0, 1]], ['HirIf', [4, 0, 1, 2]], ['HirReturn', [2, 0]],
	['HirBreak', [1, null]], ['HirContinue', [1, null]],
	['HirDiscard', [2, 0]],
	['HirCallStatement', [2, 0]],
]);

function validateStatement(value: unknown, layouts: StatementLayouts, index: number, expressions: number, path: string): void {
	const statement = object(value, path);
	exactKeys(statement, ['tag', 'values'], path);
	const layout = layouts.get(text(statement.tag, `${path}.tag`));
	const values = array(statement.values, `${path}.values`);
	if (!layout || values.length !== layout[0]) throw new SelfhostMvpError(`${path} has an invalid statement variant or arity`);
	const expression = layout[1];
	if (expression !== null) {
		const location = `${path}.values[${expression}]`;
		if (integer(values[expression], location, 0) >= expressions) throw new SelfhostMvpError(`${location} must reference an existing expression`);
	}
	for (let i = 2; i < layout.length; i++) {
		const block = layout[i]!;
		validateArenaReferences(values[block], index, `${path}.values[${block}]`);
	}
}

type ArenaNode = { readonly kind?: unknown; readonly children: readonly number[] };

function validateExpressionArena(values: readonly unknown[], path: string): asserts values is readonly ArenaNode[] {
	// Both builders append parents after their children. Backward edges
	// alone are sufficient to exclude cycles without a recursive walk.
	for (let i = 0; i < values.length; i++) {
		const location = path + '[' + i + ']';
		const expression = object(values[i], location);
		validateArenaReferences(expression.children, i, location + '.children');
	}
}

// The Kernel uses type applications to select dependencies on visible
// declarations. Keep their entire syntax subgraphs, without resolving names
// in the Host. A reverse scan includes every child before ids are remapped.
function applicationSyntax(arena: readonly ArenaNode[]): ArenaNode[] {
	let selected: Set<number> | undefined;
	for (let i = arena.length - 1; i >= 0; i--) {
		const node = arena[i]!;
		if (node.kind !== 'typeApply' && !selected?.has(i)) continue;
		selected ??= new Set();
		selected.add(i);
		for (const child of node.children) selected.add(child);
	}
	if (!selected) return [];
	const ids = new Map<number, number>();
	const nodes: ArenaNode[] = [];
	for (let i = 0; i < arena.length; i++) {
		if (!selected.has(i)) continue;
		const node = arena[i]!;
		ids.set(i, nodes.length);
		nodes.push({ ...node, children: node.children.map(child => ids.get(child)!) });
	}
	return nodes;
}

// checkFunction preserves these fields in order. The expression and statement
// arenas can differ after checking and are not declaration identity.
function functionDeclarations(
	module: Record<string, unknown>, at: string, layouts: StatementLayouts,
	publicNames?: string[],
	header?: unknown[],
): string {
	return JSON.stringify(array(module.functions, `${at}.functions`).map((value, index) => {
		const path = `${at}.functions[${index}]`;
		const fn = object(value, path);
		exactKeys(fn, ['isPublic', 'isAsync', 'name', 'parameters', 'returnType', 'expressions', 'statementIds', 'statements', 'span'], path);
		const expressions = array(fn.expressions, path + '.expressions');
		validateExpressionArena(expressions, path + '.expressions');
		const statements = array(fn.statements, `${path}.statements`);
		for (let i = 0; i < statements.length; i++) {
			validateStatement(statements[i], layouts, i, expressions.length, `${path}.statements[${i}]`);
		}
		validateArenaReferences(fn.statementIds, statements.length, `${path}.statementIds`);
		const parameters = array(fn.parameters, `${path}.parameters`).map((item, i) => {
			const location = `${path}.parameters[${i}]`;
			const parameter = object(item, location);
			exactKeys(parameter, ['name', 'valueType', 'span'], location);
			return [text(parameter.name, location), object(parameter.valueType, location), validateSpan(parameter.span, location)];
		});
		const name = text(fn.name, path);
		const isPublic = boolean(fn.isPublic, path);
		if (isPublic) publicNames?.push(name);
		header?.push({
			isPublic, isAsync: fn.isAsync, name, parameters: fn.parameters, returnType: fn.returnType,
			applications: applicationSyntax(expressions), span: fn.span,
		});
		return [name, isPublic, boolean(fn.isAsync, path),
			parameters, object(fn.returnType, path), validateSpan(fn.span, path)];
	}));
}

function successfulModule(value: unknown, modulePath: string): Record<string, unknown> {
	let module = object(value, modulePath);
	// Legacy JSON encodes Optional as value-or-null; self-emitted JSON preserves the tag.
	if (Object.hasOwn(module, 'tag')) {
		exactKeys(module, ['tag', 'values'], modulePath);
		const values = array(module.values, `${modulePath}.values`);
		if (module.tag !== 'Some' || values.length !== 1) {
			throw new SelfhostMvpError(`${modulePath} must contain exactly one successful module`);
		}
		module = object(values[0], `${modulePath}.values[0]`);
	}
	return module;
}

function readCheckedPacket(
	value: unknown,
	sources: ReadonlyMap<string, string>,
	prior: ReadonlyMap<string, CheckedPacket>,
	index: number,
	accepted: boolean,
): CheckedPacket {
	const at = `$.checks[${index}]`;
	const raw = object(value, at);
	exactKeys(raw, ['path', 'text', 'externalJson', 'checkedJson'], at);
	const path = string(raw.path, `${at}.path`);
	const source = string(raw.text, `${at}.text`);
	if (sources.get(path) !== source) throw new SelfhostMvpError(`${at} does not match an exact current source`);
	const externalJson = string(raw.externalJson, `${at}.externalJson`);
	const checkedJson = string(raw.checkedJson, `${at}.checkedJson`);
	const cached = prior.get(path);
	// A diagnostic in one module does not invalidate successful HIR in
	// its siblings. Only successful packets have a validated declaration
	// signature. An accepted reply must never inherit a failed check.
	if (cached?.text === source && cached.externalJson === externalJson && cached.checkedJson === checkedJson
		&& (!accepted || cached[declarations] !== undefined)) return cached;
	array(JSON.parse(externalJson) as unknown, `${at}.externalJson`);
	const checked = object(JSON.parse(checkedJson) as unknown, `${at}.checkedJson`);
	exactKeys(checked, ['hirModule', 'diagnostics', 'exports'], `${at}.checkedJson`);
	const diagnostics = array(checked.diagnostics, `${at}.checkedJson.diagnostics`);
	const modulePath = `${at}.checkedJson.hirModule`;
	let signature: string | undefined;
	const publicNames: string[] = [];
	if (diagnostics.length === 0) {
		const module = successfulModule(checked.hirModule, modulePath);
		exactKeys(module, ['functions'], modulePath);
		signature = functionDeclarations(module, modulePath, checkedStatements, publicNames);
	} else if (accepted) {
		throw new SelfhostMvpError(`${at} cannot cache checker diagnostics for an accepted project`);
	} else if (checked.hirModule !== null) {
		const absent = object(checked.hirModule, modulePath);
		exactKeys(absent, ['tag', 'values'], modulePath);
		if (absent.tag !== 'None' || array(absent.values, `${modulePath}.values`).length !== 0) {
			throw new SelfhostMvpError(`${modulePath} must be absent for a failed check`);
		}
	}
	// sourceExports walks public functions in source order. Failed checks
	// may still report exports but have no successful HIR to compare.
	const exportPath = `${at}.checkedJson.exports`;
	const exported = array(checked.exports, exportPath);
	if (signature !== undefined && exported.length !== publicNames.length) {
		throw new SelfhostMvpError(`${exportPath} does not cover public function declarations`);
	}
	for (const [i, value] of exported.entries()) {
		const location = `${exportPath}[${i}]`;
		const item = object(value, location);
		exactKeys(item, ['name', 'declarationKind'], location);
		const name = text(item.name, location);
		if (item.declarationKind !== 'FunctionDeclaration' || (signature !== undefined && name !== publicNames[i])) {
			throw new SelfhostMvpError(`${location} contradicts public function declarations`);
		}
	}
	return { path, text: source, externalJson, checkedJson, [declarations]: signature };
}

function validateProjectCompilerInput(value: unknown): KernelInputV1 {
	const input = validateKernelInput(value);
	if (input.platform !== 'node') {
		throw new SelfhostMvpError('Project compiler capability v1 requires the node platform');
	}
	if (input.interopManifest.modules.length !== 0) {
		throw new SelfhostMvpError('Project compiler capability v1 does not accept JavaScript interop yet');
	}
	if (input.emit.sourceMap) {
		throw new SelfhostMvpError('Project compiler capability v1 requires source maps to be disabled');
	}
	if (!input.emit.sourcesContent) {
		throw new SelfhostMvpError('Project compiler capability v1 requires sourcesContent');
	}
	return input;
}

function validateCapability(value: unknown): ProjectCompilerCapabilityV1 {
	const record = object(value, '$');
	exactKeys(record, ['contractVersion', 'ready', 'requestSchema', 'resultSchema', 'blockers'], '$');
	if (record.contractVersion !== PROJECT_COMPILER_CONTRACT_VERSION) {
		throw new SelfhostMvpError('$.contractVersion must be project compiler contract version 1');
	}
	if (record.requestSchema !== PROJECT_COMPILER_REQUEST_SCHEMA) {
		throw new SelfhostMvpError(`$.requestSchema must be ${PROJECT_COMPILER_REQUEST_SCHEMA}`);
	}
	if (record.resultSchema !== PROJECT_COMPILER_RESULT_SCHEMA) {
		throw new SelfhostMvpError(`$.resultSchema must be ${PROJECT_COMPILER_RESULT_SCHEMA}`);
	}
	if (typeof record.ready !== 'boolean') throw new SelfhostMvpError('$.ready must be boolean');
	if (!Array.isArray(record.blockers)) throw new SelfhostMvpError('$.blockers must be an array');
	const blockers = record.blockers.map((item, index) => text(item, `$.blockers[${index}]`));
	assertCanonical(blockers, item => item, '$.blockers');
	if (record.ready && blockers.length > 0) throw new SelfhostMvpError('ready capability cannot contain blockers');
	if (!record.ready && blockers.length === 0) throw new SelfhostMvpError('non-ready capability must contain a blocker');
	return {
		contractVersion: PROJECT_COMPILER_CONTRACT_VERSION,
		ready: record.ready,
		requestSchema: PROJECT_COMPILER_REQUEST_SCHEMA,
		resultSchema: PROJECT_COMPILER_RESULT_SCHEMA,
		blockers,
	};
}

function validateProjectCompilerResult(
	value: unknown,
	input: KernelInputV1,
): ProjectCompilerResultV1 {
	const record = object(value, '$');
	exactKeys(record, [
		'contractVersion',
		'languageVersion',
		'platform',
		'entryPath',
		'accepted',
		'diagnostics',
		'emittedModules',
		'dependencies',
		'exportedSymbols',
		'stats',
	], '$');
	if (record.contractVersion !== PROJECT_COMPILER_CONTRACT_VERSION) {
		throw new SelfhostMvpError('$.contractVersion must be project compiler contract version 1');
	}
	if (record.languageVersion !== KERNEL_LANGUAGE_VERSION) {
		throw new SelfhostMvpError(`$.languageVersion must be ${KERNEL_LANGUAGE_VERSION}`);
	}
	if (record.platform !== 'node') throw new SelfhostMvpError('$.platform must be node');
	const entryPath = canonicalPath(record.entryPath, '$.entryPath');
	if (entryPath !== input.entryPath) throw new SelfhostMvpError('$.entryPath must match the request entryPath');
	if (typeof record.accepted !== 'boolean') throw new SelfhostMvpError('$.accepted must be boolean');
	const diagnostics = array(record.diagnostics, '$.diagnostics')
		.map((item, index) => validateDiagnostic(item, `$.diagnostics[${index}]`));
	const emittedModules = array(record.emittedModules, '$.emittedModules')
		.map((item, index) => validateEmittedModule(item, `$.emittedModules[${index}]`));
	const dependencies = array(record.dependencies, '$.dependencies')
		.map((item, index) => validateDependency(item, `$.dependencies[${index}]`));
	const exportedSymbols = array(record.exportedSymbols, '$.exportedSymbols')
		.map((item, index) => validateExportedSymbol(item, `$.exportedSymbols[${index}]`));
	const stats = validateStats(record.stats, '$.stats');

	const sourceLengths = new Map(input.sources.map(source => [source.path, source.text.length]));
	for (const diagnostic of diagnostics) {
		if (diagnostic.sourcePath === null) continue;
		const length = assertRequestSource(diagnostic.sourcePath, sourceLengths, '$.diagnostics sourcePath');
		if (diagnostic.span.end.offset > length) {
			throw new SelfhostMvpError('Project diagnostic span exceeds its request source');
		}
	}
	for (const module of emittedModules) {
		assertRequestSource(module.sourcePath, sourceLengths, '$.emittedModules sourcePath');
	}
	if (record.accepted) {
		const emittedPaths = new Set(emittedModules.map(item => item.sourcePath));
		if (emittedPaths.size !== emittedModules.length) {
			throw new SelfhostMvpError('Duplicate emitted source in accepted project result');
		}
		if (emittedPaths.size !== sourceLengths.size) {
			throw new SelfhostMvpError('Accepted project lacks an emitted module for a request source');
		}
	}
	const resolvedByLocation = new Map<string, string | null>();
	for (const dependency of dependencies) {
		assertRequestSource(dependency.modulePath, sourceLengths, '$.dependencies modulePath');
		if (dependency.sourceKind === 'virune' && dependency.resolvedPath !== null) {
			assertRequestSource(dependency.resolvedPath, sourceLengths, '$.dependencies resolvedPath');
		}
		const location = dependencyLocationKey(dependency);
		const previousPath = resolvedByLocation.get(location);
		if (previousPath !== undefined && previousPath !== dependency.resolvedPath) {
			throw new SelfhostMvpError('$.dependencies disagree on resolvedPath for the same import location');
		}
		if (record.accepted && dependency.sourceKind === 'virune') {
			if (dependency.resolvedPath === null) {
				throw new SelfhostMvpError('Accepted project has an unresolved Virune dependency');
			}
			if (dependency.modulePath === dependency.resolvedPath) {
				throw new SelfhostMvpError('Accepted project has a Virune self-import');
			}
		}
		resolvedByLocation.set(location, dependency.resolvedPath);
	}
	for (const symbol of exportedSymbols) {
		assertRequestSource(symbol.modulePath, sourceLengths, '$.exportedSymbols modulePath');
	}

	assertCanonical(diagnostics, diagnosticKey, '$.diagnostics');
	assertCanonical(emittedModules, item => item.outputPath, '$.emittedModules');
	assertCanonical(
		dependencies,
		item => `${dependencyLocationKey(item)}\0${Number(item.typeOnly)}\0${Number(item.public)}`,
		'$.dependencies',
	);
	assertCanonical(
		exportedSymbols,
		item => `${item.modulePath}\0${item.name}\0${item.declarationKind}`,
		'$.exportedSymbols',
	);
	const parsedModuleCount = stats.parsedModules + stats.reusedParsedModules;
	if (parsedModuleCount !== input.sources.length) {
		throw new SelfhostMvpError('parsed and reused parsed module counts must cover every request source');
	}
	const checkedModuleCount = stats.checkedModules + stats.reusedCheckedModules;
	if (checkedModuleCount > parsedModuleCount) {
		throw new SelfhostMvpError('checked and reused checked module counts cannot exceed parsed module counts');
	}
	if (record.accepted && checkedModuleCount !== input.sources.length) {
		throw new SelfhostMvpError('accepted result must check every request source');
	}
	if (stats.emittedModules !== emittedModules.length) {
		throw new SelfhostMvpError('$.stats.emittedModules must match $.emittedModules length');
	}
	if (stats.invalidatedModules > input.sources.length) {
		throw new SelfhostMvpError('$.stats.invalidatedModules cannot exceed request source count');
	}
	if (record.accepted && diagnostics.some(item => item.severity === 'error')) {
		throw new SelfhostMvpError('accepted project compiler result cannot contain errors');
	}
	if (!record.accepted && diagnostics.length === 0) {
		throw new SelfhostMvpError('rejected project compiler result must contain a diagnostic');
	}
	if (!record.accepted && emittedModules.length !== 0) {
		throw new SelfhostMvpError('rejected project compiler result cannot emit modules');
	}
	return {
		contractVersion: PROJECT_COMPILER_CONTRACT_VERSION,
		languageVersion: KERNEL_LANGUAGE_VERSION,
		platform: 'node',
		entryPath,
		accepted: record.accepted,
		diagnostics,
		emittedModules,
		dependencies,
		exportedSymbols,
		stats,
	};
}

function assertRequestSource(
	value: string,
	sourceLengths: ReadonlyMap<string, number>,
	path: string,
): number {
	const length = sourceLengths.get(value);
	if (length === undefined) throw new SelfhostMvpError(`${path} must identify a request source`);
	return length;
}

function validateDiagnostic(value: unknown, path: string): ProjectCompilerDiagnosticV1 {
	const record = object(value, path);
	exactKeys(record, ['code', 'severity', 'message', 'sourcePath', 'span', 'notes'], path);
	if (record.severity !== 'error') throw new SelfhostMvpError(`${path}.severity must be error`);
	const sourcePath = record.sourcePath === null
		? null
		: canonicalPath(record.sourcePath, `${path}.sourcePath`);
	return {
		code: text(record.code, `${path}.code`),
		severity: 'error',
		message: text(record.message, `${path}.message`),
		sourcePath,
		span: validateSpan(record.span, `${path}.span`),
		notes: array(record.notes, `${path}.notes`).map((item, index) => text(item, `${path}.notes[${index}]`)),
	};
}

function validateSpan(value: unknown, path: string): ProjectCompilerSpanV1 {
	const record = object(value, path);
	exactKeys(record, ['start', 'end'], path);
	const start = validatePosition(record.start, `${path}.start`);
	const end = validatePosition(record.end, `${path}.end`);
	if (end.offset < start.offset) throw new SelfhostMvpError(`${path}.end must not precede start`);
	return { start, end };
}

function validatePosition(value: unknown, path: string): ProjectCompilerPositionV1 {
	const record = object(value, path);
	exactKeys(record, ['offset', 'line', 'column'], path);
	return {
		offset: integer(record.offset, `${path}.offset`, 0),
		line: integer(record.line, `${path}.line`, 1),
		column: integer(record.column, `${path}.column`, 1),
	};
}

function validateEmittedModule(value: unknown, path: string): ProjectCompilerEmittedModuleV1 {
	const record = object(value, path);
	exactKeys(record, ['sourcePath', 'outputPath', 'code', 'sourceMap'], path);
	return {
		sourcePath: canonicalPath(record.sourcePath, `${path}.sourcePath`),
		outputPath: canonicalPath(record.outputPath, `${path}.outputPath`),
		code: string(record.code, `${path}.code`),
		sourceMap: string(record.sourceMap, `${path}.sourceMap`),
	};
}

function dependencyLocationKey(dependency: ProjectCompilerDependencyV1): string {
	return `${dependency.modulePath}\0${dependency.sourceKind}\0${dependency.specifier}`;
}

function validateDependency(value: unknown, path: string): ProjectCompilerDependencyV1 {
	const record = object(value, path);
	exactKeys(record, ['modulePath', 'sourceKind', 'specifier', 'resolvedPath', 'typeOnly', 'public'], path);
	if (record.sourceKind !== 'virune' && record.sourceKind !== 'javascript') {
		throw new SelfhostMvpError(`${path}.sourceKind must be virune or javascript`);
	}
	const resolvedPath = record.resolvedPath === null
		? null
		: canonicalPath(record.resolvedPath, `${path}.resolvedPath`);
	return {
		modulePath: canonicalPath(record.modulePath, `${path}.modulePath`),
		sourceKind: record.sourceKind,
		specifier: text(record.specifier, `${path}.specifier`),
		resolvedPath,
		typeOnly: boolean(record.typeOnly, `${path}.typeOnly`),
		public: boolean(record.public, `${path}.public`),
	};
}

function validateExportedSymbol(value: unknown, path: string): ProjectCompilerExportedSymbolV1 {
	const record = object(value, path);
	exactKeys(record, ['modulePath', 'name', 'declarationKind'], path);
	return {
		modulePath: canonicalPath(record.modulePath, `${path}.modulePath`),
		name: text(record.name, `${path}.name`),
		declarationKind: text(record.declarationKind, `${path}.declarationKind`),
	};
}

function validateStats(value: unknown, path: string): ProjectCompilerStatsV1 {
	const record = object(value, path);
	exactKeys(record, [
		'parsedModules',
		'reusedParsedModules',
		'checkedModules',
		'reusedCheckedModules',
		'emittedModules',
		'reusedEmittedModules',
		'invalidatedModules',
	], path);
	return {
		parsedModules: integer(record.parsedModules, `${path}.parsedModules`, 0),
		reusedParsedModules: integer(record.reusedParsedModules, `${path}.reusedParsedModules`, 0),
		checkedModules: integer(record.checkedModules, `${path}.checkedModules`, 0),
		reusedCheckedModules: integer(record.reusedCheckedModules, `${path}.reusedCheckedModules`, 0),
		emittedModules: integer(record.emittedModules, `${path}.emittedModules`, 0),
		reusedEmittedModules: integer(record.reusedEmittedModules, `${path}.reusedEmittedModules`, 0),
		invalidatedModules: integer(record.invalidatedModules, `${path}.invalidatedModules`, 0),
	};
}

function unwrapResult<T>(result: ViruneResultValue<T>, message: string): T {
	if (result === null || typeof result !== 'object') throw new SelfhostMvpError(`${message}: invalid Result object`);
	if (result.$tag !== 'Ok' && result.$tag !== 'Err') throw new SelfhostMvpError(`${message}: invalid Result tag`);
	if (!Array.isArray(result.$values) || result.$values.length !== 1) {
		throw new SelfhostMvpError(`${message}: invalid Result values`);
	}
	const value = result.$values[0];
	if (result.$tag === 'Ok') return value as T;
	throw new SelfhostMvpError(message, value);
}

function object(value: unknown, path: string): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new SelfhostMvpError(`${path} must be an object`);
	}
	return value as Record<string, unknown>;
}

function array(value: unknown, path: string): readonly unknown[] {
	if (!Array.isArray(value)) throw new SelfhostMvpError(`${path} must be an array`);
	return value;
}

function string(value: unknown, path: string): string {
	if (typeof value !== 'string') throw new SelfhostMvpError(`${path} must be a string`);
	return value;
}

function text(value: unknown, path: string): string {
	const result = string(value, path);
	if (result.length === 0) throw new SelfhostMvpError(`${path} must be non-empty string`);
	return result;
}

function boolean(value: unknown, path: string): boolean {
	if (typeof value !== 'boolean') throw new SelfhostMvpError(`${path} must be boolean`);
	return value;
}

function integer(value: unknown, path: string, minimum: number): number {
	if (!Number.isInteger(value) || (value as number) < minimum) {
		throw new SelfhostMvpError(`${path} must be an integer >= ${minimum}`);
	}
	return value as number;
}

function canonicalPath(value: unknown, path: string): string {
	try {
		return normalizeKernelPath(string(value, path), path);
	} catch (error) {
		throw new SelfhostMvpError(error instanceof Error ? error.message : `${path} must be a canonical path`);
	}
}

function diagnosticKey(value: ProjectCompilerDiagnosticV1): string {
	return [
		value.sourcePath ?? '',
		sortableInteger(value.span.start.offset),
		sortableInteger(value.span.end.offset),
		sortableInteger(value.span.start.line),
		sortableInteger(value.span.start.column),
		sortableInteger(value.span.end.line),
		sortableInteger(value.span.end.column),
		value.code,
		value.message,
		value.notes.join('\0'),
	].join('\0');
}

function sortableInteger(value: number): string {
	return value.toString().padStart(16, '0');
}

function assertCanonical<T>(values: readonly T[], key: (value: T) => string, path: string): void {
	let previous: string | undefined;
	for (const value of values) {
		const current = key(value);
		if (previous !== undefined && previous >= current) {
			// Preserve duplicate diagnostics even for unsorted, non-adjacent repeats.
			if (previous === current || new Set(values.map(key)).size !== values.length) {
				throw new SelfhostMvpError(`${path} must be unique`);
			}
			throw new SelfhostMvpError(`${path} must be sorted`);
		}
		previous = current;
	}
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], path: string): void {
	// Object.keys is unique, so equal lengths and inclusion prove the
	// same key set. Only sort when rendering a validation error.
	const actual = Object.keys(value);
	if (actual.length === keys.length && actual.every(key => keys.includes(key))) return;
	const expected = [...keys].sort(compareText);
	throw new SelfhostMvpError(`${path} keys must be exactly ${expected.join(', ')}`);
}
