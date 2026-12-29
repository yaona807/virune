import assert from 'node:assert/strict';
import test from 'node:test';
import { fieldFixture, fixtureRoles } from './field-cases.mjs';
import { indexFieldUses, queryFieldUses } from './field-uses.mjs';
import { checkFixture } from './measure-calls.mjs';
import { measureFields } from './measure-fields.mjs';

const file = 'main.virune';
const left = 'left.virune#Bill.';
const index = async text => indexFieldUses(await checkFixture(text ? { [file]: text } : fieldFixture));
const callers = (i, field, operation) => queryFieldUses(i, field, operation).matches.map(s => s.caller);
const snippets = (text, sites) => sites.map(s => text.slice(s.start, s.end));

test('all predeclared pairs, including a missed projection in an interpolated string', async () => {
	const result = await measureFields(await checkFixture(fieldFixture), fixtureRoles);
	const { select, init, carry, override, pattern } = result.roles;
	assert.deepEqual(select.checked.missed, ['main.virune#text -> right.virune#Bill.value']);
	assert.equal(select.checked.tp, 8);
	for (const row of [init, carry, override, pattern, select.checked]) assert.equal(row.fp, 0);
	for (const row of [init, carry, override, pattern]) assert.equal(row.fn, 0);
	assert.deepEqual(result.gaps.map(g => g.reason), ['possible-interpolation']);
});

test('both names and fields coincide across modules, including chained receivers and repeated reads', async () => {
	const project = await checkFixture(fieldFixture);
	const i = indexFieldUses(project);
	const swapped = indexFieldUses({ ...project, modules: [...project.modules].reverse() });
	const query = queryFieldUses(i, left + 'value', 'select');
	assert.deepEqual(query, queryFieldUses(swapped, left + 'value', 'select'));
	assert.deepEqual(snippets(fieldFixture[file], query.matches), Array(4).fill('value'));
	assert.equal(query.matches.find(m => m.caller.endsWith('#chain')).start, fieldFixture[file].indexOf('value.value.value') + 'value.value.'.length);
	assert.deepEqual(callers(i, 'right.virune#Bill.value', 'select'), ['right.virune#label']);
	assert.deepEqual(callers(i, left + 'extra', 'select'), ['main.virune#chain', 'main.virune#replace', 'main.virune#replace']);
	assert.deepEqual(callers(i, 'main.virune#Callback.run', 'select'), ['main.virune#invoke']);
	assert.deepEqual(callers(i, left + 'extra', 'pattern'), ['main.virune#nested']);
});

test('entry anchors point at values, carry at the base. Neither is a field-name edit', async () => {
	const text = `record Config { size: Int, unit: String }
fn build(size: Int) -> Config => Config { size, unit: "😀" }
fn grow(c: Config) -> Config => c with { size: c.size + 1 }
fn keep(c: Config) -> Config => c with {}
`.replaceAll('\n', '\r\n');
	const i = await index(text);
	const uses = (field, op) => snippets(text, queryFieldUses(i, 'main.virune#Config.' + field, op).matches);
	assert.deepEqual(uses('size', 'init'), ['size']);
	assert.deepEqual(uses('unit', 'init'), ['"😀"']);
	assert.deepEqual(uses('size', 'select'), ['size']);
	assert.deepEqual(uses('size', 'override'), ['c.size + 1']);
	assert.deepEqual(uses('size', 'carry'), ['c']);
	assert.deepEqual(uses('unit', 'carry'), ['c', 'c']);
	assert.deepEqual(uses('unit', 'override'), []);
	assert.deepEqual(i.unknown, []);
});

test('a containing tuple does not supply a checked record directly to its nested pattern', async () => {
	const i = await index(`record Token { id: Int }
fn unpack(pair: (Token, Int)) -> Int => match pair { (Token { id }, n) => id + n }
`);
	assert.deepEqual(callers(i, 'main.virune#Token.id', 'pattern'), []);
	assert.deepEqual(i.unknown.map(g => g.reason), ['unknown-pattern']);
});

test('each subset of a six-field update partitions slots, including no changes and complete replacement', async () => {
	const names = ['a', 'b', 'c', 'd', 'e', 'f'];
	const masks = Array.from({ length: 64 }, (_, n) => n);
	const fields = names.map(name => name + ': Int');
	const functions = masks.map(n => {
		const entries = names.flatMap((name, i) => n & (1 << i) ? [name + ': ' + i] : []);
		return 'fn u' + n + '(x: Row) -> Row => x with { ' + entries.join(', ') + ' }';
	});
	const i = await index('record Row { ' + fields.join(', ') + ' }\n' + functions.join('\n') + '\n');
	assert.deepEqual(i.unknown, []);
	for (const [j, name] of names.entries()) {
		const field = file + '#Row.' + name;
		const overrides = callers(i, field, 'override');
		const copies = callers(i, field, 'carry');
		assert.equal(overrides.length + copies.length, 64);
		assert.deepEqual(callers(i, field, 'select'), []);
		for (const n of masks) {
			const set = Math.floor(n / 2 ** j) % 2 === 1;
			assert.equal(overrides.includes(file + '#u' + n), set);
			assert.equal(copies.includes(file + '#u' + n), !set);
		}
	}
});

test('an interpolation candidate stays unknown even in escaped text. No implicit lambda attribution', async () => {
	const i = await index(`record Point { x: Int }
fn describe(p: Point) -> String => "{{p.x}}"
fn deferRead(p: Point) -> fn (Int) -> Int => fn (n: Int) => p.x + n
fn builtin(xs: List<Int>) -> Int => xs.length + List.length(xs)
`);
	assert.deepEqual(callers(i, 'main.virune#Point.x', 'select'), []);
	assert.deepEqual(i.unknown.map(g => [g.caller, g.reason]), [['main.virune#describe', 'possible-interpolation']]);
});

test('no fallback on names for missing facts, bad input or out-of-scope queries', async () => {
	const bad = await checkFixture({ [file]: 'fn invalid(x: Int) -> Int => x.value\n' });
	assert.throws(() => indexFieldUses(bad), /invalid project/);
	const p = await checkFixture(fieldFixture);
	assert.throws(() => indexFieldUses({ ...p, modules: [] }), /No checked/);
	assert.throws(() => indexFieldUses({ ...p, modules: [p.modules[0], ...p.modules] }), /Duplicate/);
	const missing = indexFieldUses({ ...p, modules: p.modules.filter(m => !m.source.path.endsWith('left.virune')) });
	assert.ok(missing.unknown.some(g => g.reason === 'missing-field-identity'));
	assert.ok(missing.unknown.some(g => g.reason === 'unknown-update'));
	assert.throws(() => queryFieldUses(missing, left + 'value', 'select'), /outside/);
	assert.throws(() => queryFieldUses(missing, 'main.virune#Box.value', 'write'), /Unknown/);
});
