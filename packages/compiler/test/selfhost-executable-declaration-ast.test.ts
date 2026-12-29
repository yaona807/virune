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

const declarationSource = [
	'@api',
	'pub async fn choose<T, U>(left: T, right: U) -> U uses io, * {',
	'\treturn right',
	'}',
	'fn identity<T>(value: T) -> T => value',
	'async test "async smoke" {',
	'\tdiscard await run()',
	'}',
	'pub const answer: Int = 42',
	'let inferred = answer',
	'',
].join('\n');

test('parser emits detailed function, test, and top-level value declarations', async () => {
	const loaded = await loadFrontendParser();
	try {
		const first = parse(loaded.module, declarationSource);
		const second = parse(loaded.module, declarationSource);
		assert.deepEqual(first, second);
		assert.equal(first.accepted, true);
		assert.deepEqual(first.diagnostics, []);
		assert.deepEqual(first.nodes.map(item => item.id), first.nodes.map((_, index) => index));
		for (const node of first.nodes) {
			for (const child of node.children) assert.ok(child >= 0 && child < first.nodes.length);
		}

		const choose = first.nodes.find(item => item.kind === 'FunctionDeclaration' && item.text === 'choose');
		const identity = first.nodes.find(item => item.kind === 'FunctionDeclaration' && item.text === 'identity');
		assert.ok(choose);
		assert.ok(identity);
		assert.ok(first.nodes.some(item => item.kind === 'FunctionModifiers' && item.text === 'public async'));
		assert.ok(first.nodes.some(item => item.kind === 'TypeParameters' && item.children.length === 2));
		assert.ok(first.nodes.some(item => item.kind === 'TypeParameter' && item.text === 'T'));
		assert.ok(first.nodes.some(item => item.kind === 'TypeParameter' && item.text === 'U'));
		const parameters = first.nodes.filter(item => item.kind === 'Parameters');
		assert.ok(parameters.some(item => item.children.length === 2));
		assert.ok(first.nodes.some(item => item.kind === 'Parameter' && item.text === 'left' && item.children.length === 1));
		assert.ok(first.nodes.some(item => item.kind === 'Parameter' && item.text === 'right' && item.children.length === 1));
		assert.ok(first.nodes.some(item => item.kind === 'ReturnType' && item.children.length === 1));
		assert.ok(first.nodes.some(item => item.kind === 'UsesClause' && item.children.length === 2));
		assert.ok(first.nodes.some(item => item.kind === 'Effect' && item.text === 'io'));
		assert.ok(first.nodes.some(item => item.kind === 'Effect' && item.text === '*'));
		assert.ok(choose.children.some(id => first.nodes[id]?.kind === 'Block'));
		assert.ok(identity.children.some(id => first.nodes[id]?.kind === 'IdentifierExpression'));

		const testDeclaration = first.nodes.find(item => item.kind === 'TestDeclaration');
		assert.ok(testDeclaration);
		assert.equal(testDeclaration.text, '"async smoke"');
		assert.ok(testDeclaration.children.some(id => first.nodes[id]?.kind === 'TestModifiers'));
		assert.ok(testDeclaration.children.some(id => first.nodes[id]?.kind === 'Block'));

		const answer = first.nodes.find(item => item.kind === 'TopLevelBinding' && item.text === 'public const answer');
		const inferred = first.nodes.find(item => item.kind === 'TopLevelBinding' && item.text === 'let inferred');
		assert.ok(answer);
		assert.ok(inferred);
		assert.equal(answer.children.length, 1);
		assert.equal(inferred.children.length, 0);
		const values = first.nodes.filter(item => item.kind === 'TopLevelValueDeclaration');
		assert.equal(values.length, 2);
		assert.ok(values.every(item => item.children.length === 2));

		for (const [prefix, expected] of [
			['', ''], ['pub ', 'public'], ['async ', 'async'], ['pub async ', 'public async'],
			['internal ', 'internal'], ['internal async ', 'internal async'],
		] as const) {
			const source = prefix + 'fn read() -> Int => 1\n';
			const result = parse(loaded.module, source);
			assert.equal(result.accepted, true, prefix);
			const read = result.nodes.find(node => node.kind === 'FunctionDeclaration' && node.text === 'read');
			assert.ok(read);
			const modifiers = read.children.map(id => result.nodes[id]).filter(node => node?.kind === 'FunctionModifiers');
			assert.deepEqual(modifiers.map(node => node?.text), expected ? [expected] : [], prefix);
			if (expected) {
				const modifier = modifiers[0];
				assert.ok(modifier);
				assert.equal(modifier.id, read.children[0]);
				assert.equal(modifier.span.start.offset, 0);
				assert.equal(modifier.span.end.offset, prefix.length - 1);
			}
		}

		const attributed = parse(loaded.module, '@jsExport\ninternal async fn read() -> Int => 1\npub fn after() -> Int => 2\n');
		assert.equal(attributed.accepted, true);
		const [read, after] = attributed.nodes.filter(node => node.kind === 'FunctionDeclaration');
		assert.ok(read && after);
		const [attribute, modifier] = read.children.map(id => attributed.nodes[id]);
		assert.equal(attribute?.kind, 'Attribute');
		assert.ok(modifier && modifier.kind === 'FunctionModifiers');
		assert.deepEqual([modifier.text, modifier.span.start.offset, modifier.span.end.offset], ['internal async', 10, 24]);
		assert.equal(after.text, 'after');
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('parser recovers after malformed executable declaration headers', async () => {
	const loaded = await loadFrontendParser();
	try {
		const source = [
			'pub async fn broken(value Int) -> Int {',
			'\treturn 0',
			'}',
			'async test {',
			'\tdiscard 1',
			'}',
			'pub const : Int = 1',
			'pub fn after() -> Int {',
			'\treturn 1',
			'}',
			'',
		].join('\n');
		const result = parse(loaded.module, source);
		assert.equal(result.accepted, false);
		assert.ok(result.diagnostics.length >= 3);
		assert.ok(result.nodes.some(item => item.kind === 'FunctionDeclaration' && item.text === 'broken'));
		assert.ok(result.nodes.some(item => item.kind === 'TestDeclaration'));
		assert.ok(result.nodes.some(item => item.kind === 'TopLevelValueDeclaration'));
		assert.ok(result.nodes.some(item => item.kind === 'FunctionDeclaration' && item.text === 'after'));

		for (const prefix of [
			'async internal', 'internal pub', 'pub internal', 'internal internal', 'async pub',
			'async async', 'pub pub', 'internal async async', 'pub async internal', 'unsafe',
		]) {
			const text = prefix + ' fn bad() -> Int => 0\npub fn after() -> Int => 1\n';
			const parsed = parse(loaded.module, text);
			assert.equal(parsed.accepted, false, prefix);
			const end = text.indexOf(' ');
			assert.deepEqual(parsed.diagnostics.map(d => [d.code, d.span.start.offset, d.span.end.offset]), [['L0002', 0, end]]);
			const functions = parsed.nodes.filter(node => node.kind === 'FunctionDeclaration');
			assert.deepEqual(functions.map(node => node.text), ['bad', 'after']);
			const [bad, after] = functions;
			assert.ok(bad && after);
			assert.ok(!bad.children.some(id => parsed.nodes[id]?.kind === 'FunctionModifiers'));
			const modifier = after.children.map(id => parsed.nodes[id]).find(node => node?.kind === 'FunctionModifiers');
			assert.ok(modifier);
			assert.equal(modifier.text, 'public');
			assert.equal(modifier.span.start.offset, text.indexOf('pub fn after'));
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

function parse(module: FrontendParserModule, source: string): ParseResult {
	const encoded = module.parseFrontendContract(source);
	if (encoded.$tag !== 'Ok') {
		throw new Error('Frontend parser contract failed: ' + JSON.stringify(encoded.$values[0]));
	}
	return JSON.parse(encoded.$values[0]) as ParseResult;
}

async function loadFrontendParser(): Promise<{ readonly root: string; readonly module: FrontendParserModule }> {
	const result = await buildProject(mvpRoot, { write: false });
	const errors = result.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => item.code + ':' + item.message), []);

	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'selfhost-executable-declaration-ast-'));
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
	const moduleUrl = pathToFileURL(join(root, 'main.js')).href + '?test=' + Date.now();
	return { root, module: await import(moduleUrl) as FrontendParserModule };
}

test('a missing parameter-list close does not consume the return type or next declaration', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const parameters of ['', 'value: Int ']) {
			const source = `pub fn broken(${parameters}-> Int {\n return 0\n}\npub fn after() -> Int => 1\n`;
			const result = parse(loaded.module, source);
			assert.equal(result.accepted, false);
			assert.deepEqual(result.diagnostics.map(item => [item.code, item.message, item.span.start.offset]),
				[['L0002', 'Expected ) to end parameters', source.indexOf('->')]]);
			const broken = result.nodes.find(item => item.kind === 'FunctionDeclaration' && item.text === 'broken');
			assert.ok(broken);
			assert.ok(broken.children.some(id => result.nodes[id]?.kind === 'ReturnType'));
			assert.ok(broken.children.some(id => result.nodes[id]?.kind === 'Block'));
			assert.ok(result.nodes.some(item => item.kind === 'FunctionDeclaration' && item.text === 'after'));
		}

		const valid = parse(loaded.module, 'pub fn call(callback: (Int) -> Int) -> Int => callback(42)\n');
		assert.equal(valid.accepted, true, JSON.stringify(valid.diagnostics));
		assert.ok(valid.nodes.some(item => item.kind === 'FunctionTypeReference'));
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

// A long element exhausts the bounded token window. Retrying against the
// complete input must preserve the caller's grammar in both directions.
test('arrow annotations and application tuples keep their context across token windows', async () => {
	const loaded = await loadFrontendParser();
	try {
		for (const depth of [0, 16]) {
			const element = 'List<'.repeat(depth) + 'Int' + '>'.repeat(depth);
			const type = '(' + element + ') -> Int';
			const annotated = parse(loaded.module, 'pub fn call(callback: ' + type + ') -> Int => 1\npub fn after() -> Int => 2\n');
			assert.equal(annotated.accepted, true, JSON.stringify(annotated.diagnostics));
			assert.ok(annotated.nodes.some(item => item.kind === 'FunctionTypeReference'));
			assert.ok(annotated.nodes.some(item => item.kind === 'FunctionDeclaration' && item.text === 'after'));

			const source = 'fn read(raw: Unknown) -> Int {\n let x = Json.decode<' + type + '>(raw)\n return 1\n}\n';
			const applied = parse(loaded.module, source);
			assert.equal(applied.accepted, false);
			assert.deepEqual(applied.diagnostics.map(item => [item.code, item.message, item.span.start.offset]), [
				['L0002', 'Expected Comma, received )', source.indexOf(')', source.indexOf(type))],
			]);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});
