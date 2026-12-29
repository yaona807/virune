import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildProject } from '../src/project/project.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import type { KernelInputV1 } from '../src/selfhost/contract.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const mvpRoot = join(repositoryRoot, 'selfhost', 'mvp');
const temporaryRoot = join(repositoryRoot, '.test-tmp');

type ViruneResult<T> = { readonly $tag: 'Ok' | 'Err'; readonly $values: readonly [T] };
type ViruneEnum = string | { readonly tag: string; readonly values: readonly unknown[] };
type Position = { readonly offset: number; readonly line: number; readonly column: number };
type Span = { readonly start: Position; readonly end: Position };
type Token = { readonly kind: ViruneEnum; readonly text: string; readonly span: Span };
type Comment = { readonly kind: ViruneEnum; readonly text: string; readonly span: Span };
type Diagnostic = { readonly code: string; readonly severity: string; readonly message: string; readonly span: Span };
type LexResult = {
	readonly tokens: readonly Token[];
	readonly comments: readonly Comment[];
	readonly diagnostics: readonly Diagnostic[];
};

type FrontendLexerModule = {
	readonly lexFrontend: (source: string) => ViruneResult<string>;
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

test('Stage 0 frontend lexer recognizes the complete lexical vocabulary deterministically', async () => {
	const loaded = await loadFrontendLexer();
	try {
		const source = [
			'pub async fn main<T>(value: Int) -> Bool uses io {',
			'\tlet hex = 0x2a',
			'\tlet binary = 0b1010n',
			'\tlet ratio = 1_2.5e+2',
			'\treturn value >= 2 && value != 0 || false',
			'}',
			'',
		].join('\n');
		const first = lex(loaded.module, source);
		const second = lex(loaded.module, source);
		assert.deepEqual(first, second);
		assert.deepEqual(first.diagnostics, []);
		assert.equal(enumTag(first.tokens.at(-1)?.kind), 'EndOfFile');
		assert.deepEqual(
			first.tokens.filter(item => enumTag(item.kind) !== 'NewLine' && enumTag(item.kind) !== 'EndOfFile').map(item => item.text),
			['pub', 'async', 'fn', 'main', '<', 'T', '>', '(', 'value', ':', 'Int', ')', '->', 'Bool', 'uses', 'io', '{', 'let', 'hex', '=', '0x2a', 'let', 'binary', '=', '0b1010n', 'let', 'ratio', '=', '1_2.5e+2', 'return', 'value', '>=', '2', '&&', 'value', '!=', '0', '||', 'false', '}'],
		);
		assert.equal(enumTag(first.tokens.find(item => item.text === '0x2a')?.kind), 'IntLiteral');
		assert.equal(enumTag(first.tokens.find(item => item.text === '0b1010n')?.kind), 'BigIntLiteral');
		assert.equal(enumTag(first.tokens.find(item => item.text === '1_2.5e+2')?.kind), 'FloatLiteral');
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend lexer preserves comment metadata and normalizes CRLF positions', async () => {
	const loaded = await loadFrontendLexer();
	try {
		const result = lex(loaded.module, '//! Module docs\r\n\r\n/// Item docs\r\n@deprecated\r\npub fn main() -> Unit {\r\n\treturn\r\n}\r\n//// ordinary\r\n');
		assert.deepEqual(result.comments.map(item => [enumTag(item.kind), item.text]), [
			['ModuleDocumentation', 'Module docs'],
			['DeclarationDocumentation', 'Item docs'],
			['Ordinary', '// ordinary'],
		]);
		assert.equal(result.comments[1]?.span.start.line, 3);
		assert.equal(result.tokens.find(item => item.text === '@')?.span.start.line, 4);
		assert.deepEqual(result.diagnostics, []);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend lexer keeps diagnostic and token boundaries separate across horizontal runs', async () => {
	const loaded = await loadFrontendLexer();
	try {
		const result = lex(loaded.module, '\t  "😀\\q" 0x_n 12e-\r\n\t0b101_1n // 🙉\r\n    ');
		const point = (offset: number, line = 1, column = offset + 1): Position => ({ offset, line, column });
		const span = (start: Position, end: Position): Span => ({ start, end });
		assert.deepEqual(result.diagnostics.map(item => [item.message, item.span]), [
			['Invalid string escape', span(point(5), point(7))],
			['Invalid numeric literal 0x_', span(point(9), point(12))],
			['Invalid numeric literal 12e-', span(point(14), point(18))],
		]);
		assert.deepEqual(result.tokens.map(item => [item.text, item.span]), [
			['"😀\\q"', span(point(3), point(8))],
			['0x_n', span(point(9), point(13))],
			['12e-', span(point(14), point(18))],
			['\n', span(point(18), point(20, 2, 1))],
			['0b101_1n', span(point(21, 2, 2), point(29, 2, 10))],
			['\n', span(point(34, 2, 15), point(36, 3, 1))],
			['', span(point(40, 3, 5), point(40, 3, 5))],
		]);
		assert.deepEqual(result.comments.map(item => item.span), [span(point(30, 2, 11), point(34, 2, 15))]);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend lexer preserves code-point spans after long same-line runs', async () => {
	const loaded = await loadFrontendLexer();
	try {
		const indent = ' \t'.repeat(80);
		const identifier = 'name_2'.repeat(60);
		const literal = String.raw`"🍑\\\"文字"`;
		const comment = '😀語'.repeat(120);
		const line = indent + identifier + ' ' + literal + ' // ' + comment;
		const source = line + '\r\n' + indent + '"unclosed🍑';
		const result = lex(loaded.module, source);
		assert.deepEqual(result.tokens.map(item => item.text), [identifier, literal, '\n', '"unclosed🍑', '']);
		assert.equal(result.comments[0]?.text, comment);
		assert.equal(result.comments[0]?.span.end.offset, [...line].length);
		assert.equal(result.tokens[0]?.span.start.column, indent.length + 1);
		assert.equal(result.tokens[1]?.span.end.offset, indent.length + identifier.length + 1 + [...literal].length);
		assert.deepEqual(result.diagnostics.map(item => item.span), [{
			start: { offset: [...line].length + 2 + indent.length, line: 2, column: indent.length + 1 },
			end: { offset: [...source].length, line: 2, column: indent.length + 1 + [...'"unclosed🍑'].length },
		}]);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend lexer applies the normative soft-line rules without suppressing brace line ends', async () => {
	const loaded = await loadFrontendLexer();
	try {
		const source = 'pub fn main(\nvalue: Int,\n) -> Int {\nlet first = value +\n1\nif first > 0 {\nreturn first\n}\nelse {\nreturn 0\n}\n}\n';
		const result = lex(loaded.module, source);
		const newLines = result.tokens.filter(item => enumTag(item.kind) === 'NewLine').map(item => item.span.start.line);
		assert.deepEqual(newLines, [3, 5, 6, 7, 9, 10, 11, 12]);
		assert.deepEqual(result.diagnostics, []);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend lexer reports malformed literals and agrees with Legacy on lexical rejection', async () => {
	const loaded = await loadFrontendLexer();
	try {
		const source = 'pub fn main() -> Int {\n\tlet value = $bad\n\treturn value\n}\n';
		const result = lex(loaded.module, source);
		assert.equal(result.diagnostics[0]?.code, 'L0001');
		assert.equal(result.diagnostics[0]?.message, 'Unexpected character $');
		const legacy = await compileWithLegacyKernel(kernelInput(source));
		assert.equal(legacy.accepted, false);
		assert.equal(legacy.diagnostics[0]?.code, result.diagnostics[0]?.code);
		assert.equal(legacy.diagnostics[0]?.span.start.line, result.diagnostics[0]?.span.start.line);
		assert.equal(legacy.diagnostics[0]?.span.start.column, result.diagnostics[0]?.span.start.column);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend lexer retains token order and newline context at chunk boundaries', async () => {
	const loaded = await loadFrontendLexer();
	try {
		for (const count of [127, 128, 129, 383, 384, 385]) {
			const identifiers = Array.from({ length: count }, (_, i) => `name${i}`);
			const prefix = identifiers.join(' ');
			const softSource = prefix + ' +\r\n\r\n 42 // 😀';
			const soft = lex(loaded.module, softSource);
			assert.deepEqual(soft.tokens.map(item => item.text), [...identifiers, '+', '42', '']);
			assert.deepEqual(soft.tokens.at(-2)?.span.start, { offset: prefix.length + 7, line: 3, column: 2 });
			assert.deepEqual(soft.tokens.at(-1)?.span.start, { offset: [...softSource].length, line: 3, column: 9 });
			assert.deepEqual(soft.comments.map(item => item.text), ['😀']);
			assert.deepEqual(soft.diagnostics, []);

			const hard = lex(loaded.module, prefix + '\r\n\r\n $last');
			assert.deepEqual(hard.tokens.map(item => item.text), [...identifiers, '\n', '\n', 'last', '']);
			assert.deepEqual(hard.tokens.slice(-4, -2).map(item => item.span.start.offset), [prefix.length, prefix.length + 2]);
			assert.deepEqual(hard.diagnostics.map(item => item.span.start), [{ offset: prefix.length + 5, line: 3, column: 2 }]);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('frontend lexer reuses lookahead across long soft and hard newline runs', async () => {
	const loaded = await loadFrontendLexer();
	try {
		const gap = '\r\n'.repeat(512);
		const source = 'left +' + gap + 'right' + gap + 'tail' + gap + '+ end';
		const result = lex(loaded.module, source);
		assert.deepEqual(result.tokens.filter(item => enumTag(item.kind) !== 'NewLine').map(item => item.text),
			['left', '+', 'right', 'tail', '+', 'end', '']);
		const breaks = result.tokens.filter(item => enumTag(item.kind) === 'NewLine');
		assert.equal(breaks.length, 512);
		assert.deepEqual(breaks[0]?.span.start, { offset: 1035, line: 513, column: 6 });
		assert.deepEqual(breaks.at(-1)?.span.end, { offset: 2059, line: 1025, column: 1 });
		assert.deepEqual(result.diagnostics, []);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

function enumTag(value: ViruneEnum | undefined): string | undefined {
	return typeof value === 'string' ? value : value?.tag;
}

function lex(module: FrontendLexerModule, source: string): LexResult {
	const encoded = module.lexFrontend(source);
	assert.equal(encoded.$tag, 'Ok');
	const value = encoded.$values[0];
	assert.equal(typeof value, 'string');
	return JSON.parse(value) as LexResult;
}

async function loadFrontendLexer(): Promise<{ readonly root: string; readonly module: FrontendLexerModule }> {
	const result = await buildProject(mvpRoot, { write: false });
	const errors = result.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => `${item.code}:${item.message}`), []);

	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'selfhost-frontend-lexer-'));
	const configuredOutDir = resolve(mvpRoot, 'dist');
	const outputPaths: string[] = [];
	for (const built of result.modules) {
		if (built.output === undefined || built.outputPath === undefined) continue;
		const outputPath = join(root, relative(configuredOutDir, built.outputPath));
		await mkdir(dirname(outputPath), { recursive: true });
		await writeFile(outputPath, built.output.code);
		outputPaths.push(outputPath);
	}
	for (const outputPath of outputPaths.sort()) {
		await execFileAsync(process.execPath, ['--check', outputPath]);
	}
	const moduleUrl = `${pathToFileURL(join(root, 'frontend-lexer.js')).href}?test=${Date.now()}`;
	return { root, module: await import(moduleUrl) as FrontendLexerModule };
}
