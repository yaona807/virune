import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildProject, parseSource } from '../src/project/project.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import type { KernelInputV1 } from '../src/selfhost/contract.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const mvpRoot = join(repositoryRoot, 'selfhost', 'mvp');
const temporaryRoot = join(repositoryRoot, '.test-tmp');

type ViruneResult<T> = { readonly $tag: 'Ok' | 'Err'; readonly $values: readonly [T] };
type Position = { readonly offset: number; readonly line: number; readonly column: number };
type Span = { readonly start: Position; readonly end: Position };
type ParserDiagnostic = { readonly code: string; readonly severity: string; readonly message: string; readonly span: Span };
type AstNode = {
	readonly id: number;
	readonly kind: string;
	readonly text: string;
	readonly span: Span;
	readonly children: readonly number[];
	readonly documentation: readonly string[];
};
type ParseResult = {
	readonly accepted: boolean;
	readonly root: number;
	readonly nodes: readonly AstNode[];
	readonly diagnostics: readonly ParserDiagnostic[];
};
type FrontendParserModule = {
	readonly parseFrontendContract: (source: string) => ViruneResult<string>;
};

const kernelInput = (text: string): KernelInputV1 => ({
	contractVersion: '1',
	languageVersion: '1.0',
	platform: 'node',
	entryPath: 'src/main.virune',
	sources: [{ path: 'src/main.virune', text }],
	interopManifest: { version: '1', modules: [] },
	emit: { target: 'es2022', sourceMap: false, sourcesContent: true },
});

const supportedSource = [
	'//! Frontend parser',
	'/// Pair docs',
	'pub record Pair<T> derives Eq {',
	'\tleft: T',
	'\tright: T',
	'}',
	'pub enum Choice<T> {',
	'\tSome(T)',
	'\tNone',
	'}',
	'pub newtype UserId = Int',
	'pub type Maybe<T> = Option<T>',
	'/// Adds values',
	'pub fn add(left: Int, right: Int) -> Int {',
	'\tlet value = left + right * 2',
	'\tif value > 0 {',
	'\t\treturn value',
	'\t} else {',
	'\t\treturn 0',
	'\t}',
	'}',
	'pub fn main() -> Int {',
	'\treturn add(20, 1)',
	'}',
	'',
].join('\n');

const legacyComparableSource = [
	'pub fn add(left: Int, right: Int) -> Int {',
	'\tlet value = left + right * 2',
	'\tif value > 0 {',
	'\t\treturn value',
	'\t} else {',
	'\t\treturn 0',
	'\t}',
	'}',
	'pub fn main() -> Int {',
	'\treturn add(20, 1)',
	'}',
	'',
].join('\n');

test('Stage 0 frontend parser emits a canonical flat AST deterministically', async () => {
	const loaded = await loadFrontendParser();
	try {
		const first = parse(loaded.module, supportedSource);
		const second = parse(loaded.module, supportedSource);
		assert.deepEqual(first, second);
		assert.equal(first.accepted, true);
		assert.deepEqual(first.diagnostics, []);
		assert.equal(first.nodes[first.root]?.kind, 'Module');
		assert.deepEqual(first.nodes.map(item => item.id), first.nodes.map((_, index) => index));
		for (const node of first.nodes) {
			for (const child of node.children) assert.ok(child >= 0 && child < first.nodes.length);
		}
		assert.ok(first.nodes.some(item => item.kind === 'RecordDeclaration' && item.text === 'Pair'));
		assert.ok(first.nodes.some(item => item.kind === 'EnumDeclaration' && item.text === 'Choice'));
		assert.ok(first.nodes.some(item => item.kind === 'NewtypeDeclaration' && item.text === 'UserId'));
		assert.ok(first.nodes.some(item => item.kind === 'TypeAliasDeclaration' && item.text === 'Maybe'));
		assert.deepEqual(first.nodes.find(item => item.kind === 'FunctionDeclaration' && item.text === 'add')?.documentation, ['Adds values']);
		assert.deepEqual(first.nodes[first.root]?.documentation, ['Frontend parser']);
		assert.ok(first.nodes.some(item => item.kind === 'BinaryExpression' && item.text === '*'));
		assert.ok(first.nodes.some(item => item.kind === 'BinaryExpression' && item.text === '+'));
		assert.ok(first.nodes.some(item => item.kind === 'IfStatement'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser preserves simple type positions and still parses generic and optional types', async () => {
	const loaded = await loadFrontendParser();
	try {
		const source = 'pub fn f(first: Int, second: Option<Int>) -> Int? {\r\n\treturn first\r\n}';
		const parsed = parse(loaded.module, source);
		assert.equal(parsed.accepted, true);
		assert.deepEqual(parsed.diagnostics, []);
		assert.deepEqual(parsed.nodes.map(node => node.id), parsed.nodes.map((_, index) => index));
		const firstType = parsed.nodes.find(node => node.kind === 'NamedTypeReference' && node.text === 'Int');
		const offset = source.indexOf('Int');
		assert.deepEqual(firstType?.span, {
			start: { offset, line: 1, column: offset + 1 },
			end: { offset: offset + 3, line: 1, column: offset + 4 },
		});
		assert.ok(parsed.nodes.some(node => node.kind === 'GenericTypeReference' && node.text === 'Option'));
		assert.ok(parsed.nodes.some(node => node.kind === 'OptionalTypeReference' && node.text === '?'));

		const malformed = parse(loaded.module, 'pub fn f(value: Option<) -> Int {\n\treturn 0\n}');
		assert.equal(malformed.accepted, false);
		assert.ok(malformed.diagnostics.length > 0);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser preserves deeply nested type nodes and missing closers across its token window', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const depth of [1, 10, 11, 12, 13, 30, 41, 42, 43]) {
			const type = 'Option< '.repeat(depth) + 'Int' + ' >'.repeat(depth);
			const source = `pub fn f() -> Int {\n\tlet value: ${type} = 0\n\treturn value\n}`;
			const parsed = parse(loaded.module, source);
			assert.equal(parsed.accepted, true, type);
			assert.deepEqual(parsed.diagnostics, []);
			const generic = parsed.nodes.filter(node => node.kind === 'GenericTypeReference');
			assert.equal(generic.length, depth);
			assert.equal(generic.at(-1)?.span.start.offset, source.indexOf(type));
			assert.equal(generic.at(-1)?.span.end.offset, source.indexOf(type) + type.length);
			assert.deepEqual(parsed.nodes.map(node => node.id), parsed.nodes.map((_, index) => index));
		}
		for (const type of ['Int?', 'Option<Int>?', 'Result<Option<Int>, String>?', 'List<\r\nInt>?']) {
			const source = `pub fn f() -> Int {\n\tlet value: ${type} = 0\n\tlet next: Int = 1\n\treturn next\n}`;
			const parsed = parse(loaded.module, source);
			assert.deepEqual(parsed.diagnostics, [], type);
			const optional = parsed.nodes.find(node => node.kind === 'OptionalTypeReference');
			assert.equal(optional?.span.start.offset, source.indexOf(type));
			assert.equal(optional?.span.end.offset, source.indexOf(type) + type.length);
			assert.ok(parsed.nodes.some(node => node.span.start.offset === source.indexOf('return next')));
		}
		const items = Array(32).fill('Int').join(', ');
		for (const [kind, type] of [
			['TupleTypeReference', `(${items})`],
			['FunctionTypeReference', `fn(${items}) -> Result<Int, String> uses Console, File`],
		] as const) {
			const source = `pub fn f(v: ${type}) -> Int => 42\n`;
			const parsed = parse(loaded.module, source);
			assert.deepEqual(parsed.diagnostics, [], type);
			const node = parsed.nodes.find(item => item.kind === kind);
			assert.equal(node?.span.start.offset, source.indexOf(type));
			assert.equal(node?.span.end.offset, source.indexOf(type) + type.length);
			assert.ok(parsed.nodes.some(item => item.text === '42'));
		}
		const malformed = 'pub fn f() -> Int {\n\tlet value: ' + 'Option< '.repeat(14) + 'Int\n}';
		const rejected = parse(loaded.module, malformed);
		assert.equal(rejected.accepted, false);
		assert.ok(rejected.diagnostics.some(diagnostic => diagnostic.message.includes('generic arguments')));

		const rest = Array.from({ length: 32 }, (_, index) => `arg${index}: List<Int>`).join(', ');
		const incomplete = `pub fn f(head: List<, ${rest}) -> Int => 1\n`;
		const edited = parse(loaded.module, incomplete);
		assert.equal(edited.accepted, false);
		const first = edited.diagnostics[0];
		assert.equal(first?.code, 'L0002');
		assert.equal(first?.span.start.offset, incomplete.indexOf(','));
		assert.equal(edited.diagnostics[1]?.span.start.offset, incomplete.indexOf(':', incomplete.indexOf('arg0')));
		const complete = parse(loaded.module, incomplete.replace('List<,', 'List<Int>,'));
		assert.deepEqual(complete.diagnostics, []);
		assert.ok(complete.nodes.some(node => node.text === 'arg31'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('unfinished match arms transfer a bounded number of tokens per arm', async () => {
	// Instrument only the copy built for this test. Counting actual transfers
	// includes any full-input retry and avoids a timing threshold in CI.
	const loaded = await loadFrontendParser(code => code.replace('export function packFrontendTokens(',
		`export const transfers = [];
		export function packFrontendTokens(tokens, start, end) {
			transfers.push(end - start);
			return measuredPack(tokens, start, end);
		}
		function measuredPack(`));
	try {
		const { transfers } = await import(pathToFileURL(join(loaded.root, 'frontend-model.js')).href) as { transfers: number[] };
		const parseArms = (arms: string[]) => {
			transfers.length = 0;
			const source = 'pub fn f(v: Int) -> Int {\n return match v {\n' + arms.join('\n') + '\n }\n}\n';
			return parse(loaded.module, source);
		};
		for (const count of [64, 128, 256]) {
			const patterns = Array.from({ length: count }, (_, i) => '  ' + i);
			const incomplete = parseArms(patterns);
			assert.equal(incomplete.accepted, false);
			assert.equal(incomplete.diagnostics.length, count);
			assert.ok(incomplete.diagnostics.every(d => d.code === 'L0002'));
			assert.equal(transfers.length, count);
			assert.ok(transfers.reduce((sum, size) => sum + size, 0) <= 6 * count);
			assert.ok(Math.max(...transfers) <= 6);
			const alternative = parseArms(patterns.map(item => item + ' | =>'));
			assert.equal(alternative.accepted, false);
			assert.equal(transfers.length, count);
			assert.ok(transfers.every(size => size <= 6));
			const complete = parseArms(patterns.map(item => item + ' => 1'));
			assert.deepEqual(complete.diagnostics, []);
			assert.equal(complete.nodes.filter(node => node.kind === 'MatchArm').length, count);
			assert.equal(transfers.length, count);
			assert.ok(transfers.every(size => size <= 4));
		}
		const nested = '  Some(\n[' + Array(32).fill('1').join(',\n') + ']\n) if true => 1';
		const multiline = parseArms([nested, nested, '  _ => 0']);
		assert.deepEqual(multiline.diagnostics, []);
		assert.equal(multiline.nodes.filter(node => node.kind === 'ListPattern').length, 2);
		assert.equal(transfers.length, 3);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser preserves patterns around the transport window and recovers from malformed ranges', async () => {
	const loaded = await loadFrontendParser();
	try {
		const list = (count: number) => '[' + Array(count).fill('1').join(', ') + ']';
		const patterns = [list(10), `Some(${list(9)})`, list(11), `Some(${list(10)})`, list(63), list(64), list(65), '1..=5'];
		const sourceFor = (pattern: string) =>
			`//! 😀\r\npub fn f(value: Int) -> Int {\r\n\treturn match value {\r\n\t\t${pattern} => 1\r\n\t\t_ => 0\r\n\t}\r\n}`;
		for (const pattern of patterns) {
			const source = sourceFor(pattern);
			const parsed = parse(loaded.module, source);
			assert.equal(parsed.accepted, true, pattern);
			assert.deepEqual(parsed.diagnostics, []);
			const arm = parsed.nodes.find(node => node.kind === 'MatchArm');
			const root = arm === undefined ? undefined : parsed.nodes[arm.children[0]!];
			assert.equal(root?.kind, pattern.startsWith('Some') ? 'VariantPattern' : pattern.startsWith('[') ? 'ListPattern' : 'RangePattern');
			const patternOffset = Array.from(source.slice(0, source.indexOf(pattern))).length;
			assert.equal(root?.span.start.offset, patternOffset);
			assert.equal(root?.span.end.offset, patternOffset + pattern.length);
			assert.deepEqual(parsed.nodes.map(node => node.id), parsed.nodes.map((_, index) => index));
		}
		const malformed = parse(loaded.module, sourceFor('1..= nope'));
		assert.equal(malformed.accepted, false);
		assert.ok(malformed.diagnostics.some(diagnostic => diagnostic.message.includes('Expected an integer after ..=')));
		assert.ok(malformed.nodes.some(node => node.kind === 'WildcardPattern'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser preserves lambda headers on both sides of the transport window', async () => {
	const loaded = await loadFrontendParser();
	try {
		const source = (header: string) => `//! 😀\r\npub fn main() -> Int {\r\n  let f = ${header}\r\n  return 42\r\n}\r\n`;
		for (const count of [1, 6, 7, 8, 24, 30, 31, 33]) {
			const names = Array.from({ length: count }, (_, index) => `p${index}: Int`).join(', ');
			const header = `async fn(${names}) -> Int => 42`;
			const text = source(header);
			const parsed = parse(loaded.module, text);
			assert.equal(parsed.accepted, true, JSON.stringify(parsed.diagnostics));
			const lambda = parsed.nodes.find(node => node.kind === 'LambdaExpression');
			assert.equal(lambda?.text, 'async fn');
			const parameters = parsed.nodes[lambda!.children[0]!]!;
			assert.equal(parameters.kind, 'LambdaParameters');
			assert.equal(parameters.children.length, count);
			assert.equal(lambda!.span.start.offset, Array.from(text.slice(0, text.indexOf(header))).length);
			assert.deepEqual(parsed.nodes.map(node => node.id), parsed.nodes.map((_, index) => index));
		}
		for (const count of [15, 30, 31, 33]) {
			const names = Array.from({ length: count }, (_, index) => `p${index}: Int`).join(', ');
			const header = `fn(${names}) -> Int {\r\n    return p0\r\n  }`;
			const text = source(header);
			const parsed = parse(loaded.module, text);
			assert.deepEqual(parsed.diagnostics, []);
			const lambda = parsed.nodes.find(node => node.kind === 'LambdaExpression');
			assert.equal(lambda?.span.end.offset, Array.from(text.slice(0, text.indexOf(header) + header.length)).length);
			assert.ok(parsed.nodes.some(node => node.text === '42'));
			const missing = parse(loaded.module, source(header.replace(') ->', ' ->')));
			assert.equal(missing.accepted, false);
			assert.ok(missing.diagnostics.some(item => item.code === 'L0002'));
		}
		const malformed = parse(loaded.module, source('fn(a: Int -> Int => a'));
		assert.equal(malformed.accepted, false);
		assert.ok(malformed.diagnostics.some(diagnostic => diagnostic.code === 'L0002'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser preserves documented declarations across bounded token transport', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const count of [2, 14, 15, 16, 35, 125, 126, 127, 132, 254, 255, 300]) {
			const fields = Array.from({ length: count }, (_, index) => `\tfield${index}: Int`);
			const source = ['//! 😀', '/// Record docs', 'pub record R {', ...fields, '}', '', 'pub fn tail() -> Int { return 42 }'].join('\r\n');
			const missingEnd = parse(loaded.module, source);
			assert.equal(missingEnd.accepted, false);
			assert.deepEqual(missingEnd.diagnostics.map(item => item.code), ['L0002']);
			assert.ok(missingEnd.nodes.some(node => node.text === 'tail'));
			const parsed = parse(loaded.module, source.replace('return 42 }', 'return 42\r\n}'));
			assert.equal(parsed.accepted, true);
			assert.deepEqual(parsed.diagnostics, []);
			const record = parsed.nodes.find(node => node.kind === 'RecordDeclaration' && node.text === 'R');
			assert.deepEqual(record?.documentation, ['Record docs']);
			assert.equal(record?.span.start.offset, Array.from(source.slice(0, source.indexOf('pub record'))).length);
			const body = record?.children.map(id => parsed.nodes[id]).find(node => node?.kind === 'RecordBody');
			assert.equal(body?.children.length, count);
			assert.ok(parsed.nodes.some(node => node.text === 'tail'));
			assert.deepEqual(parsed.nodes.map(node => node.id), parsed.nodes.map((_, index) => index));
		}
		const variants = Array.from({ length: 40 }, (_, i) => `V${i}(Int)`).join(', ');
		for (const gap of [1, 512, 1024]) {
			const source = `pub enum Wide { ${variants} }` + '\r\n'.repeat(gap) + '/// tail docs\r\npub fn tail() -> Int => 42';
			const parsed = parse(loaded.module, source);
			assert.equal(parsed.accepted, true);
			assert.deepEqual(parsed.diagnostics, []);
			const tail = parsed.nodes.find(node => node.kind === 'FunctionDeclaration' && node.text === 'tail');
			assert.equal(tail?.span.start.line, gap + 2);
			assert.deepEqual(tail?.documentation, ['tail docs']);
		}
		const rejected = parse(loaded.module, '/// Alias docs\ntype Alias = Option<)\npub fn tail() -> Int { return 42 }');
		assert.equal(rejected.accepted, false);
		assert.ok(rejected.diagnostics.some(diagnostic => diagnostic.code === 'L0002'));
		assert.ok(rejected.nodes.some(node => node.text === 'tail'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('declaration windows preserve the next cursor through CRLF runs and lookahead', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const gap of [1, 2, 60, 64, 70]) {
			const source = ['record R { v: Int }', 'enum Flag { On, Off }', 'type Short = List<Int>', 'newtype Size = Int',
				'/// end\r\npub fn tail() -> Int => 42'].join('\r\n'.repeat(gap));
			const parsed = parse(loaded.module, source);
			assert.equal(parsed.accepted, true);
			assert.deepEqual(parsed.diagnostics, []);
			const declarations = parsed.nodes.filter(node => node.kind.endsWith('Declaration'));
			assert.deepEqual(declarations.map(node => node.text), ['R', 'Flag', 'Short', 'Size', 'tail']);
			assert.deepEqual(declarations.map(node => node.span.start.line), [1, gap + 1, 2 * gap + 1, 3 * gap + 1, 4 * gap + 2]);
			assert.deepEqual(declarations.at(-1)?.documentation, ['end']);
			assert.deepEqual(parsed.nodes.map(node => node.id), parsed.nodes.map((_, index) => index));
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend delegates preserve absolute cursors and child IDs across mixed declarations', async () => {
	const loaded = await loadFrontendParser();
	try {
		const groups = Array.from({ length: 4 }, (_, i) => [
			`/// Déclaration ${i}`,
			`pub record R${i} {`,
			' field: List<Int>',
			'}',
			`pub fn f${i}(v: Option<Int>) -> Int {`,
			' let inc = fn(n: Int) -> Int => n + 1',
			' return match v {',
			'  Some(x) => inc(x)',
			'  None => 0',
			' }',
			'}',
		]);
		const parsed = parse(loaded.module, groups.flat().join('\r\n'));
		assert.deepEqual(parsed.diagnostics, []);
		assert.equal(parsed.accepted, true);
		for (const [i, lines] of groups.entries()) {
			const start = i * lines.length;
			const at = (kind: string, line: number) => {
				const node = parsed.nodes.find(n => n.kind === kind && n.span.start.line === start + line);
				assert.ok(node, `${kind} at line ${start + line}`);
				return node;
			};
			assert.deepEqual(at('RecordDeclaration', 2).documentation, [`Déclaration ${i}`]);
			assert.equal(at('GenericTypeReference', 5).text, 'Option');
			assert.equal(at('LambdaExpression', 6).children[0], at('LambdaParameters', 6).id);
			assert.deepEqual(at('VariantPattern', 8).children, [at('IdentifierPattern', 8).id]);
			assert.equal(at('FunctionDeclaration', 5).text, `f${i}`);
		}
		const malformed = groups.flat().join('\r\n').replace('Some(x)', '1..=');
		const recovered = parse(loaded.module, malformed);
		assert.equal(recovered.accepted, false);
		assert.deepEqual(recovered.diagnostics.map(d => [d.code, d.span.start.line]), [['L0002', 8]]);
		assert.ok(recovered.nodes.some(node => node.kind === 'FunctionDeclaration' && node.text === 'f3'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser preserves node IDs and attribute order across AST chunks', async () => {
	const loaded = await loadFrontendParser();
	try {
		const statements = Array.from({ length: 70 }, (_, index) => `\tlet value${index} = ${index}`);
		const fields = Array.from({ length: 140 }, (_, index) => `\tfield${index}: Option<Int>`);
		const source = [
			'pub fn before() -> Int {', ...statements, '\treturn 0', '}',
			'@trace("record")', '@bench', 'pub record R {', ...fields, '}',
			'pub fn after() -> Int {', '\tlet add = fn(a: Int) -> Int => a + 1', '\treturn add(41)', '}',
		].join('\n');
		const parsed = parse(loaded.module, source);
		assert.equal(parsed.accepted, true);
		assert.deepEqual(parsed.diagnostics, []);
		assert.deepEqual(parsed.nodes.map(node => node.id), parsed.nodes.map((_, index) => index));
		const record = parsed.nodes.find(node => node.kind === 'RecordDeclaration' && node.text === 'R');
		assert.deepEqual(record?.children.map(id => parsed.nodes[id]).map(node => [node?.kind, node?.text]), [
			['Attribute', 'trace'], ['Attribute', 'bench'], ['RecordBody', ''],
		]);
		const body = record?.children.map(id => parsed.nodes[id]).find(node => node?.kind === 'RecordBody');
		assert.equal(body?.children.length, fields.length);
		assert.ok(parsed.nodes.length > 128 * 4);
		assert.equal(parsed.nodes[parsed.root]?.kind, 'Module');
		assert.ok(parsed.nodes.every(node => node.children.every(id => parsed.nodes[id]?.id === id)));
		assert.ok(parsed.nodes.some(node => node.kind === 'FunctionDeclaration' && node.text === 'after'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser agrees with Legacy acceptance for a semantic-complete source', async () => {
	const loaded = await loadFrontendParser();
	try {
		const parsed = parse(loaded.module, legacyComparableSource);
		const legacy = await compileWithLegacyKernel(kernelInput(legacyComparableSource));
		assert.equal(parsed.accepted, true);
		assert.equal(legacy.accepted, true);
		assert.equal(parsed.accepted, legacy.accepted);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser reports multiple diagnostics and still reaches a following declaration', async () => {
	const loaded = await loadFrontendParser();
	try {
		const source = 'pub fn broken() -> Int {\n\tlet =\n\treturn\n}\npub nonsense\npub fn valid() -> Int {\n\treturn 1\n}\n';
		const result = parse(loaded.module, source);
		assert.equal(result.accepted, false);
		assert.ok(result.diagnostics.length >= 2);
		assert.ok(result.diagnostics.some(item => item.message === 'Expected a local binding name'));
		assert.ok(result.diagnostics.some(item => item.message === 'Expected a declaration'));
		assert.ok(result.nodes.some(item => item.kind === 'FunctionDeclaration' && item.text === 'valid'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser preserves lexical diagnostics and later documentation with CRLF and Unicode', async () => {
	const loaded = await loadFrontendParser();
	try {
		const source = '//! 猫🐈\r\n§\r\n/// Keep docs\r\npub fn valid() -> Int => 42';
		const result = parse(loaded.module, source);
		assert.equal(result.accepted, false);
		assert.deepEqual(result.diagnostics, [{
			code: 'L0001',
			severity: 'error',
			message: 'Unexpected character §',
			span: {
				start: { offset: 8, line: 2, column: 1 },
				end: { offset: 9, line: 2, column: 2 },
			},
		}]);
		assert.deepEqual(result.nodes[result.root]?.documentation, ['猫🐈']);
		assert.deepEqual(result.nodes.find(item => item.kind === 'FunctionDeclaration' && item.text === 'valid')?.documentation, ['Keep docs']);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser rejects unsupported and late documentation groups deterministically', async () => {
	const loaded = await loadFrontendParser();
	try {
		const source = '/// Unsupported import docs\nimport { Value } from "./value.virune"\n//! Late module docs\npub fn main() -> Unit {\n\treturn\n}\n';
		const result = parse(loaded.module, source);
		assert.equal(result.accepted, false);
		assert.ok(result.diagnostics.some(item => item.code === 'L0012'));
		assert.ok(result.diagnostics.some(item => item.code === 'L0011'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('documentation binds to the owning member without spilling into the next declaration', async () => {
	const loaded = await loadFrontendParser();
	try {
		const text = [
			'//!', '//! 🌍 Module', '//!', '//! More', '//!',
			'///', '///  A record', '///', 'record R {',
			'  /// Field', '  /// Second line', '  x: Int', '}',
			'enum State {', '  /// Variant', '  Ready', '}',
			'extern js "example" {', '  /// Binding', '  fn read() -> Result<Int, String> = "read"', '}',
			'fn other() -> Int => 1',
			'/// Entry', '', '@jsExport', 'pub fn main() -> Int => 42', '',
		].join('\r\n');
		const parsed = parse(loaded.module, text);
		assert.deepEqual(parsed.diagnostics, []);
		assert.deepEqual(parsed.nodes[parsed.root]?.documentation, ['🌍 Module', '', 'More']);
		const expected = [
			['RecordDeclaration', 'R', [' A record']],
			['RecordField', 'x', ['Field', 'Second line']],
			['EnumVariant', 'Ready', ['Variant']],
			['ExternFunction', 'read', ['Binding']],
			['FunctionDeclaration', 'other', []],
			['FunctionDeclaration', 'main', ['Entry']],
		] as const;
		for (const [kind, name, docs] of expected) {
			assert.deepEqual(parsed.nodes.find(n => n.kind === kind && n.text === name)?.documentation, docs, name);
		}
		assert.equal(parsed.nodes.filter(n => n.documentation.length > 0).length, 6);
		assert.deepEqual(parse(loaded.module, text), parsed);
		// Span multiple node buffers so a member ID cannot be mistaken for
		// its index in one buffer.
		const fields = Array.from({ length: 129 }, (_, i) => `/// Member ${i}\nx${i}: Int`);
		const large = parse(loaded.module, `record Large {\n${fields.join('\n')}\n}\nfn next() -> Int => 0\n`);
		assert.deepEqual(large.diagnostics, []);
		assert.deepEqual(large.nodes.filter(n => n.kind === 'RecordField').map(n => n.documentation),
			fields.map((_, i) => [`Member ${i}`]));
		assert.deepEqual(large.nodes.find(n => n.text === 'next')?.documentation, []);
		assert.ok(large.nodes.every((node, index) => node.id === index && node.children.every(id => id >= 0 && id < index)));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('documentation group diagnostics point at comments and preserve subsequent declarations', async () => {
	const loaded = await loadFrontendParser();
	try {
		const tail = 'pub fn main() -> Int => 42\n';
		const invalid = [
			['// ordinary\n//! module\n', 'L0011', '//! module'],
			['//// ordinary\n//! late\n//! second\n', 'L0011', '//! late\n//! second'],
			['//! first\n\n//! second\n', 'L0013', '//! second'],
			['/// first\n\n/// second\n', 'L0013', '/// first'],
			['/// before\n// separated\n', 'L0010', '/// before'],
			['fn f() -> Int => 1 /// inline\n', 'L0010', '/// inline'],
			['/// first\nfn f() -> Int => 1 /// inline\n', 'L0010', '/// first\nfn f() -> Int => 1 /// inline'],
			['fn f() -> Int => 1 //! inline\n', 'L0011', '//! inline'],
			['fn f(\n /// param\n n: Int\n) -> Int => n\n', 'L0012', '/// param'],
			['fn f() -> Int {\n /// local\n let x = 1\n return x\n}\n', 'L0012', '/// local'],
			['record R {\n /// old\n\n /// current\n x: Int\n}\n', 'L0013', '/// old'],
		] as const;
		for (const [prefix, code, comment] of invalid) {
			const source = prefix + tail;
			const result = parse(loaded.module, source);
			assert.equal(result.accepted, false, source);
			assert.deepEqual(result.diagnostics.map(d => d.code), [code], source);
			const { start, end } = result.diagnostics[0]!.span;
			assert.equal(source.slice(start.offset, end.offset), comment, source);
			assert.deepEqual(result.nodes.find(n => n.kind === 'FunctionDeclaration' && n.text === 'main')?.documentation,
				code === 'L0013' && prefix.startsWith('///') ? ['second'] : [], source);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('documentation does not attach an earlier group when a later group spans inline code', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const lineEnd of ['\n', '\r\n']) {
			for (const [source, kind, name] of [
				['/// first\n\n/// second\npub fn f() -> Int => 42 /// inline\n', 'FunctionDeclaration', 'f'],
				['record R {\n/// first\n\n/// second\nx: Int /// inline\n}\n', 'RecordField', 'x'],
			] as const) {
				const text = source.replaceAll('\n', lineEnd);
				const parsed = parse(loaded.module, text);
				assert.equal(parsed.accepted, false);
				assert.deepEqual(parsed.diagnostics.map(d => d.code).sort(), ['L0010', 'L0013']);
				assert.deepEqual(parsed.nodes.find(n => n.kind === kind && n.text === name)?.documentation, []);
				assert.equal(text.slice(parsed.diagnostics.find(d => d.code === 'L0013')!.span.start.offset,
					parsed.diagnostics.find(d => d.code === 'L0013')!.span.end.offset), '/// first');
			}
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('documentation ownership is not inferred from a recovered record body', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const newline of ['\n', '\r\n']) {
			for (const members of [
				'/// First\n@jsonName("z")\nx: Int',
				'@jsonName("z")\n/// First\nx: Int',
				'@jsonName("z")\n/// First\n@jsonName("v")\nx: Int',
				'/// First\n§\nx: Int',
				'/// First\nx: Int\n?: String\n/// Second\nz: Int',
			]) {
				const source = ('record R derives Json {\n' + members + '\n}\nrecord S {\n/// Valid\ny: Int\n}\n/// Next\nfn next() -> Int => 0\n').replaceAll('\n', newline);
				const parsed = parse(loaded.module, source);
				const recovered = parsed.diagnostics.some(d => d.code === 'L0001' || d.code === 'L0002');
				const field = parsed.nodes.find(n => n.kind === 'RecordField' && n.text === 'x');
				// Until attributed fields are parsed, they take the same
				// fail-closed recovery path as invalid field syntax. Once
				// supported, ownership must use the first attribute anchor,
				// rather than the identifier or a recovery node.
				if (recovered) {
					assert.equal(parsed.accepted, false);
					assert.ok(parsed.diagnostics.some(d => d.code === 'L0010'));
					assert.ok(parsed.nodes.filter(n => n.kind === 'RecordField' && n.text !== 'y').every(n => n.documentation.length === 0));
				} else {
					assert.ok(members.includes('@jsonName'), members);
					assert.deepEqual(field?.documentation, members.startsWith('/// First') ? ['First'] : []);
					assert.equal(parsed.diagnostics.some(d => d.code === 'L0010'), !members.startsWith('/// First'));
				}
				assert.ok(parsed.nodes.filter(n => n.kind === 'RecordField' && n.text === '@').every(n => n.documentation.length === 0));
				assert.deepEqual(parsed.nodes.find(n => n.kind === 'RecordField' && n.text === 'y')?.documentation, ['Valid']);
				assert.deepEqual(parsed.nodes.find(n => n.kind === 'FunctionDeclaration' && n.text === 'next')?.documentation, ['Next']);
			}
			const unclosed = parse(loaded.module, 'record R {\n/// First\nx: Int\n'.replaceAll('\n', newline));
			assert.equal(unclosed.accepted, false);
			assert.ok(unclosed.diagnostics.some(d => d.code === 'L0002'));
			assert.ok(unclosed.diagnostics.some(d => d.code === 'L0010'));
			assert.deepEqual(unclosed.nodes.find(n => n.kind === 'RecordField' && n.text === 'x')?.documentation, []);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend parser terminates safely for bounded malformed-input regression cases', async () => {
	const loaded = await loadFrontendParser();
	try {
		const cases = [
			'',
			'@',
			'pub',
			'pub fn',
			'pub fn main(',
			'pub record Value {',
			'pub fn main() -> Int { return (((((((1 }',
			'match value { Some( => value',
			'/// unattached',
		];
		for (const source of cases) {
			const result = parse(loaded.module, source);
			assert.equal(typeof result.accepted, 'boolean');
			assert.ok(result.nodes.length >= 1);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

function parse(module: FrontendParserModule, source: string): ParseResult {
	const encoded = module.parseFrontendContract(source);
	if (encoded.$tag !== 'Ok') {
		throw new Error(`Frontend parser contract failed: ${JSON.stringify(encoded.$values[0])}`);
	}
	return JSON.parse(encoded.$values[0]) as ParseResult;
}

let frontendParserBuild: ReturnType<typeof buildProject> | undefined;

async function loadFrontendParser(instrument?: (code: string) => string): Promise<{ readonly root: string; readonly module: FrontendParserModule }> {
	// The inputs are unchanged; each test still writes, checks, and loads its own copy.
	const result = await (frontendParserBuild ??= buildProject(mvpRoot, { write: false, additionalEntries: ['src/frontend-parser.virune'] }));
	const errors = result.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => `${item.code}:${item.message}`), []);

	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'selfhost-frontend-parser-'));
	const configuredOutDir = resolve(mvpRoot, 'dist');
	const outputPaths: string[] = [];
	for (const built of result.modules) {
		if (built.output === undefined || built.outputPath === undefined) continue;
		const outputPath = join(root, relative(configuredOutDir, built.outputPath));
		await mkdir(dirname(outputPath), { recursive: true });
		await writeFile(outputPath, instrument?.(built.output.code) ?? built.output.code);
		outputPaths.push(outputPath);
	}
	for (const outputPath of outputPaths.sort()) await execFileAsync(process.execPath, ['--check', outputPath]);
	const moduleUrl = `${pathToFileURL(join(root, 'main.js')).href}?test=${Date.now()}`;
	return { root, module: await import(moduleUrl) as FrontendParserModule };
}

test('frontend contextual aggregates require values and retain their postfix boundary', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const [expression, accepted] of [
			['{}', true],
			['{ value: 42 }.value', true],
			['{ type: 1,\n nested: { ok: true }, }', true],
			['Box <Int> { value: 1 }.value', true],
			['{ value }', false],
			['{ value: }', false],
			['{ value: 1', false],
		] as const) {
			const source = 'pub fn f() -> Int => ' + expression + '\n';
			const stable = parseSource({ id: 1, path: 'src/main.virune', text: source });
			assert.equal(stable.diagnostics.length === 0, accepted, JSON.stringify(stable.diagnostics));
			const parsed = parse(loaded.module, source);
			assert.equal(parsed.accepted, accepted, expression + JSON.stringify(parsed.diagnostics));
			if (accepted) {
				const aggregate = parsed.nodes.filter(node => node.kind === 'ContextualAggregateExpression').at(-1);
				assert.ok(aggregate);
				assert.equal(aggregate.span.start.offset, source.indexOf('{'));
				assert.equal(aggregate.span.end.offset, source.lastIndexOf('}') + 1);
				assert.equal(parsed.nodes.some(node => node.kind === 'RecordExpression'), false);
			}
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend distinguishes generic record construction from calls and comparisons', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const argument of ['Int', 'List<Int>', 'List<List<Int>>']) {
			const literal = 'Box<' + argument + '> { value: item }';
			const source = 'pub record Box<T> { value: T }\npub fn get(item: ' + argument + ') -> ' + argument + ' => ' + literal + '.value\n';
			const stable = await compileWithLegacyKernel(kernelInput(source));
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			const parsed = parse(loaded.module, source);
			assert.equal(parsed.accepted, true, JSON.stringify(parsed.diagnostics));
			const record = parsed.nodes.find(node => node.kind === 'RecordExpression');
			assert.ok(record);
			assert.equal(record.text, 'Box');
			assert.equal(source.slice(record.span.start.offset, record.span.end.offset), literal);
			assert.deepEqual(record.children.map(id => parsed.nodes[id]?.kind), ['GenericTypeReference', 'RecordFieldBlock']);
		}
		for (const source of [
			'pub fn f(x: Int) -> Bool => x < 42',
			'pub fn f(x: Int) -> Int => convert<Int>(x)',
		]) {
			const parsed = parse(loaded.module, source);
			assert.equal(parsed.accepted, true, JSON.stringify(parsed.diagnostics));
			assert.equal(parsed.nodes.some(node => node.kind === 'RecordExpression'), false);
		}
		for (const expression of ['Box<> { value: 1 }', 'Box<Int,> { value: 1 }', 'Box<Int { value: 1 }', 'Box <Int> { value: 1 }']) {
			const source = 'pub record Box<T> { value: T }\npub fn f() -> Int => ' + expression + '.value';
			const stable = await compileWithLegacyKernel(kernelInput(source));
			assert.equal(stable.accepted, false, expression);
			const parsed = parse(loaded.module, source);
			const syntax = parseSource({ id: 1, path: 'src/main.virune', text: source });
			// With no closing angle or with a space before '<', Legacy can
			// parse a comparison, which is then rejected during checking.
			assert.equal(parsed.accepted, syntax.diagnostics.length === 0, expression + JSON.stringify(parsed.diagnostics));
			if (parsed.accepted) {
				assert.ok(parsed.nodes.some(node => node.kind === 'BinaryExpression' && node.text === '<'));
				assert.equal(parsed.nodes.some(node => node.kind === 'RecordExpression' && node.text === 'Box'), false);
			}
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('standalone frontend parser consumes typed scanner output and reports source diagnostics', async () => {
	const { root } = await loadFrontendParser();
	try {
		const standalone = await import(pathToFileURL(join(root, 'frontend-parser.js')).href) as {
			parseFrontend(source: string): ViruneResult<string>;
		};
		const parse = (source: string): ParseResult => {
			const result = standalone.parseFrontend(source);
			assert.equal(result.$tag, 'Ok', JSON.stringify(result));
			return JSON.parse(result.$values[0]) as ParseResult;
		};
		const empty = parse('');
		assert.equal(empty.accepted, true);
		assert.equal(empty.nodes[empty.root]?.kind, 'Module');
		const source = '// hello\r\nfn value() -> Int => 42\r\n';
		const parsed = parse(source);
		assert.equal(parsed.accepted, true);
		assert.deepEqual(parsed.diagnostics, []);
		const fn = parsed.nodes.find(node => node.kind === 'FunctionDeclaration');
		assert.equal(fn?.text, 'value');
		assert.deepEqual(fn?.span.start, { offset: source.indexOf('fn'), line: 2, column: 1 });
		for (const [text, code, start] of [['🚀', 'L0001', 0], ['fn broken(', 'L0002', 9]] as const) {
			const rejected = parse(text);
			assert.equal(rejected.accepted, false);
			assert.equal(rejected.diagnostics[0]?.code, code);
			assert.equal(rejected.diagnostics[0]?.span.start.offset, start);
			assert.equal(rejected.diagnostics[0]?.span.end.offset, start + 1);
		}
		assert.deepEqual(parse(source), parsed);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
