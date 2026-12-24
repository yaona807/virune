import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildProject } from '../src/project/project.js';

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

const detailedSource = [
	'/// Envelope docs',
	'pub record Envelope<T> {',
	'\tvalue: Map<String, List<T?>>',
	'\tpair: (Int, String)',
	'\titems: [T]',
	'}',
	'pub enum Outcome<T, E> {',
	'\tOk(T)',
	'\tErr(E)',
	'\tEmpty',
	'}',
	'pub newtype UserId = Int',
	'pub type Handler<T> = (T) -> Outcome<T, String>',
	'pub fn main() -> Int {',
	'\treturn 0',
	'}',
	'',
].join('\n');

test('detailed declaration parser emits canonical record, enum, and type-reference nodes', async () => {
	const loaded = await loadFrontendParser();
	try {
		const first = parse(loaded.module, detailedSource);
		const second = parse(loaded.module, detailedSource);
		assert.deepEqual(first, second);
		assert.equal(first.accepted, true);
		assert.deepEqual(first.diagnostics, []);
		assert.deepEqual(first.nodes.map(item => item.id), first.nodes.map((_, index) => index));
		for (const node of first.nodes) {
			for (const child of node.children) assert.ok(child >= 0 && child < first.nodes.length);
		}

		const envelope = findNode(first, 'RecordDeclaration', 'Envelope');
		assert.deepEqual(envelope.documentation, ['Envelope docs']);
		assert.equal(findNode(first, 'RecordField', 'value').children.length, 1);
		assert.equal(findNode(first, 'RecordField', 'pair').children.length, 1);
		assert.equal(findNode(first, 'RecordField', 'items').children.length, 1);
		assert.ok(first.nodes.some(item => item.kind === 'TypeParameter' && item.text === 'T'));
		assert.ok(first.nodes.some(item => item.kind === 'GenericTypeReference' && item.text === 'Map'));
		assert.ok(first.nodes.some(item => item.kind === 'GenericTypeReference' && item.text === 'List'));
		assert.ok(first.nodes.some(item => item.kind === 'OptionalTypeReference'));
		assert.ok(first.nodes.some(item => item.kind === 'TupleTypeReference'));
		assert.ok(first.nodes.some(item => item.kind === 'ListTypeReference'));
		assert.ok(first.nodes.some(item => item.kind === 'FunctionTypeReference'));

		assert.equal(findNode(first, 'EnumVariant', 'Ok').children.length, 1);
		assert.equal(findNode(first, 'EnumVariant', 'Err').children.length, 1);
		assert.deepEqual(findNode(first, 'EnumVariant', 'Empty').children, []);
		assert.equal(findNode(first, 'NewtypeDeclaration', 'UserId').children.length, 1);
		assert.ok(findNode(first, 'TypeAliasDeclaration', 'Handler').children.length >= 2);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('enum derives retain the declared traits, source ranges and body', async () => {
	const loaded = await loadFrontendParser();
	try {
		const source = 'pub enum Mode<T> derives Eq, Debug, Json { Ready, Value(T) }\n';
		const result = parse(loaded.module, source);
		assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
		const children = findNode(result, 'EnumDeclaration', 'Mode').children.map(id => result.nodes[id]!);
		assert.deepEqual(children.map(child => child.kind), ['TypeParameters', 'Derives', 'EnumBody']);
		const traits = children[1]!.children.map(id => result.nodes[id]!);
		assert.deepEqual(traits.map(trait => trait.text), ['Eq', 'Debug', 'Json']);
		for (const trait of traits) {
			assert.equal(trait.kind, 'DeriveTrait');
			assert.equal(source.slice(trait.span.start.offset, trait.span.end.offset), trait.text);
		}
		assert.equal(findNode(result, 'EnumVariant', 'Value').children.length, 1);
		for (const invalid of ['Eq Debug', 'Eq,', ', Json']) {
			const bad = parse(loaded.module, source.replace('Eq, Debug, Json', invalid));
			assert.equal(bad.accepted, false);
			assert.ok(bad.diagnostics.length > 0);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('function types consume their full signature before the declaration tail', async () => {
	const loaded = await loadFrontendParser();
	try {
		const source = [
			'pub type Callback<T> = fn(T, Int) -> Result<T, String>',
			'type Deferred = async fn() -> Int? uses io, net',
			'newtype Thunk = fn() -> fn(Int) -> String',
			'pub fn apply(f: fn(Int) -> String) -> Int => 42',
			'',
		].join('\n');
		const result = parse(loaded.module, source);
		assert.equal(result.accepted, true, JSON.stringify(result.diagnostics));
		const callback = findNode(result, 'TypeAliasDeclaration', 'Callback');
		const signature = result.nodes[callback.children.at(-1)!]!;
		assert.equal(signature.kind, 'FunctionTypeReference');
		assert.equal(signature.text, 'fn');
		assert.equal(result.nodes[signature.children[0]!]!.children.length, 2);
		assert.equal(result.nodes[signature.children[1]!]!.text, 'Result');
		const deferred = findNode(result, 'FunctionTypeReference', 'async fn');
		assert.deepEqual(deferred.children.map(id => result.nodes[id]!.kind), ['TypeList', 'OptionalTypeReference', 'UsesClause']);
		assert.deepEqual(findNode(result, 'UsesClause', 'uses').children.map(id => result.nodes[id]!.text), ['io', 'net']);
		for (const type of ['fn', 'fn(Int,) -> Int', 'fn() Int', 'fn(Int) ->', 'async fn() -> Int uses', 'fn() -> Int extra']) {
			const malformed = parse(loaded.module, 'type Bad = ' + type + '\n');
			assert.equal(malformed.accepted, false, type);
			assert.ok(malformed.diagnostics.some(item => item.code === 'L0002'), type);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('one optional suffix per type reference preserves explicit nesting', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const source of [
			'record Box { value: TYPE }\n',
			'enum Kind { Wrap(TYPE) }\n',
			'type Alias = TYPE\n',
			'newtype Wrapper = TYPE\n',
			'fn take(v: TYPE) -> Int => 1\n',
			'fn make() -> TYPE => None\n',
			'fn useLambda() -> Int {\n let f = fn(v: TYPE) => 1\n return 2\n}\n',
		]) {
			for (const type of ['Int?', 'Option<Int?>', 'List<Int?>?']) {
				const result = parse(loaded.module, source.replace('TYPE', type));
				assert.equal(result.accepted, true, source + type);
			}
			const malformed = source.replace('TYPE', 'Int??');
			const result = parse(loaded.module, malformed);
			assert.equal(result.accepted, false, malformed);
			assert.equal(result.diagnostics[0]?.code, 'L0002', malformed);
			assert.equal(result.diagnostics[0]?.span.start.offset, malformed.indexOf('??') + 1, malformed);
		}
		for (const kind of ['type', 'newtype']) {
			const source = kind + ' Box = Int extra\npub fn after() -> Int => 42\n';
			const result = parse(loaded.module, source);
			assert.equal(result.accepted, false);
			assert.equal(result.diagnostics[0]?.span.start.offset, source.indexOf('extra'));
			findNode(result, 'FunctionDeclaration', 'after');
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('type declaration headers allow one optional visibility and recover after invalid modifiers', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const [kind, declaration] of [
			['RecordDeclaration', 'record Box { value: Int }'],
			['EnumDeclaration', 'enum Box { Empty }'],
			['NewtypeDeclaration', 'newtype Box = Int'],
			['TypeAliasDeclaration', 'type Box = Int'],
		] as const) {
			for (const prefix of ['', 'pub ', 'internal ']) {
				const source = prefix + declaration + '\n';
				const result = parse(loaded.module, source);
				assert.equal(result.accepted, true, source);
				assert.equal(findNode(result, kind, 'Box').children.length, 1);
			}
			for (const prefix of ['pub pub', 'internal internal', 'pub internal', 'internal pub', 'async', 'unsafe', 'pub async']) {
				const source = prefix + ' ' + declaration + '\npub fn after() -> Int => 1\n';
				const result = parse(loaded.module, source);
				assert.equal(result.accepted, false, source);
				const first = source.slice(0, source.indexOf(' '));
				assert.deepEqual(result.diagnostics.map(d => [d.code, d.message, d.span.start.offset, d.span.end.offset]), [
					['L0002', 'Unexpected token ' + first, 0, first.length],
				], source);
				findNode(result, kind, 'Box');
				findNode(result, 'FunctionDeclaration', 'after');
			}
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('detailed declaration parser recovers after malformed fields and variants', async () => {
	const loaded = await loadFrontendParser();
	try {
		const source = [
			'pub record Broken<T> {',
			'\tmissing T',
			'\tvalid: List<T>',
			'}',
			'pub enum Fault<E> {',
			'\tBad(E',
			'\tEmpty',
			'}',
			'pub fn main() -> Int {',
			'\treturn 0',
			'}',
			'',
		].join('\n');
		const result = parse(loaded.module, source);
		assert.equal(result.accepted, false);
		assert.ok(result.diagnostics.length >= 2);
		assert.ok(result.diagnostics.some(item => item.message.includes('Expected :')));
		assert.ok(result.diagnostics.some(item => item.message === 'Expected ) after an enum payload'));
		assert.ok(result.nodes.some(item => item.kind === 'RecordField' && item.text === 'valid'));
		assert.ok(result.nodes.some(item => item.kind === 'EnumVariant' && item.text === 'Empty'));
		assert.ok(result.nodes.some(item => item.kind === 'FunctionDeclaration' && item.text === 'main'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

function findNode(result: ParseResult, kind: string, text: string): AstNode {
	const node = result.nodes.find(item => item.kind === kind && item.text === text);
	assert.ok(node, `missing ${kind}:${text}`);
	return node;
}

function parse(module: FrontendParserModule, source: string): ParseResult {
	const encoded = module.parseFrontendContract(source);
	if (encoded.$tag !== 'Ok') {
		throw new Error(`Frontend parser contract failed: ${JSON.stringify(encoded.$values[0])}`);
	}
	return JSON.parse(encoded.$values[0]) as ParseResult;
}

async function loadFrontendParser(): Promise<{ readonly root: string; readonly module: FrontendParserModule }> {
	const result = await buildProject(mvpRoot, { write: false });
	const errors = result.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => `${item.code}:${item.message}`), []);

	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'selfhost-declaration-type-ast-'));
	const configuredOutDir = resolve(mvpRoot, 'dist');
	const outputPaths: string[] = [];
	for (const built of result.modules) {
		if (built.output === undefined || built.outputPath === undefined) continue;
		const outputPath = join(root, relative(configuredOutDir, built.outputPath));
		await mkdir(dirname(outputPath), { recursive: true });
		await writeFile(outputPath, built.output.code);
		outputPaths.push(outputPath);
	}
	for (const outputPath of outputPaths.sort()) await execFileAsync(process.execPath, ['--check', outputPath]);
	const moduleUrl = `${pathToFileURL(join(root, 'main.js')).href}?test=${Date.now()}`;
	return { root, module: await import(moduleUrl) as FrontendParserModule };
}
