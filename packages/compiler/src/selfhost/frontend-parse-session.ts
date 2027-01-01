import { validateKernelInput } from './contract.js';
import type { ViruneResultValue } from './mvp-adapter.js';

export const FRONTEND_PARSE_SESSION_VERSION = 'virune.selfhost.frontend-parse-session.v1' as const;

// Independently validate expected record metadata even when the emitted
// reply and its public symbol list omit the same descriptor. Keep the
// source-derived names off the serialized Kernel request.
export const internalRecordNames = Symbol('validated internal records');
export const publicRecordNames = Symbol('validated public records');
// Syntactic omission is established independently of a checked reply.
export const inferredResultNames = Symbol('private expression results');

export interface FrontendParseSession {
	readonly parseRevision: (input: unknown) => FrontendParseRevision;
}

interface FrontendParseRevision {
	readonly schema: typeof FRONTEND_PARSE_SESSION_VERSION;
	readonly artifactSha256: string;
	readonly modules: ReadonlyArray<{
		readonly path: string;
		readonly parseJson: string;
		readonly [internalRecordNames]?: readonly string[] | undefined;
		readonly [publicRecordNames]?: readonly string[] | undefined;
		readonly [inferredResultNames]?: readonly string[] | undefined;
	}>;
	readonly parsedModules: number;
	readonly reusedParsedModules: number;
}

interface ParsedSource {
	readonly text: string;
	readonly parseJson: string;
	readonly internalRecords: readonly string[] | undefined;
	readonly publicRecords: readonly string[] | undefined;
	readonly inferredResults: readonly string[] | undefined;
}

/**
 * A frontend-only internal capability. No caller can inject or restore a cache.
 * The materialization owner supplies a single verified parser and closes sessions
 * on disposal. Link, check, lowering and emission do not consume these packets.
 */
export function createFrontendParseSession(
	artifactSha256: string,
	parseFrontend: (source: string) => ViruneResultValue<string>,
	assertActive: () => void,
): FrontendParseSession {
	let projectIdentity: string | undefined;
	let previous = new Map<string, ParsedSource>();

	return {
		parseRevision(value) {
			assertActive();
			const { sources, ...project } = validateKernelInput(value);
			if (project.platform !== 'node' || project.interopManifest.modules.length !== 0
				|| project.emit.sourceMap || !project.emit.sourcesContent) {
				throw new Error('Frontend parse session requires the Self-host project profile');
			}
			const identity = JSON.stringify(project);
			if (projectIdentity !== undefined && identity !== projectIdentity) {
				throw new Error('Frontend parse session project profile changed; open a new session');
			}

			const current = new Map<string, ParsedSource>();
			let parsedModules = 0;
			let reusedParsedModules = 0;
			const canonicalSources = [...sources].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
			for (const source of canonicalSources) {
				const cached = previous.get(source.path);
				if (cached?.text === source.text) {
					current.set(source.path, cached);
					reusedParsedModules++;
					continue;
				}
				current.set(source.path, validatedSource(parseFrontend(source.text), source.text));
				parsedModules++;
			}

			// Commit only complete validated revisions, pruning deleted entries.
			previous = current;
			projectIdentity = identity;
			return {
				schema: FRONTEND_PARSE_SESSION_VERSION,
				artifactSha256,
				modules: Array.from(current, ([path, source]) => ({
					path, parseJson: source.parseJson, [internalRecordNames]: source.internalRecords, [publicRecordNames]: source.publicRecords, [inferredResultNames]: source.inferredResults,
				})),
				parsedModules,
				reusedParsedModules,
			};
		},
	};
}

function validatedSource(result: ViruneResultValue<string>, source: string): ParsedSource {
	if (result?.$tag !== 'Ok' || !Array.isArray(result.$values)
		|| result.$values.length !== 1 || typeof result.$values[0] !== 'string') {
		throw new Error('Self-host frontend parser did not return one JSON packet');
	}
	const parseJson = result.$values[0];
	const packet: unknown = JSON.parse(parseJson);
	const record = exactRecord(packet, ['accepted', 'root', 'nodes', 'diagnostics']);
	if (typeof record.accepted !== 'boolean' || !integer(record.root)
		|| !Array.isArray(record.nodes) || !Array.isArray(record.diagnostics)) {
		throw new Error('Malformed Self-host frontend parser packet');
	}
	// hasInternalModifier in packageDeclarations tests the start of each
	// top-level record. Frontend offsets count code points, including in comments.
	const records = record.accepted && source.includes('record');
	const internal = records && source.includes('internal') ? new Set<number>() : undefined;
	const publicOffsets = records && source.includes('pub') ? new Set<number>() : undefined;
	const validateSpan = spanValidator(source, internal, publicOffsets);
	let names: Map<number, { readonly name: string; readonly public: boolean }> | undefined;
	let internalRecords: string[] | undefined;
	let publicRecords: string[] | undefined;
	let inferredResults: string[] | undefined;
	const nodes: readonly unknown[] = record.nodes;
	if (nodes.length === 0 || record.root !== nodes.length - 1) {
		throw new Error('Malformed Self-host frontend AST root');
	}
	for (const [index, value] of nodes.entries()) {
		const node = exactRecord(value, ['id', 'kind', 'text', 'span', 'children', 'documentation']);
		if (node.id !== index || typeof node.kind !== 'string' || node.kind.length === 0
			|| ((index === record.root) !== (node.kind === 'Module')) || typeof node.text !== 'string'
			|| !Array.isArray(node.children) || !validChildren(node.children, index, record.accepted)
			|| !Array.isArray(node.documentation) || !node.documentation.every(line => typeof line === 'string')) {
			throw new Error('Malformed Self-host frontend AST node');
		}
		const start = validateSpan(node.span);
		if (node.kind === 'RecordDeclaration') {
			if (publicOffsets?.has(start)) (names ??= new Map()).set(index, { name: node.text, public: true });
			else if (internal?.has(start)) (names ??= new Map()).set(index, { name: node.text, public: false });
		}
		if (index === record.root && record.accepted) {
			// Node shapes and backward references were validated above.
			for (const child of node.children) {
				const declaration = nodes[child] as { kind: string; text: string; children: number[] };
				if (declaration.kind !== 'FunctionDeclaration' || declaration.children.length !== 2) continue;
				const [parameters, body] = declaration.children;
				if ((nodes[parameters!] as { kind: string }).kind === 'Parameters' && (nodes[body!] as { kind: string }).kind !== 'Block') {
					(inferredResults ??= []).push(declaration.text);
				}
			}
		}
		if (index === record.root && names) {
			for (const child of node.children) {
				const recordName = names.get(child);
				if (recordName?.public === true) (publicRecords ??= []).push(recordName.name);
				else if (recordName !== undefined) (internalRecords ??= []).push(recordName.name);
			}
		}
	}
	const diagnostics: readonly unknown[] = record.diagnostics;
	for (const value of diagnostics) {
		const diagnostic = exactRecord(value, ['code', 'severity', 'message', 'span']);
		if (typeof diagnostic.code !== 'string' || diagnostic.code.length === 0 || diagnostic.severity !== 'error'
			|| typeof diagnostic.message !== 'string' || diagnostic.message.length === 0) {
			throw new Error('Malformed Self-host frontend parser diagnostic');
		}
		validateSpan(diagnostic.span);
	}
	if (record.accepted !== (diagnostics.length === 0)) {
		throw new Error('Self-host frontend acceptance contradicts its diagnostics');
	}
	return { text: source, parseJson, internalRecords: internalRecords && Object.freeze(internalRecords), publicRecords: publicRecords && Object.freeze(publicRecords), inferredResults: inferredResults && Object.freeze(inferredResults) };
}

function validChildren(children: readonly unknown[], nodeIndex: number, accepted: boolean): boolean {
	// Rejected packets may include the parser's -1 recovery sentinel. They
	// retain diagnostics but never reach the project link/check/emit phases.
	return children.every(child => (integer(child) && child < nodeIndex) || (!accepted && child === -1));
}

// Frontend offsets count code points. CRLF consumes two positions but starts
// one new line. A token boundary cannot fall between its two characters.
function spanValidator(source: string, internal: Set<number> | undefined, publicOffsets: Set<number> | undefined): (value: unknown) => number {
	const starts = [0];
	const ends: number[] = [];
	let offset = 0;
	let utf16 = 0;
	let previousCR = false;
	for (const character of source) {
		if (character === '\n') {
			ends.push(previousCR ? offset - 1 : offset);
			starts.push(offset + 1);
		}
		previousCR = character === '\r';
		if (internal && character === 'i' && source.startsWith('internal', utf16)) internal.add(offset);
		if (publicOffsets && character === 'p' && (source.startsWith('pub ', utf16) || source.startsWith('pub\t', utf16))) publicOffsets.add(offset);
		utf16 += character.length;
		offset++;
	}
	// A final CR pairs with the implicit LF. Other bare CRs are lexical
	// errors on the current line and have a normal one-character span.
	if (previousCR) {
		ends.push(offset - 1);
		starts.push(offset);
	}
	ends.push(offset);

	function position(value: unknown): number {
		const point = exactRecord(value, ['offset', 'line', 'column']);
		if (!integer(point.offset) || !integer(point.line) || !integer(point.column)
			|| point.line < 1 || point.line > starts.length || point.column < 1
			|| point.offset !== starts[point.line - 1]! + point.column - 1 || point.offset > ends[point.line - 1]!) {
			throw new Error('Malformed Self-host frontend parser position');
		}
		return point.offset;
	}
	return value => {
		const span = exactRecord(value, ['start', 'end']);
		const start = position(span.start);
		if (start > position(span.end)) throw new Error('Malformed Self-host frontend parser span');
		return start;
	};
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error('Expected Self-host frontend parser JSON object');
	}
	const record = value as Record<string, unknown>;
	if (Object.keys(record).length !== keys.length || !keys.every(key => Object.hasOwn(record, key))) {
		throw new Error('Unexpected Self-host frontend parser JSON fields');
	}
	return record;
}

function integer(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
