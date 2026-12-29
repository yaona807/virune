import assert from 'node:assert/strict';
import { test } from 'node:test';
import capture from './capture.json' with { type: 'json' };
import { comparisonPlan, reproducePlan } from './pair.mjs';
import { changes, sourceInventory } from './inventory.mjs';

const id = c => c.repeat(40);
const base = id('a'), head = id('b'), common = id('c'), candidate = id('d');
const subject = { base, repositoryId: 1, baseRef: 'refs/heads/main' };
const review = { ...subject, role: 'review', pullRequest: 4, head };
const integration = { ...review, role: 'test-merge', candidate };
const group = { ...subject, role: 'merge-group', candidate };
const graph = { commonBases: () => [common], parents: () => [base, head] };
const bytes = x => Buffer.from(JSON.stringify(x));
const refused = /inconsistent experimental comparison/;

test('review compares the unique common ancestor and head, while retaining the current target', () => {
	const plan = comparisonPlan(review, graph);
	assert.equal(plan.subject.base, base);
	assert.deepEqual([plan.before, plan.after], [common, head]);
	for (const bases of [[], [base, common], ['main']]) {
		assert.throws(() => comparisonPlan(review, { commonBases: () => bases }), refused);
	}
	for (const change of [{ repositoryId: 2 }, { baseRef: 'refs/heads/topic' }, { pullRequest: 3 }, { head: common }]) {
		assert.throws(() => reproducePlan({ ...review, ...change }, graph, bytes(plan)), refused);
	}
});

test('fresh target must match even with the same ordinary three-dot comparison', () => {
	for (const row of capture.requests) {
		const current = { ...review, pullRequest: row.number, base: capture.base, head: row.head, repositoryId: capture.repositoryId };
		const graph = { commonBases: () => [row.common] };
		const plan = comparisonPlan(current, graph);
		const reordered = Object.fromEntries(Object.entries(current).reverse());
		assert.deepEqual(reproducePlan(reordered, graph, bytes(plan)), plan);
		const moved = { ...current, base };
		assert.equal(comparisonPlan(moved, graph).before, plan.before);
		assert.throws(() => reproducePlan(moved, graph, bytes(plan)), refused);
	}
});

test('a provider test commit has to match both current parents in order', () => {
	const plan = comparisonPlan(integration, graph);
	assert.deepEqual([plan.before, plan.after], [base, candidate]);
	for (const parents of [[], [base], [head, base], [common, head], [base, common], [base, head, common]]) {
		assert.throws(() => comparisonPlan(integration, { parents: () => parents }), refused);
	}
	assert.throws(() => reproducePlan({ ...integration, candidate: head }, graph, bytes(plan)), refused);
});

test('identical endpoints cannot turn a group into a single-PR observation or a review into a test', () => {
	const all = comparisonPlan(group, {});
	assert.deepEqual([all.before, all.after], [base, candidate]);
	assert(!('pullRequest' in all.subject) && !('head' in all.subject));
	const same = { ...graph, commonBases: () => [base] };
	const subjects = [group, integration, { ...review, head: candidate }];
	for (const from of subjects) {
		const plan = comparisonPlan(from, same);
		assert.deepEqual([plan.before, plan.after], [base, candidate]);
		for (const to of subjects) if (to !== from) {
			assert.throws(() => reproducePlan(to, same, bytes(plan)), refused);
		}
	}
	for (const extra of [{ pullRequest: 4 }, { head }, { last: 4 }]) {
		assert.throws(() => comparisonPlan({ ...group, ...extra }, graph), refused);
	}
});

test('only the bounded normalized subject form is accepted', () => {
	for (const bad of [{ role: 'head' }, { base: 'main' }, { head: id('0') }, { head: id('f') + '\n' },
		{ baseRef: 'refs/pull/1/merge' }, { baseRef: 'refs/heads/../test' }, { baseRef: 'refs/heads/x.lock' },
		{ repositoryId: 0 }, { pullRequest: 0.1 }, { candidate }]) {
		assert.throws(() => comparisonPlan({ ...review, ...bad }, graph), refused);
	}
});

const row = (path, mode = '100644', hash = base) => mode + ' blob ' + hash + '\t' + path + '\0';
const tree = text => sourceInventory(Buffer.from(text));

test('new paths, manifests, drops and mode-only changes survive inventory ordering', () => {
	const a = [row('old.virune'), row('project/virune.json'), row('src/a.virune'), row('README.md')];
	const b = [row('src/a.virune', '100755'), row('src/spec.virune'), row('project/virune.json', '100644', head)];
	const delta = () => changes(tree(a.join('')), tree(b.join('')));
	const expected = [
		['old.virune', ['100644', base], null],
		['project/virune.json', ['100644', base], ['100644', head]],
		['src/a.virune', ['100644', base], ['100755', base]],
		['src/spec.virune', null, ['100644', base]],
	];
	assert.deepEqual(delta(), expected);
	const listing = [...tree(a.join(''))];
	a.reverse();
	b.reverse();
	assert.deepEqual([...tree(a.join(''))], listing);
	assert.deepEqual(delta(), expected);
});

test('malformed, ambiguous, linked and excessive inventory does not become an empty comparison', () => {
	assert.equal(tree('').size, 0);
	const invalid = /Unsupported experimental source inventory/;
	for (const bad of ['a/../b', 'a/.git/b', 'a//b', '/a', 'a.', 'Nul.virune', 'a\\b', '::warning::', 'a\nb',
		'日本.virune', '.git/config', 'x'.repeat(257), 'a/'.repeat(24) + 'b']) {
		assert.throws(() => tree(row(bad)), invalid);
	}
	for (const bad of [row('x', '120000'), row('x', '160000'), row('a') + row('A'), row('a') + row('a'),
		row('src/a') + row('Src/b'), row('A') + row('a/b'), row('a/b') + row('a'), row('x').slice(0, -1),
		row('x').repeat(4097), ' '.repeat(2 ** 20 + 1)]) assert.throws(() => tree(bad), invalid);
	const highByte = Buffer.from(row('x'));
	highByte[highByte.length - 2] = 0xff;
	assert.throws(() => sourceInventory(highByte), invalid);
});
