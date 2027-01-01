import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseSource } from '@virune/compiler/experimental';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { filePathToUri } from '../src/analysis/position.js';
import { autoImportItems } from '../src/features/auto-import.js';
import { organizeImportsAction } from '../src/features/imports.js';

const path = join(tmpdir(), 'virune-imports.virune');
const uri = filePathToUri(path);
const a = 'import { alpha } from "./a.virune"';
const b = 'import type { beta } from "./b.virune"';
const z = 'import type { zebra } from "./z.virune"';
const main = 'pub fn main() -> Int => 42';

function parse(text: string) {
	const module = parseSource({ id: 1, path, text });
	assert.deepEqual(module.diagnostics, [], text);
	assert.ok(module.ast);
	return module;
}

function organize(text: string, expected: string): void {
	const action = organizeImportsAction(parse(text));
	assert.equal(action?.kind, 'source.organizeImports', text);
	const edits = action?.edit?.changes?.[uri];
	assert.ok(edits?.length);
	const document = TextDocument.create(uri, 'virune', 1, text);
	const actual = TextDocument.applyEdits(document, edits);
	assert.equal(actual, expected);
	assert.equal(organizeImportsAction(parse(actual)), undefined, 'organizing twice must be a no-op');
}

test('organize imports moves whole declarations, including inner and trailing comments', () => {
	const header = '//! Module header 🪴';
	const multiline = [
		'pub import {',
		'\tzebra, // first',
		'\t// not an import js "decoy"',
		'\tzoom as closeUp,',
		'} from "./a.virune" // source 🧭',
	].join('\n');
	const single = a + ' // source α';
	organize(
		[header, multiline, single, '', main, ''].join('\n'),
		[header, single, multiline, '', main, ''].join('\n'),
	);
});

test('organize imports keeps blank lines, standalone comments and other groups in place', () => {
	const note = '// preserve this import for the editor';
	const input = [z, b, '', note, a, '', 'pub ' + z, 'pub ' + a, '', main];
	const expected = [b, z, '', note, a, '', 'pub ' + a, 'pub ' + z, '', main];
	organize(input.join('\n'), expected.join('\n'));
	assert.equal(organizeImportsAction(parse([z, note, a, main].join('\n'))), undefined);
});

test('organize imports preserves CRLF, whitespace and the original end of file', () => {
	for (const newline of ['\r\n', '\n']) {
		const first = '\timport type { User } from "./user.virune"  ';
		const second = a + '\t';
		for (const suffix of ['', newline, newline + newline + main]) {
			organize(first + newline + second + suffix, second + newline + first + suffix);
		}
	}
});

test('organize imports never reorders runtime JavaScript imports or crosses a side effect', () => {
	const effects = [
		'import js "z-init"',
		'import js { start } from "b-lib"',
		'import js handler from "a-lib"',
		'import js * as api from "api"',
		'import {} from "./register.virune"',
	];
	assert.equal(organizeImportsAction(parse([...effects, main].join('\n'))), undefined);
	organize([z, b, ...effects, 'pub ' + z, a, main].join('\n'), [b, z, ...effects, a, 'pub ' + z, main].join('\n'));
});

test('organize imports preserves the load order of distinct Virune providers with transitive effects', () => {
	const first = 'import { start } from "./z.virune"';
	const last = 'import { finish } from "./y.virune"';
	const sameModule = 'import { charlie } from "./a.virune"';
	assert.equal(organizeImportsAction(parse([first, a, last].join('\n'))), undefined);
	organize([first, sameModule, a, last].join('\n'), [first, a, sameModule, last].join('\n'));
});

test('organize imports keeps erased types on a stable side of public runtime imports', () => {
	const first = 'pub import { start } from "./z.virune"';
	const last = 'pub import { finish } from "./a.virune"';
	const type = 'import js type { Shape } from "adapter"';
	const stable = [first, last, type].join('\n');
	assert.equal(organizeImportsAction(parse(stable)), undefined);
	organize([type, first, last].join('\n'), [first, type, last].join('\n'));
});

test('organize imports does not offer a partial rewrite of an invalid module', () => {
	const source = z + '\nimport { broken,\n' + a + '\n';
	const parsed = parseSource({ id: 1, path, text: source });
	assert.ok(parsed.diagnostics.some(d => d.severity === 'error'));
	assert.equal(organizeImportsAction(parsed), undefined);
});

const helper = 'import { helper } from "./helper.virune"';
const autoImport = { name: 'helper', kind: 'function', modulePath: join(tmpdir(), 'helper.virune') } as const;

function insert(text: string, expected: string): void {
	const module = parse(text);
	const [item] = autoImportItems([autoImport], module, module.source, new Set());
	assert.ok(item?.additionalTextEdits);
	const document = TextDocument.create(uri, 'virune', 1, text);
	const actual = TextDocument.applyEdits(document, item.additionalTextEdits);
	assert.equal(actual, expected);
	assert.equal(parse(actual).ast?.imports.at(-1)?.items[0]?.local, autoImport.name);
}

test('auto import inserts after the last complete declaration and before declaration docs', () => {
	for (const newline of ['\n', '\r\n']) {
		const before = [a, 'import {', '  beta,', '  gamma as third,', '} from "./b.virune" // 🪴'];
		const after = ['/// Entry point.', main, ''];
		insert([...before, ...after].join(newline), [...before, helper, ...after].join(newline));
	}
});

test('auto import respects module documentation, unsafe headers and line endings', () => {
	for (const lines of [[], ['//! Docs'], ['unsafe module'], ['//! Docs', '//! More', 'unsafe module // note']]) {
		const after = ['/// Entry point.', main, ''];
		insert([...lines, ...after].join('\r\n'), [...lines, helper, ...after].join('\r\n'));
	}
});

test('auto import separates unterminated last lines without changing their EOF convention', () => {
	insert('', helper + '\n');
	for (const last of [a, 'import js "setup"', '//! Docs', 'unsafe module', a + ' // comment']) {
		insert(last, last + '\n' + helper);
	}
	insert('//! Docs\r\n' + a, '//! Docs\r\n' + a + '\r\n' + helper);
});

test('empty declarations do not hide preceding imports or unsafe headers', () => {
	for (const declaration of ['record Marker {}', 'pub record Other {}', 'enum Empty {}']) {
		organize([z, b, declaration].join('\n'), [b, z, declaration].join('\n'));
		insert([a, declaration].join('\n'), [a, helper, declaration].join('\n'));
		insert(['unsafe module', declaration].join('\r\n'), ['unsafe module', helper, declaration].join('\r\n'));
	}
});

test('import edits still work when a cloned module lacks parser metadata', () => {
	const text = [z, b, 'record Marker {}'].join('\n');
	const module = structuredClone(parse(text));
	const edits = organizeImportsAction(module)?.edit?.changes?.[uri];
	assert.ok(edits);
	const document = TextDocument.create(uri, 'virune', 1, text);
	assert.equal(TextDocument.applyEdits(document, edits), [b, z, 'record Marker {}'].join('\n'));
	const [item] = autoImportItems([autoImport], module, module.source, new Set());
	assert.ok(item?.additionalTextEdits);
	assert.equal(TextDocument.applyEdits(document, item.additionalTextEdits), [z, b, helper, 'record Marker {}'].join('\n'));
});

test('auto import quotes the module specifier as a single string literal', () => {
	const module = parse(main);
	const symbol = { ...autoImport, modulePath: join(tmpdir(), 'part"two.virune') };
	const [item] = autoImportItems([symbol], module, module.source, new Set());
	assert.ok(item?.additionalTextEdits);
	const edited = TextDocument.applyEdits(TextDocument.create(uri, 'virune', 1, main), item.additionalTextEdits);
	assert.equal(parse(edited).ast?.imports[0]?.source, './part"two.virune');
});

test('auto import skips a stale or unparseable import list', () => {
	const module = parse(a + '\n' + main);
	const stale = { ...module.source, text: main };
	const invalid = parseSource({ ...module.source, text: 'import { broken,\n' });
	assert.deepEqual(autoImportItems([autoImport], module, stale, new Set()), []);
	assert.deepEqual(autoImportItems([autoImport], invalid, invalid.source, new Set()), []);
});
