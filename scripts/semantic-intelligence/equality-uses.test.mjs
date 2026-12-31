import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { example, exampleUses, frontendUses, kernelUses } from './equality-cases.mjs';
import { checkLoss, equalityInput, local } from './equality-checks.mjs';
import { equalityUses } from './equality-uses.mjs';
import { checkFixture } from './measure-calls.mjs';
import { predict, score } from './measure-equality.mjs';

const owners = uses => [...new Set(uses.filter(u => !u.operator).map(u => u.name))].sort();
const lines = uses => uses.filter(u => u.operator).map(u => u.line).sort((a, b) => a - b);

test('Eq identity across aliases, re-exports, same names and nested types', async () => {
	const project = await checkFixture(example);
	const result = equalityUses(project);
	assert.deepEqual(result.unknown, []);
	const rows = {};
	for (const p of result.providers.values()) rows[p.path + '#' + p.name] = [owners(p.uses), lines(p.uses)];
	assert.deepEqual(rows, exampleUses);

	const [left, right] = ['a', 'b'].map(f => [...result.providers.values()].find(p => p.path === f + '.virune'));
	assert.deepEqual(left.uses.filter(u => u.name === 'Pair').map(u => [u.field, u.outer]), [
		['first', true], ['next', false],
	]);
	const failed = right.uses.find(u => u.variant === 'Failed');
	assert.equal(failed.slot, 0);
	for (const [p, expected] of [[left, 'x == x'], [right, 'y != y']]) {
		const { path, start, end } = p.uses.find(u => u.line === 33);
		assert.equal(example[path].slice(start, end), expected);
	}
	assert.deepEqual(equalityUses({ ...project, modules: project.modules.toReversed() }), result);
	assert.deepEqual(equalityUses(project), result);
});

test('kernel and frontend source labels, including implicit operands in a test', async () => {
	const kernel = equalityUses((await equalityInput('kernel')).project);
	assert.deepEqual(kernel.unknown, []);
	assert.deepEqual(Object.fromEntries([...kernel.providers.values()].map(p => [p.name, owners(p.uses)])), kernelUses);
	for (const p of kernel.providers.values()) assert.deepEqual(lines(p.uses), []);

	const { project } = await equalityInput('mvp');
	const mvp = equalityUses(project);
	const sources = new Map(project.modules.map(m => [local(project, m.source), m.source.text]));
	const expressions = (p, path) => p.uses.filter(u => u.operator && u.path === path)
		.map(u => sources.get(path).slice(u.start, u.end));
	const path = 'src/frontend-model.virune';
	const rows = {};
	for (const p of mvp.providers.values()) {
		if (p.path !== path || !Object.hasOwn(frontendUses, p.name)) continue;
		const uses = p.uses.filter(u => u.path === path);
		rows[p.name] = [
			owners(uses).filter(name => Object.hasOwn(frontendUses, name)),
			expressions(p, path), expressions(p, 'src/frontend-lexer.spec.virune'),
		];
	}
	assert.deepEqual(rows, frontendUses);
	const reversed = equalityUses({ ...project, modules: project.modules.toReversed() });
	assert.deepEqual([...reversed.providers], [...mvp.providers]);
	assert.deepEqual(reversed.unknown, mvp.unknown);
});

test('each nested comparison needs Item once, including repeated components', async () => {
	const wrap = [
		t => 'Option<' + t + '>', t => 'List<' + t + '>', t => 'Set<' + t + '>',
		t => 'Result<' + t + ', ' + t + '>', t => 'Map<' + t + ', ' + t + '>', t => '(' + t + ', ' + t + ')',
	];
	const types = wrap.flatMap(f => wrap.map(g => g(f('Item'))));
	const source = ['record Item derives Eq, Hash {\n n: Int\n}',
		...types.map((t, i) => 'fn same' + i + '(x: ' + t + ') -> Bool => x == x'),
	].join('\n') + '\n';
	const { providers, unknown } = equalityUses(await checkFixture({ 'main.virune': source }));
	assert.deepEqual(unknown, []);
	const [item] = providers.values();
	assert.deepEqual(lines(item.uses), types.map((_, i) => i + 4));
	assert.ok(item.uses.every(u => !u.outer));
});

test('separate fresh builds check one removal at a time', async () => {
	const inputs = await equalityInput('example');
	const predictions = await predict(inputs.project);
	const report = await score(predictions, checkLoss(inputs));
	assert.equal(report.changes, 6);
	assert.deepEqual(report.partial, []);
	assert.deepEqual(report.results.visited, {
		L2049: { tp: 12, fp: 0, fn: 0 },
		L2061: { tp: 7, fp: 0, fn: 0 },
	});
	await assert.rejects(score(predictions, []));
});

test('a full diagnostic buffer leaves unmatched predictions unverified', async () => {
	const count = 127;
	const source = 'record Item derives Eq {\n n: Int\n}\n' + Array.from({ length: count }, (_, i) =>
		'fn same' + i + '(x: Item) -> Bool => x == x\n').join('');
	const build = (_, text = source) => checkFixture({ 'main.virune': text });
	const project = await build();
	const [item] = equalityUses(project).providers.values();
	assert.equal(item.uses.length, count);
	const report = await score(await predict(project), checkLoss({ project, build }));
	assert.deepEqual(report.partial[0].limited, ['main.virune']);
	assert.deepEqual(report.results.visited.L2049, { tp: 100, fp: 0, fn: 0, unverified: 27 });
});

test('published conformance examples distinguish primitives, explicit Eq and invalid inputs', async () => {
	for (const name of ['float-direct-ok', 'record-eq-ok', 'record-without-eq-error', 'float-field-derive-error']) {
		const text = await readFile('conformance/equality/' + name + '.virune', 'utf8');
		const project = await checkFixture({ 'main.virune': text });
		if (name.endsWith('-error')) {
			assert.throws(() => equalityUses(project), /valid checked project/);
		} else {
			const { providers, unknown } = equalityUses(project);
			assert.deepEqual(unknown, []);
			assert.deepEqual([...providers.values()].flatMap(p => lines(p.uses)), name === 'record-eq-ok' ? [6] : []);
		}
	}
});

test('never repair missing origins or operand types from a coincident spelling', async () => {
	const project = await checkFixture(example);
	const missing = project.modules.find(m => m.source.path.endsWith('a.virune'));
	const main = project.modules.find(m => m.source.path.endsWith('main.virune'));
	const fn = main.ast.declarations.find(d => d.name === 'hidden');
	delete fn.body.left.inferredTypeId;
	const partial = equalityUses({ ...project, modules: project.modules.filter(m => m !== missing) });
	assert.ok(partial.unknown.some(u => u.reason === 'missing-provider'));
	assert.ok(partial.unknown.some(u => u.line === 35 && u.reason === 'missing-type'));
	const ticket = [...partial.providers.values()].find(p => p.name === 'Ticket');
	assert.equal(ticket.path, 'b.virune');
	assert.deepEqual(lines(ticket.uses), [33, 38, 42]);
	assert.throws(() => equalityUses({ ...project, modules: [...project.modules, main] }), /ambiguous/);
	assert.throws(() => equalityUses({ ...project, modules: [] }), /valid checked project/);
});
