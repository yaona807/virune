import { validateKernelInput } from './contract.js';
import type { ViruneResultValue } from './mvp-adapter.js';

export const FRONTEND_PARSE_SESSION_VERSION = 'virune.selfhost.frontend-parse-session.v1' as const;

// Internal record declarations are absent from the public symbol list.
// As with checked function declarations, the Host keeps this validation
// data on a symbol so it never enters the serialized Kernel request.
export const internalRecordNames = Symbol('validated internal records');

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
	}>;
	readonly parsedModules: number;
	readonly reusedParsedModules: number;
}

interface ParsedSource {
	readonly text: string;
	readonly parseJson: string;
	readonly internalRecords: readonly string[] | undefined;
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
					path, parseJson: source.parseJson, [internalRecordNames]: source.internalRecords,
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
	const internal = record.accepted && source.includes('internal') && source.includes('record') ? new Set<number>() : undefined;
	const validateSpan = spanValidator(source, internal);
	let names: Map<number, string> | undefined;
	let internalRecords: string[] | undefined;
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
		if (node.kind === 'RecordDeclaration' && internal?.has(start)) (names ??= new Map()).set(index, node.text);
		if (index === record.root && names) {
			for (const child of node.children) {
				const name = names.get(child);
				if (name !== undefined) (internalRecords ??= []).push(name);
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
	return { text: source, parseJson, internalRecords: internalRecords && Object.freeze(internalRecords) };
}

function validChildren(children: readonly unknown[], nodeIndex: number, accepted: boolean): boolean {
	// Rejected packets may include the parser's -1 recovery sentinel. They
	// retain diagnostics but never reach the project link/check/emit phases.
	return children.every(child => (integer(child) && child < nodeIndex) || (!accepted && child === -1));
}

// Frontend offsets count code points. CRLF consumes two positions but starts
// one new line. A token boundary cannot fall between its two characters.
function spanValidator(source: string, internal: Set<number> | undefined): (value: unknown) => number {
	const starts = [0];
	const ends: number[] = [];
	let offset = 0;
	let utf16 = 0;
	let previousCR = false;
	for (const character of source) {
		if (character === '\n' && previousCR) {
			starts[starts.length - 1] = offset + 1;
		} else if (character === '\r' || character === '\n') {
			ends.push(offset);
			starts.push(offset + 1);
		}
		previousCR = character === '\r';
		if (internal && character === 'i' && source.startsWith('internal', utf16)) internal.add(offset);
		utf16 += character.length;
		offset++;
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
