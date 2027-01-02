import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProjectManager } from '../src/analysis/project-manager.js';
import { ProjectSemanticIndex, type SymbolOccurrence } from '../src/analysis/semantic-index.js';
import { filePathToUri, offsetToPosition } from '../src/analysis/position.js';
import { collectWorkspaceExports } from '../src/features/auto-import.js';
import { completionItems } from '../src/features/completion.js';
import { codeLenses } from '../src/features/code-lens.js';
import { defaultEditorInformationSettings } from '../src/editor-information.js';
import { organizeImportsAction } from '../src/features/imports.js';
import {
	declarationAt,
	definitionAt,
	documentHighlightsAt,
	incomingCalls,
	outgoingCalls,
	prepareCallHierarchyAt,
	prepareRenameAt,
	referencesAt,
	renameAt,
	typeDefinitionAt,
} from '../src/features/navigation.js';
import { workspaceSymbols } from '../src/features/workspace-symbols.js';

async function projectFixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), 'virune-semantic-navigation-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sourceDirectory = join(root, 'src');
	await mkdir(sourceDirectory);
	await writeFile(join(root, 'virune.json'), JSON.stringify({
		languageVersion: '1.0',
		platform: 'node',
		sourceDir: 'src',
		outDir: 'dist',
		entry: 'src/main.virune',
		target: 'es2022',
		sourceMap: true,
		sourcesContent: true,
	}));
	const utilityPath = join(sourceDirectory, 'utility.virune');
	const barrelPath = join(sourceDirectory, 'barrel.virune');
	const mainPath = join(sourceDirectory, 'main.virune');
	const consumerPath = join(sourceDirectory, 'consumer.virune');
	const utilityText = `pub record User {
	name: String
}

pub fn helper(value: Int) -> Int => value + 1

pub enum Status {
	Active
	Inactive
}
`;
	const barrelText = `pub import { helper, User, Status } from "./utility.virune"
`;
	const mainText = `import { helper as runHelper, User, Status } from "./barrel.virune"

pub fn caller(user: User) -> Int => runHelper(1)
pub fn userName(user: User) -> String => user.name
pub fn defaultUser() -> User => User { name: "Virune" }
pub fn userFromName(name: String) -> User => User { name }
pub fn activeStatus() -> Status => Status.Active
pub fn localValue() -> Int {
	let mut total = 1
	total = total + 1
	return total
}
`;
	const consumerText = 'pub fn orphanUtility() -> Int => 1\n';
	await writeFile(utilityPath, utilityText);
	await writeFile(barrelPath, barrelText);
	await writeFile(mainPath, mainText);
	await writeFile(consumerPath, consumerText);
	const documents = [TextDocument.create(filePathToUri(mainPath), 'virune', 1, mainText)];
	const manager = new ProjectManager({ getOpenDocuments: () => documents, workspaceFolders: [root] });
	const snapshot = await manager.analyze(documents[0]!.uri);
	assert.ok(snapshot);
	assert.equal(snapshot.result.diagnostics.filter(diagnostic => diagnostic.severity === 'error').length, 0);
	const main = snapshot.modulesByPath.get(mainPath);
	const utility = snapshot.modulesByPath.get(utilityPath);
	const consumer = snapshot.modulesByPath.get(consumerPath);
	assert.ok(main);
	assert.ok(utility);
	assert.ok(consumer);
	return { root, snapshot, main, utility, consumer, mainPath, utilityPath, barrelPath, consumerPath, mainText, utilityText, consumerText };
}

test('semantic navigation follows aliases and re-exports to the original definition', async t => {
	const fixture = await projectFixture(t);
	const callOffset = fixture.mainText.lastIndexOf('runHelper');
	const position = offsetToPosition(fixture.main.source, callOffset);
	const declaration = declarationAt(fixture.snapshot, filePathToUri(fixture.mainPath), position);
	assert.ok(declaration);
	assert.equal(declaration.targetUri, filePathToUri(fixture.mainPath));
	assert.equal(declaration.targetSelectionRange.start.line, 0);
	assert.equal(declaration.targetSelectionRange.start.character > 0, true);
	const definition = definitionAt(fixture.snapshot, filePathToUri(fixture.mainPath), position);
	assert.ok(definition);
	assert.equal(definition.targetUri, filePathToUri(fixture.utilityPath));
	assert.equal(definition.targetSelectionRange.start.line, 4);
	const references = referencesAt(fixture.snapshot, filePathToUri(fixture.mainPath), position, true);
	assert.equal(references.some(location => location.uri === filePathToUri(fixture.utilityPath)), true);
	assert.equal(references.some(location => location.uri === filePathToUri(fixture.mainPath)), true);
	const highlights = documentHighlightsAt(fixture.snapshot, filePathToUri(fixture.mainPath), position);
	assert.equal(highlights.length >= 2, true);
});

test('type definition resolves imported record types', async t => {
	const fixture = await projectFixture(t);
	const offset = fixture.mainText.indexOf('User', fixture.mainText.indexOf('caller'));
	const definition = typeDefinitionAt(
		fixture.snapshot,
		filePathToUri(fixture.mainPath),
		offsetToPosition(fixture.main.source, offset),
	);
	assert.ok(definition);
	assert.equal(definition.targetUri, filePathToUri(fixture.utilityPath));
	assert.equal(definition.targetSelectionRange.start.line, 0);
});


test('local variables expose definitions, read/write highlights, and safe rename edits', async t => {
	const fixture = await projectFixture(t);
	const returnOffset = fixture.mainText.lastIndexOf('total');
	const position = offsetToPosition(fixture.main.source, returnOffset);
	const definition = definitionAt(fixture.snapshot, filePathToUri(fixture.mainPath), position);
	assert.ok(definition);
	assert.equal(definition.targetUri, filePathToUri(fixture.mainPath));
	const highlights = documentHighlightsAt(fixture.snapshot, filePathToUri(fixture.mainPath), position);
	assert.equal(highlights.length >= 4, true);
	assert.equal(new Set(highlights.map(highlight => highlight.kind)).size >= 2, true);
	const edit = renameAt(fixture.snapshot, filePathToUri(fixture.mainPath), position, 'count');
	assert.ok(edit?.changes);
	assert.equal((edit.changes[filePathToUri(fixture.mainPath)]?.length ?? 0) >= 4, true);
	const doc = TextDocument.create(filePathToUri(fixture.mainPath), 'virune', 1, fixture.mainText);
	assert.equal(TextDocument.applyEdits(doc, edit.changes[doc.uri] ?? []), fixture.mainText.replaceAll('total', 'count'));
});

async function applyCheckedRename(text: string, at: string, newName: string): Promise<string> {
	const uri = filePathToUri(join(tmpdir(), 'virune-record-rename.virune'));
	let document = TextDocument.create(uri, 'virune', 1, text);
	const manager = new ProjectManager({ getOpenDocuments: () => [document] });
	const snapshot = await manager.analyze(uri);
	assert.ok(snapshot);
	assert.deepEqual(snapshot.result.diagnostics.filter(item => item.severity === 'error'), []);
	const offset = text.indexOf(at);
	assert.notEqual(offset, -1);
	const edits = renameAt(snapshot, uri, document.positionAt(offset), newName)?.changes?.[uri];
	assert.ok(edits);
	const revised = TextDocument.applyEdits(document, edits);
	document = TextDocument.create(uri, 'virune', 2, revised);
	const checked = await manager.analyze(uri);
	assert.ok(checked);
	assert.equal(checked.modulesByPath.get(checked.requestedPath)?.source.text, revised);
	assert.deepEqual(checked.result.diagnostics.filter(item => item.severity === 'error'), []);
	return revised;
}

test('renaming a parameter keeps the field selected by shorthand construction and update', async () => {
	const text = `record Box {
	x: Int
	n: Int
}

fn apply(b: Box, x: Int) -> Box => b with { x }
fn make(x: Int) -> Box => Box { x, n: 7 }
pub fn main() -> Int => apply(make(5), 3).x
`;
	// Both fields have the same type. Replacing { x } with { n } would still compile.
	assert.equal(await applyCheckedRename(text, 'x: Int) -> Box => b', 'n'),
		text.replace('b: Box, x: Int', 'b: Box, n: Int').replace('with { x }', 'with { x: n }'));
	assert.equal(await applyCheckedRename(text, 'x: Int) -> Box => Box', 'value'),
		text.replace('make(x: Int)', 'make(value: Int)').replace('Box { x,', 'Box { x: value,'));
});

test('field rename changes labels and selectors independently of same-named values and pattern bindings', async () => {
	const text = `record Box { x: Int }
fn make(x: Int) -> Box => Box { x: x }
fn read(b: Box) -> Int => match b { Box { x } => x }
pub fn main() -> Int => read(make(3)) + make(4).x
`;
	assert.equal(await applyCheckedRename(text, 'x: Int }', 'value'),
		text.replace('Box { x: Int', 'Box { value: Int').replace('x: x', 'value: x')
			.replace('Box { x }', 'Box { value: x }').replace('make(4).x', 'make(4).value'));
	assert.equal(await applyCheckedRename(text, 'x }\npub', 'item'),
		text.replace('Box { x } => x', 'Box { x: item } => item'));
});

test('field rename preserves uppercase bindings without introducing a variant pattern', async () => {
	const text = `pub record Box { Large: Int }
fn read(v: Box) -> Int => match v { Box { Large } => Large }
pub fn main() -> Int => read(Box { Large: 1 })
`;
	const uri = filePathToUri(join(tmpdir(), 'virune-pattern-field.virune'));
	const document = TextDocument.create(uri, 'virune', 1, text);
	const snapshot = await new ProjectManager({ getOpenDocuments: () => [document] }).analyze(uri);
	assert.ok(snapshot);
	assert.deepEqual(snapshot.result.diagnostics.filter(d => d.severity === 'error'), []);
	for (const needle of ['Large: Int', 'Large: 1']) {
		const position = document.positionAt(text.indexOf(needle));
		assert.equal(renameAt(snapshot, uri, position, 'smaller'), undefined);
		assert.equal(prepareRenameAt(snapshot, uri, position), undefined);
	}
	const explicit = text.replace('Large } => Large', 'Large: item } => item');
	assert.equal(await applyCheckedRename(text, 'Large }\npub', 'item'), explicit);
	assert.equal(await applyCheckedRename(explicit, 'Large: Int', 'smaller'), explicit.replaceAll('Large', 'smaller'));
});

test('a record pattern head needs a plain identifier even when renamed from a type annotation', async () => {
	const text = `pub record Box { v: Int }
pub fn read(p: Box) -> Int => match p { Box { v } => v }
`;
	const uri = filePathToUri(join(tmpdir(), 'virune-pattern-head.virune'));
	const document = TextDocument.create(uri, 'virune', 1, text);
	const snapshot = await new ProjectManager({ getOpenDocuments: () => [document] }).analyze(uri);
	assert.ok(snapshot);
	for (const needle of ['Box { v:', 'Box)', 'Box { v }']) {
		const position = document.positionAt(text.indexOf(needle));
		for (const next of ['by', 'children']) assert.equal(renameAt(snapshot, uri, position, next), undefined);
		assert.equal(await applyCheckedRename(text, needle, 'crate'), text.replaceAll('Box', 'crate'));
	}
	assert.equal(await applyCheckedRename(text, 'v: Int', 'by'),
		text.replace('v: Int', 'by: Int').replace('v } => v', 'by: v } => v'));
});

test('a payload variant pattern also requires a plain identifier', async () => {
	const text = `pub enum Shape { Tag(Int) }
pub fn read(p: Shape) -> Int => match p { Tag(n) => n }
`;
	const uri = filePathToUri(join(tmpdir(), 'virune-variant-name.virune'));
	const document = TextDocument.create(uri, 'virune', 1, text);
	const snapshot = await new ProjectManager({ getOpenDocuments: () => [document] }).analyze(uri);
	assert.ok(snapshot);
	assert.equal(renameAt(snapshot, uri, document.positionAt(text.indexOf('Tag(')), 'children'), undefined);
	assert.equal(await applyCheckedRename(text, 'Tag(n)', 'Item'), text.replaceAll('Tag', 'Item'));
});

test('field rename targets the selected member even when the receiver repeats the label', async () => {
	const text = `record Inner { x: Int }
record Outer { x: Inner }
fn read(x: Outer) -> Int => x.x.x
pub fn main() -> Int => read(Outer { x: Inner { x: 3 } }) + Inner { x: 2 }.x
`;
	assert.equal(await applyCheckedRename(text, 'x: Int', 'n'),
		text.replace('Inner { x: Int', 'Inner { n: Int').replace('x.x.x', 'x.x.n')
			.replace('Inner { x: 3 }', 'Inner { n: 3 }').replace('Inner { x: 2 }.x', 'Inner { n: 2 }.n'));
	assert.equal(await applyCheckedRename(text, 'x: Inner', 'child'),
		text.replace('Outer { x: Inner }', 'Outer { child: Inner }').replace('x.x.x', 'x.child.x')
			.replace('Outer { x: Inner {', 'Outer { child: Inner {'));
});

test('rechecking an unchanged importer keeps shorthand rename positions', async t => {
	const fixture = await projectFixture(t);
	const main = TextDocument.create(filePathToUri(fixture.mainPath), 'virune', 1,
		'import { User } from "./utility.virune"\npub fn make(name: String) -> User => User { name }\n');
	const documents = [main];
	const manager = new ProjectManager({ getOpenDocuments: () => documents, workspaceFolders: [fixture.root] });
	const apply = async () => {
		const snapshot = await manager.analyze(main.uri);
		assert.ok(snapshot);
		assert.deepEqual(snapshot.result.diagnostics.filter(item => item.severity === 'error'), []);
		const position = main.positionAt(main.getText().indexOf('name: String'));
		const edits = renameAt(snapshot, main.uri, position, 'text')?.changes?.[main.uri];
		assert.ok(edits);
		assert.equal(TextDocument.applyEdits(main, edits),
			'import { User } from "./utility.virune"\npub fn make(text: String) -> User => User { name: text }\n');
		return snapshot.result.stats;
	};
	await apply();
	documents.push(TextDocument.create(filePathToUri(fixture.utilityPath), 'virune', 1,
		fixture.utilityText + '\npub fn extra() -> Int => 1\n'));
	const stats = await apply();
	assert.ok(stats.reusedParsedModules > 0 && stats.checkedModules >= 2);
});

test('record rename covers construction and patterns without capturing generic type parameters', async () => {
	const source = (name: string) => `record ${name} { count: Int }
fn identity<Value>(x: Value) -> Value => x
fn read<Item>(input: Item, data: ${name}) -> Int => match data { ${name} { count } => count }
pub fn main() -> Int => read(identity(1), ${name} { count: 4 })
`;
	const text = source('Value');
	for (const name of ['Value { count: Int', 'Value) -> Int', 'Value { count }', 'Value { count: 4']) {
		assert.equal(await applyCheckedRename(text, name, 'Totals'), source('Totals'));
	}
	const uri = filePathToUri(join(tmpdir(), 'virune-type-rename.virune'));
	const document = TextDocument.create(uri, 'virune', 1, text);
	const snapshot = await new ProjectManager({ getOpenDocuments: () => [document] }).analyze(uri);
	assert.ok(snapshot);
	const at = (needle: string) => document.positionAt(text.indexOf(needle));
	assert.equal(renameAt(snapshot, uri, at('Value {'), 'Item'), undefined);
	assert.equal(renameAt(snapshot, uri, at('Value {'), 'totals'), undefined);
	assert.equal(prepareRenameAt(snapshot, uri, at('Value => x')), undefined);
});

test('navigation follows the resolved lambda annotation when a type parameter shares its spelling', async () => {
	const text = `record Value { x: Int }
fn read<Value>(unused: Value) -> Int {
 let copy = fn(p: Value) -> Value => p
 return Value { x: 1 }.x
}
pub fn main() -> Int => read(0)
`;
	const uri = filePathToUri(join(tmpdir(), 'virune-lambda-annotation.virune'));
	const document = TextDocument.create(uri, 'virune', 1, text);
	const snapshot = await new ProjectManager({ getOpenDocuments: () => [document] }).analyze(uri);
	assert.ok(snapshot);
	assert.deepEqual(snapshot.result.diagnostics.filter(d => d.severity === 'error'), []);
	const semantic = snapshot.modulesByPath.get(snapshot.requestedPath)?.semantic;
	assert.ok(semantic);
	const param = [...semantic.symbols.values()].find(symbol => symbol.kind === 'parameter' && symbol.name === 'p');
	assert.ok(param);
	const resolved = semantic.arena.get(param.typeId);
	assert.ok(resolved.kind === 'named' || resolved.kind === 'typeVariable');
	const record = resolved.kind === 'named';
	const at = (part: string) => document.positionAt(text.indexOf(part));
	assert.equal(definitionAt(snapshot, uri, at('Value) -> Int')), undefined);
	assert.equal(definitionAt(snapshot, uri, at('Value) -> Value'))?.targetSelectionRange.start.line, record ? 0 : undefined);
	assert.equal(referencesAt(snapshot, uri, at('Value { x: Int'), true).length, record ? 4 : 2);
	const revised = text.replaceAll('Value {', 'Box {');
	assert.equal(await applyCheckedRename(text, 'Value { x: Int', 'Box'),
		record ? revised.replace('p: Value) -> Value', 'p: Box) -> Box') : revised);
});

test('tuple and function annotation containers add no synthetic references', async () => {
	const text = `record Value { x: Int }
fn hold<T>(item: T) -> Int {
 let copy = fn(pair: (Value, Int), next: fn(Value) -> Value) => pair
 return 0
}
`;
	const uri = filePathToUri(join(tmpdir(), 'virune-composite-annotations.virune'));
	const document = TextDocument.create(uri, 'virune', 1, text);
	const snapshot = await new ProjectManager({ getOpenDocuments: () => [document] }).analyze(uri);
	assert.ok(snapshot);
	const uses = referencesAt(snapshot, uri, document.positionAt(text.indexOf('Value {')), true);
	assert.deepEqual(uses.map(site => document.getText(site.range)), ['Value', 'Value', 'Value', 'Value']);
	assert.equal(await applyCheckedRename(text, 'Value {', 'Item'), text.replaceAll('Value', 'Item'));
});

test('rename checks only the scopes where a local name is bound', async () => {
	const text = `pub fn main() -> Int {
	let total = (fn(n: Int) => n + 1)(3)
	let add = fn(value: Int) => value + total
	return add(2)
}
`;
	assert.equal(await applyCheckedRename(text, 'total', 'n'), text.replaceAll('total', 'n'));
	const uri = filePathToUri(join(tmpdir(), 'virune-local-rename.virune'));
	const document = TextDocument.create(uri, 'virune', 1, text);
	const snapshot = await new ProjectManager({ getOpenDocuments: () => [document] }).analyze(uri);
	assert.ok(snapshot);
	for (const [name, next] of [['total', 'value'], ['value', 'total']] as const) {
		assert.equal(renameAt(snapshot, uri, document.positionAt(text.indexOf(name)), next), undefined);
	}
	const match = 'pub fn main() -> Int => match Some(4) { Some(x) if x > 3 => x, Some(n) => n, None => 0 }\n';
	assert.equal(await applyCheckedRename(match, 'x)', 'n'), match.replaceAll('x', 'n'));
});

test('a type import alias owns its annotations, constructors and patterns after a re-export', async t => {
	const fixture = await projectFixture(t);
	const text = `import type { User as Person } from "./barrel.virune"
fn read(p: Person) -> String => match p { Person { name } => name }
pub fn main() -> String => read(Person { name: "Person" })
`;
	const main = TextDocument.create(filePathToUri(fixture.mainPath), 'virune', 2, text);
	const manager = new ProjectManager({ getOpenDocuments: () => [main], workspaceFolders: [fixture.root] });
	const snapshot = await manager.analyze(main.uri);
	assert.ok(snapshot);
	assert.deepEqual(snapshot.result.diagnostics.filter(item => item.severity === 'error'), []);
	const rename = (needle: string) => renameAt(snapshot, main.uri, main.positionAt(text.indexOf(needle)), 'Profile')?.changes;
	for (const site of ['Person }', 'Person)', 'Person { name }', 'Person { name:']) {
		const changes = rename(site);
		assert.ok(changes);
		assert.deepEqual(Object.keys(changes), [main.uri]);
		assert.equal(TextDocument.applyEdits(main, changes[main.uri]!), text.replaceAll(/Person(?!")/gu, 'Profile'));
	}
	const provider = rename('User');
	assert.ok(provider?.[filePathToUri(fixture.utilityPath)]);
	assert.ok(provider[filePathToUri(fixture.barrelPath)]);
	assert.equal(TextDocument.applyEdits(main, provider[main.uri]!), text.replace('User', 'Profile'));
});

test('local rename separates assignment targets, reads and string literals', async () => {
	const text = `pub fn main() -> String {
	let mut label = "label"
	label = label + "label"
	label = "label"
	return label
}
`;
	assert.equal(await applyCheckedRename(text, 'label =', 'item'), `pub fn main() -> String {
	let mut item = "label"
	item = item + "label"
	item = "label"
	return item
}
`);
	assert.equal(await applyCheckedRename(text, 'label\n}', 'item'),
		await applyCheckedRename(text, 'label = label', 'item'));
});

test('declaration names do not point at matching words in initializers or iterables', async () => {
	const text = `const key = "key"
pub fn main() -> String {
	let mut result = key
	for word in ["word"] {
		result = word
	}
	return result
}
`;
	assert.equal(await applyCheckedRename(text, 'key =', 'initial'),
		text.replace('const key', 'const initial').replace('result = key', 'result = initial'));
	assert.equal(await applyCheckedRename(text, 'word in', 'part'),
		text.replace('word in', 'part in').replace('result = word', 'result = part'));
});

test('record fields and enum variants support definition, references, and rename', async t => {
	const fixture = await projectFixture(t);
	const fieldOffset = fixture.mainText.indexOf('name', fixture.mainText.indexOf('user.name'));
	const fieldPosition = offsetToPosition(fixture.main.source, fieldOffset);
	const fieldDefinition = definitionAt(fixture.snapshot, filePathToUri(fixture.mainPath), fieldPosition);
	assert.ok(fieldDefinition);
	assert.equal(fieldDefinition.targetUri, filePathToUri(fixture.utilityPath));
	assert.equal(fieldDefinition.targetSelectionRange.start.line, 1);
	const fieldReferences = referencesAt(fixture.snapshot, filePathToUri(fixture.mainPath), fieldPosition, true);
	assert.equal(fieldReferences.length >= 3, true);
	const fieldRename = renameAt(fixture.snapshot, filePathToUri(fixture.mainPath), fieldPosition, 'displayName');
	assert.ok(fieldRename?.changes);
	assert.equal((fieldRename.changes[filePathToUri(fixture.utilityPath)]?.length ?? 0) > 0, true);
	const mainFieldEdits = fieldRename.changes[filePathToUri(fixture.mainPath)] ?? [];
	assert.equal(mainFieldEdits.length >= 3, true);
	assert.equal(mainFieldEdits.some(edit => edit.newText === 'displayName: name'), true);
	const module = TextDocument.create(filePathToUri(fixture.mainPath), 'virune', 1, fixture.mainText);
	assert.equal(TextDocument.applyEdits(module, mainFieldEdits), fixture.mainText
		.replace('user.name', 'user.displayName')
		.replace('User { name: "Virune" }', 'User { displayName: "Virune" }')
		.replace('User { name }', 'User { displayName: name }'));
	const valueEdit = renameAt(fixture.snapshot, module.uri, module.positionAt(fixture.mainText.indexOf('name: String')), 'label');
	assert.ok(valueEdit?.changes);
	assert.deepEqual(Object.keys(valueEdit.changes), [module.uri]);
	assert.equal(TextDocument.applyEdits(module, valueEdit.changes[module.uri] ?? []), fixture.mainText
		.replace('userFromName(name: String)', 'userFromName(label: String)')
		.replace('User { name }', 'User { name: label }'));

	const variantOffset = fixture.mainText.lastIndexOf('Active');
	const variantDefinition = definitionAt(
		fixture.snapshot,
		filePathToUri(fixture.mainPath),
		offsetToPosition(fixture.main.source, variantOffset),
	);
	assert.ok(variantDefinition);
	assert.equal(variantDefinition.targetUri, filePathToUri(fixture.utilityPath));
	assert.equal(variantDefinition.targetSelectionRange.start.line, 7);
});

test('call hierarchy reports incoming and outgoing calls across modules', async t => {
	const fixture = await projectFixture(t);
	const callerOffset = fixture.mainText.indexOf('caller');
	const [caller] = prepareCallHierarchyAt(
		fixture.snapshot,
		filePathToUri(fixture.mainPath),
		offsetToPosition(fixture.main.source, callerOffset),
	);
	assert.ok(caller);
	const outgoing = outgoingCalls(fixture.snapshot, caller);
	assert.deepEqual(outgoing.map(call => call.to.name), ['helper']);

	const helperOffset = fixture.utilityText.indexOf('helper');
	const [helper] = prepareCallHierarchyAt(
		fixture.snapshot,
		filePathToUri(fixture.utilityPath),
		offsetToPosition(fixture.utility.source, helperOffset),
	);
	assert.ok(helper);
	const incoming = incomingCalls(fixture.snapshot, helper);
	assert.deepEqual(incoming.map(call => call.from.name), ['caller']);
});

test('rename respects identifier tokens and lexical scope without treating contextual words as reserved', async t => {
	const fixture = await projectFixture(t);
	const uri = filePathToUri(fixture.mainPath);
	const at = (needle: string, next: string) => renameAt(fixture.snapshot, uri,
		offsetToPosition(fixture.main.source, fixture.mainText.indexOf(needle)), next);
	for (const invalid of ['_', 'if', 'return', 'with', 'a-b', 'a.b', 'x ', '1name']) {
		assert.equal(at('total', invalid), undefined, invalid);
	}
	for (const valid of ['by', 'children', 'returnValue', '_item', 'user']) {
		assert.ok(at('total', valid)?.changes, valid);
	}
	assert.equal(at('total', 'Int'), undefined);
	assert.equal(at('total', 'runHelper'), undefined);
	assert.equal(at('total', 'defaultUser'), undefined);
	assert.equal(at('localValue', 'user'), undefined);
	assert.equal(at('runHelper', 'user'), undefined);
	assert.ok(at('user.name', 'total')?.changes);
});

test('rename follows a re-exported alias until a consumer introduces its own local name', async t => {
	const fixture = await projectFixture(t);
	const doc = (path: string, text: string) => TextDocument.create(filePathToUri(path), 'virune', 2, text);
	const barrel = doc(fixture.barrelPath, 'pub import { helper as run } from "./utility.virune"\n');
	const main = doc(fixture.mainPath, 'import { run } from "./barrel.virune"\npub fn caller(arg: Int) -> Int => run(arg)\n');
	const consumer = doc(fixture.consumerPath, 'import { run as local } from "./barrel.virune"\npub fn other(arg: Int) -> Int => local(arg)\n');
	const manager = new ProjectManager({ getOpenDocuments: () => [main, barrel, consumer], workspaceFolders: [fixture.root] });
	const snapshot = await manager.analyze(main.uri);
	assert.ok(snapshot);
	assert.deepEqual(snapshot.result.diagnostics.filter(item => item.severity === 'error'), []);
	const at = (document: TextDocument, needle: string, next: string) =>
		renameAt(snapshot, document.uri, document.positionAt(document.getText().indexOf(needle)), next);
	const changed = at(barrel, 'run', 'execute')?.changes;
	assert.ok(changed);
	assert.deepEqual(at(main, 'run(arg)', 'execute')?.changes, changed);
	assert.deepEqual(at(consumer, 'run', 'execute')?.changes, changed);
	assert.equal(changed[filePathToUri(fixture.utilityPath)], undefined);
	for (const file of [main, barrel, consumer]) {
		assert.equal(TextDocument.applyEdits(file, changed[file.uri] ?? []), file.getText().replace(/\brun\b/gu, 'execute'));
	}
	assert.equal(at(barrel, 'run', 'arg'), undefined);
	assert.equal(at(barrel, 'run', 'caller'), undefined);
	assert.ok(at(barrel, 'run', 'other')?.changes);
	const local = at(consumer, 'local(arg)', 'custom')?.changes;
	assert.ok(local);
	assert.deepEqual(Object.keys(local), [consumer.uri]);
	assert.equal(TextDocument.applyEdits(consumer, local[consumer.uri] ?? []), consumer.getText().replaceAll('local', 'custom'));
});

test('an explicit import alias has its own rename scope even with the same spelling', async t => {
	const fixture = await projectFixture(t);
	const text = 'import { helper as helper } from "./utility.virune"\npub fn call() -> Int => helper(1)\n';
	const main = TextDocument.create(filePathToUri(fixture.mainPath), 'virune', 2, text);
	const manager = new ProjectManager({ getOpenDocuments: () => [main], workspaceFolders: [fixture.root] });
	const snapshot = await manager.analyze(main.uri);
	assert.ok(snapshot);
	assert.deepEqual(snapshot.result.diagnostics.filter(item => item.severity === 'error'), []);
	const change = (at: string) => renameAt(snapshot, main.uri, main.positionAt(text.indexOf(at)), 'compute')?.changes;
	const upstream = change('helper as');
	assert.ok(upstream?.[filePathToUri(fixture.utilityPath)]);
	assert.equal(TextDocument.applyEdits(main, upstream[main.uri] ?? []), text.replace('helper as', 'compute as'));
	const local = change('helper }');
	assert.ok(local);
	assert.deepEqual(local, change('helper(1)'));
	assert.deepEqual(Object.keys(local), [main.uri]);
	assert.equal(TextDocument.applyEdits(main, local[main.uri] ?? []),
		text.replace('as helper', 'as compute').replace('helper(1)', 'compute(1)'));
});

test('package definitions stay navigable but rename edits are confined to the local alias', async t => {
	const fixture = await projectFixture(t);
	const dependency = join(fixture.root, 'node_modules', 'shapes');
	await mkdir(dependency, { recursive: true });
	await writeFile(join(dependency, 'package.json'), JSON.stringify({ name: 'shapes', virune: 'index.virune' }));
	const entry = join(dependency, 'index.virune');
	await writeFile(entry, 'pub record Box { x: Int }\npub fn make() -> Box => Box { x: 1 }\n');
	const text = 'import { make as build, Box } from "shapes"\nfn read(b: Box) -> Int => b.x\npub fn main() -> Int => read(build())\n';
	const main = TextDocument.create(filePathToUri(fixture.mainPath), 'virune', 2, text);
	const manager = new ProjectManager({ getOpenDocuments: () => [main], workspaceFolders: [fixture.root] });
	const snapshot = await manager.analyze(main.uri);
	assert.ok(snapshot);
	assert.deepEqual(snapshot.result.diagnostics.filter(item => item.severity === 'error'), []);
	for (const needle of ['make as', 'Box)', 'x\npub']) {
		const at = main.positionAt(text.indexOf(needle));
		assert.equal(definitionAt(snapshot, main.uri, at)?.targetUri, filePathToUri(entry));
		assert.equal(prepareRenameAt(snapshot, main.uri, at), undefined);
		assert.equal(renameAt(snapshot, main.uri, at, 'changed'), undefined);
	}
	const local = main.positionAt(text.indexOf('build()'));
	assert.ok(prepareRenameAt(snapshot, main.uri, local));
	const edits = renameAt(snapshot, main.uri, local, 'create')?.changes;
	assert.ok(edits);
	assert.deepEqual(Object.keys(edits), [main.uri]);
	assert.equal(TextDocument.applyEdits(main, edits[main.uri] ?? []), text.replaceAll('build', 'create'));
});

test('rename keeps import aliases local and renames canonical declarations across modules', async t => {
	const fixture = await projectFixture(t);
	const aliasOffset = fixture.mainText.lastIndexOf('runHelper');
	const aliasEdit = renameAt(
		fixture.snapshot,
		filePathToUri(fixture.mainPath),
		offsetToPosition(fixture.main.source, aliasOffset),
		'calculate',
	);
	assert.ok(aliasEdit?.changes);
	assert.equal(aliasEdit.changes[filePathToUri(fixture.utilityPath)], undefined);
	assert.equal((aliasEdit.changes[filePathToUri(fixture.mainPath)]?.length ?? 0) >= 2, true);

	const definitionOffset = fixture.utilityText.indexOf('helper');
	const definitionEdit = renameAt(
		fixture.snapshot,
		filePathToUri(fixture.utilityPath),
		offsetToPosition(fixture.utility.source, definitionOffset),
		'increment',
	);
	assert.ok(definitionEdit?.changes);
	assert.equal((definitionEdit.changes[filePathToUri(fixture.utilityPath)]?.length ?? 0) > 0, true);
	assert.equal((definitionEdit.changes[filePathToUri(fixture.mainPath)]?.length ?? 0) > 0, true);
});

test('workspace symbols and CodeLens use the semantic index while auto imports use the export catalog', async t => {
	const fixture = await projectFixture(t);
	const symbols = workspaceSymbols([fixture.snapshot], 'help');
	assert.equal(symbols.some(symbol => symbol.name === 'helper'), true);
	const orphanSymbols = workspaceSymbols([fixture.snapshot], 'orphan');
	assert.equal(orphanSymbols.some(symbol => symbol.name === 'orphanUtility'), true);
	const lenses = codeLenses(fixture.snapshot, fixture.utility, {
		...defaultEditorInformationSettings,
		codeLens: {
			...defaultEditorInformationSettings.codeLens,
			references: true,
			callers: true,
		},
	});
	assert.equal(lenses.some(lens => lens.command?.title.includes('references') === true), true);
	assert.equal(lenses.some(lens => lens.command?.title.includes('callers') === true), true);
	const workspaceExports = collectWorkspaceExports(fixture.snapshot.modulesByPath);
	const completions = completionItems(fixture.consumer, fixture.consumer.source, fixture.consumerText.length - 1, workspaceExports);
	const helper = completions.find(item => item.label === 'helper');
	assert.ok(helper);
	assert.match(helper.detail ?? '', /Auto import/u);
	assert.match(helper.additionalTextEdits?.[0]?.newText ?? '', /import \{ helper \}/u);
});

test('organize imports returns a deterministic source action', async t => {
	const fixture = await projectFixture(t);
	const source = `import { User } from "./utility.virune"
import { helper } from "./utility.virune"

fn value() -> Int => helper(1)
`;
	const path = join(fixture.root, 'src', 'imports.virune');
	await writeFile(path, source);
	const document = TextDocument.create(filePathToUri(path), 'virune', 1, source);
	const manager = new ProjectManager({ getOpenDocuments: () => [document], workspaceFolders: [fixture.root] });
	const snapshot = await manager.analyze(document.uri);
	assert.ok(snapshot);
	const module = snapshot.modulesByPath.get(path);
	assert.ok(module);
	const action = organizeImportsAction(module);
	assert.ok(action);
	assert.equal(action.kind, 'source.organizeImports');
});

test('JavaScript imports navigate to TypeScript declarations', async t => {
	const root = await mkdtemp(join(tmpdir(), 'virune-js-definition-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sourceDirectory = join(root, 'src');
	await mkdir(sourceDirectory);
	await writeFile(join(root, 'virune.json'), JSON.stringify({
		languageVersion: '1.0', platform: 'node', sourceDir: 'src', outDir: 'dist', entry: 'src/main.virune', target: 'es2022', sourceMap: true, sourcesContent: true,
	}));
	const interopPath = join(sourceDirectory, 'math.interop.ts');
	const mainPath = join(sourceDirectory, 'main.virune');
	await writeFile(interopPath, 'export function increment(value: number): number { return value + 1; }\n');
	const text = `import js { increment } from "./math.interop.ts"

fn value() -> Unknown => increment(1)
`;
	await writeFile(mainPath, text);
	const document = TextDocument.create(filePathToUri(mainPath), 'virune', 1, text);
	const manager = new ProjectManager({ getOpenDocuments: () => [document], workspaceFolders: [root] });
	const snapshot = await manager.analyze(document.uri);
	assert.ok(snapshot);
	const module = snapshot.modulesByPath.get(mainPath);
	assert.ok(module);
	const offset = text.lastIndexOf('increment');
	const definition = definitionAt(snapshot, document.uri, offsetToPosition(module.source, offset));
	assert.ok(definition);
	assert.equal(definition.targetUri, filePathToUri(interopPath));
	assert.equal(definition.targetSelectionRange.start.line, 0);
});

test('repeated reference queries retain the first occurrence per file, role and range', () => {
	const item: SymbolOccurrence = {
		symbolKey: 'a', name: 'x', uri: 'file:///a.virune', role: 'declaration',
		range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } },
	};
	const read: SymbolOccurrence = { ...item, role: 'read' };
	const other = { ...read, uri: 'file:///b.virune' };
	const index = new ProjectSemanticIndex(new Map(), [
		item, read, { ...read, shorthand: true }, other, { ...item }, { ...read, symbolKey: 'b' },
	], new Map(), new Map());
	assert.deepEqual(index.references('a', false), [read, other]);
	assert.deepEqual(index.references('a'), [item, read, other]);
	assert.deepEqual(index.references('a', false), [read, other]);
	assert.equal(index.references('b').length, 1);
});
