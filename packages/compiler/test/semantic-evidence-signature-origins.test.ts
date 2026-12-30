import assert from 'node:assert/strict';
import { relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { buildProject, type ProjectBuildResult } from '../src/project/project.js';
import { compareExperimentalSignatureOrigins } from '../src/semantic-evidence/signature-origins.js';

const token = 'pub record Token { value: Int }\n';
const providers = { 'src/a.virune': token, 'src/b.virune': token };
const inspect = 'pub fn inspect(item: Token) -> Token => item\n';

async function check(entry: string, extra: Record<string, string> = {}, directory = 'left'): Promise<ProjectBuildResult> {
	const root = resolve('test-signature-origins', directory);
	const files = new Map(Object.entries({ 'virune.json': '{}', ...providers, 'src/main.virune': entry, ...extra }));
	return buildProject(root, {
		write: false,
		host: {
			async readFile(path) {
				const text = files.get(relative(root, path).split(sep).join('/'));
				if (text === undefined) throw new Error('Unexpected test input');
				return text;
			},
		},
	});
}

function display(project: ProjectBuildResult): string {
	const module = project.modules.find(item => item.source.path === resolve(project.root, 'src/main.virune'));
	const symbol = module?.semantic?.globalScope.lookup('inspect');
	assert(module?.semantic && symbol?.kind === 'function');
	return module.semantic.arena.display(symbol.typeId);
}

test('a public signature can change nominal owners without changing its checked display', async () => {
	const base = await check('import { Token } from "./a.virune"\n' + inspect);
	const head = await check('import { Token } from "./b.virune"\n' + inspect, {}, 'right');
	assert.equal(display(base), display(head));
	const facts = (owner: string) => ({
		bindings: ['signature.parameter[0]', 'signature.return'].map(position => ({
			position, declarationKind: 'record', definitionId: 'project:src/' + owner + '.virune#Token',
		})),
		unknown: [],
	});
	const key = 'src/main.virune#inspect';
	assert.deepEqual(compareExperimentalSignatureOrigins(base, head), [
		{ function: key, status: 'changed', base: facts('a'), head: facts('b') },
	]);
	assert.deepEqual(compareExperimentalSignatureOrigins(head, base), [
		{ function: key, status: 'changed', base: facts('b'), head: facts('a') },
	]);
});

test('local spelling, declaration offsets and record members are separate from nominal origins', async () => {
	const base = await check('import { Token } from "./a.virune"\n' + inspect);
	const head = await check('\nimport { Token as Part } from "./a.virune"\n' + inspect.replaceAll('Token', 'Part'), {
		'src/a.virune': token.replace('Int', 'String'),
	}, 'another-directory');
	assert.notEqual(display(base), display(head));
	const control = compareExperimentalSignatureOrigins(base, base);
	assert.equal(control[0]?.status, 'no-observed-change');
	assert.deepEqual(compareExperimentalSignatureOrigins(base, head), control);
});

test('signature origin evidence rejects failed checks, empty input and incompatible profiles', async () => {
	const valid = await check('pub fn inspect() -> Int => 0\n');
	const invalid = await check('pub fn inspect() -> Int => false\n');
	const other = await check('pub fn inspect() -> Int => 0\n', { 'virune.json': '{"platform":"browser"}' });
	assert.throws(() => compareExperimentalSignatureOrigins(invalid, valid), /successful project check/);
	assert.throws(() => compareExperimentalSignatureOrigins(valid, invalid), /successful project check/);
	assert.throws(() => compareExperimentalSignatureOrigins(valid, { ...valid, modules: [] }), /successful project check/);
	assert.throws(() => compareExperimentalSignatureOrigins(valid, other), /Incompatible project profiles/);
	const otherEntry = { ...valid, config: { ...valid.config, entry: 'src/test.virune' } };
	assert.throws(() => compareExperimentalSignatureOrigins(valid, otherEntry), /Incompatible project profiles/);
	assert.throws(() => compareExperimentalSignatureOrigins(valid, { ...valid, root: resolve(valid.root, 'sub') }), /project-relative/);
	assert.throws(() => compareExperimentalSignatureOrigins(valid, { ...valid, modules: [...valid.modules, ...valid.modules] }), /Duplicate/);
});

test('only public source functions participate, in stable order with missing sides explicit', async () => {
	const base = await check('pub fn zebra() -> Int => 1\nfn helper() -> Int => 2\n');
	const head = await check('fn zebra() -> Int => 1\npub fn apple() -> Int => 2\n');
	const empty = { bindings: [], unknown: [] };
	assert.deepEqual(compareExperimentalSignatureOrigins(base, head), [
		{ function: 'src/main.virune#apple', status: 'unpaired', base: null, head: empty },
		{ function: 'src/main.virune#zebra', status: 'unpaired', base: empty, head: null },
	]);
});

test('re-exports, transparent aliases and repeated bindings follow their checked nested positions', async () => {
	const load = (owner: string) => check([
		'import { Alias } from "./bridge.virune"',
		'pub record Box<T> { value: T }',
		'pub fn inspect(f: fn(List<Alias>) -> Int, x: (Alias, Box<Alias>)) -> Int => 0',
	].join('\n'), {
		'src/bridge.virune': 'pub import { Alias } from "./' + owner + '.virune"\n',
		['src/' + owner + '.virune']: token + 'pub type Alias = Token\n',
	});
	const base = await load('a');
	const head = await load('b');
	const result = compareExperimentalSignatureOrigins(base, head);
	assert.deepEqual(result, compareExperimentalSignatureOrigins({ ...base, modules: [...base.modules].reverse() }, head));
	assert.equal(result[0]?.status, 'changed');
	const paths = [
		'signature.parameter[0].parameter[0].list.element',
		'signature.parameter[1].item[0]',
		'signature.parameter[1].item[1]',
		'signature.parameter[1].item[1].argument[0]',
	];
	for (const [facts, owner] of [[result[0]?.base, 'a'], [result[0]?.head, 'b']] as const) {
		assert.deepEqual(facts?.bindings.map(b => b.position), paths);
		const id = 'project:src/' + owner + '.virune#Token';
		assert.deepEqual(facts?.bindings.map(b => b.definitionId), [id, id, 'project:src/main.virune#Box', id]);
	}
});

test('a generic binder is distinct from a same-spelled import, and kind is part of a nominal fact', async () => {
	const generic = (owner: string) => check('import { Token } from "./' + owner + '.virune"\n'
		+ 'pub fn inspect<Token>(value: Token) -> Token => value\n');
	const [shadow] = compareExperimentalSignatureOrigins(await generic('a'), await generic('b'));
	assert.equal(shadow?.status, 'no-observed-change');
	assert.deepEqual(shadow?.base?.bindings, []);
	const [change] = compareExperimentalSignatureOrigins(
		await check('pub enum Token { Blue }\n' + inspect),
		await check('pub newtype Token = Int\n' + inspect),
	);
	assert.equal(change?.status, 'changed');
	assert.equal(change?.base?.bindings[0]?.declarationKind, 'enum');
	assert.equal(change?.head?.bindings[0]?.declarationKind, 'newtype');
});

test('recursive aliases preserve known siblings and mark the recursive position unknown', async () => {
	const project = await check(token + 'pub type Tree = List<Tree>\npub fn inspect(t: Tree, item: Token) -> Int => 0\n');
	const [row] = compareExperimentalSignatureOrigins(project, project);
	assert.equal(row?.status, 'unknown');
	assert.deepEqual(row?.base?.unknown, [{ position: 'signature.parameter[0].list.element', reason: 'recursive-type' }]);
	assert.equal(row?.base?.bindings[0]?.definitionId, 'project:src/main.virune#Token');
});

test('reject exponential alias expansion without emitting a partial table', async () => {
	const aliases = Array.from({ length: 14 }, (_, i) => 'pub type T' + (i + 1) + ' = (T' + i + ', T' + i + ')\n');
	const project = await check('pub type T0 = Int\n' + aliases.join('') + 'pub fn inspect(t: T14) -> Int => 0\n');
	assert.throws(() => compareExperimentalSignatureOrigins(project, project), /traversal budget exceeded/);
});

// Source-derived answers, fixed before the first comparison. The question
// concerns nominal slots only. The display is a deliberately lossy proxy.
type Fixture = readonly [string, Record<string, string>?];
const from = (owner: string, name = 'Token') => 'import { ' + name + ' } from "./' + owner + '.virune"\n';
const read = (type: string) => 'pub fn inspect(value: ' + type + ') -> Int => 0\n';
const direct = (owner: string, declaration = token): Fixture => [
	from(owner) + read('Token'), { 'src/a.virune': declaration, 'src/b.virune': declaration },
];
const barrel = (owner: string, type = 'Token'): Fixture => [
	from('barrel') + read(type), { 'src/barrel.virune': 'pub ' + from(owner) },
];
const pair = (left: string, right: string): Fixture => [
	from(left, 'Token as Left') + from(right, 'Token as Right') + read('(Left, Right)'),
];
const pack = (owner: string): Fixture => [
	'import { Token } from "parts"\n' + read('Token'), {
		'node_modules/parts/package.json': JSON.stringify({ exports: { '.': { virune: './' + owner + '.virune' } } }) + '\n',
		'node_modules/parts/a.virune': token, 'node_modules/parts/b.virune': token,
	},
];
const shadow = (owner: string): Fixture => [from(owner) + 'pub fn inspect<Token>(value: Token) -> Token => value\n'];
const box = (owner: string): Fixture => [from(owner) + 'pub record Box<T> { item: T }\n' + read('Box<Token>')];
const tree: Fixture = ['pub type Tree = List<Tree>\n' + read('Tree')];
const unit = 'pub newtype Token = Int\n';
const colors = 'pub enum Token { Red, Blue }\n';
const callback = 'fn(List<Token>) -> Int';

const cases: [string, Fixture, Fixture, 'changed' | 'no-observed-change' | 'unknown', boolean][] = [
	['re-export provider', barrel('a'), barrel('b'), 'changed', false],
	['re-export same', direct('a'), barrel('a'), 'no-observed-change', false],
	['transparent alias', direct('a'), [from('a', 'Part') + read('Part'), {
		'src/a.virune': token + 'pub type Part = Token\n',
	}], 'no-observed-change', true],
	['nested callback', barrel('a', callback), barrel('b', callback), 'changed', false],
	['tuple swap', pair('a', 'b'), pair('b', 'a'), 'changed', false],
	['enum provider', direct('a', colors), direct('b', colors), 'changed', false],
	['newtype provider', direct('a', unit), direct('b', unit), 'changed', false],
	['generic shadow', shadow('a'), shadow('b'), 'no-observed-change', false],
	['package metadata', pack('a'), pack('b'), 'changed', false],
	['body regression', direct('a'), [from('a') + read('Token').replace('=> 0', '=> 1')], 'no-observed-change', false],
	['enum member', direct('a', colors), direct('a', colors.replace('Blue', 'Blue, Green')), 'no-observed-change', false],
	['generic argument', box('a'), box('b'), 'changed', false],
	['parameter position', [from('a') + 'pub fn inspect(t: Token, n: Int) -> Int => n\n'],
		[from('a') + 'pub fn inspect(n: Int, t: Token) -> Int => n\n'], 'changed', true],
	['primitive', [read('Int')], [read('String')], 'no-observed-change', true],
	['declaration kind', direct('a'), direct('a', unit), 'changed', false],
	['recursive alias', tree, tree, 'unknown', false],
];
for (const [id, left, right, expected, displayChanged] of cases) {
	test('nominal positions / ' + id, async () => {
		const base = await check(...left);
		const head = await check(...right);
		const row = compareExperimentalSignatureOrigins(base, head).find(item => item.function === 'src/main.virune#inspect');
		assert.equal(row?.status, expected);
		assert.equal(display(base) !== display(head), displayChanged);
	});
}
