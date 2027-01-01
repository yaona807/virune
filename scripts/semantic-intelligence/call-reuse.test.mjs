import assert from 'node:assert/strict';
import { relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { buildProject, IncrementalProjectBuilder } from '@virune/compiler/experimental';
import { synthetic } from './call-cases.mjs';
import { createCallIndexer, indexCalls, queryCalls } from './call-query.mjs';

function session(files) {
	const root = resolve('call-reuse');
	const options = { write: false, host: { readFile: async path => {
		const key = relative(root, path).split(sep).join('/');
		if (key === 'virune.json') return '{"sourceDir":".","entry":"main.virune"}';
		if (!Object.hasOwn(files, key)) throw new Error('Missing test file');
		return files[key];
	} } };
	const builder = new IncrementalProjectBuilder();
	const index = createCallIndexer();
	const build = () => builder.build(root, options);
	async function update() {
		const warm = await build();
		const actual = index(warm);
		const fresh = indexCalls(await buildProject(root, options));
		assert.deepEqual(actual, fresh);
		return { warm, actual };
	}
	return { build, index, update };
}

const direct = (graph, name) => queryCalls(graph, 'main.virune#' + name, 'outgoing', 'direct').matches.map(m => m.id);

test('provider edits, moved declarations, caller edits and reversions agree with fresh checks', async () => {
	const files = { ...synthetic };
	const { update } = session(files);
	for (const text of [files['leaf.virune'], 'pub fn leaf(x: Int) -> Int => x + 2\n',
		'fn extra() -> Int => 0\n\n' + files['leaf.virune'], files['leaf.virune']]) {
		files['leaf.virune'] = text;
		const { actual } = await update();
		assert.deepEqual(direct(actual, 'left'), ['leaf.virune#leaf']);
		assert.equal(actual.get('leaf.virune#leaf').incoming.get('main.virune#left').length, 2);
	}
	files['main.virune'] = files['main.virune'].replace('applyOne(x) + applyOne(x)', 'x');
	const { actual } = await update();
	assert.ok(!actual.get('leaf.virune#leaf').incoming.has('main.virune#left'));
});

test('a facade can redirect an unchanged caller to a different live definition', async () => {
	const files = {
		'main.virune': 'import { run } from "./facade.virune"\nfn client() -> Int => run()\n',
		'provider.virune': 'pub fn a() -> Int => 1\npub fn b() -> Int => 2\n',
	};
	const { update } = session(files);
	for (const name of ['a', 'b', 'a']) {
		files['facade.virune'] = 'pub import { ' + name + ' as run } from "./provider.virune"\n';
		const { actual } = await update();
		assert.deepEqual(direct(actual, 'client'), ['provider.virune#' + name]);
	}
});

test('equal source in a different module is a different target', async () => {
	const files = { ...synthetic, 'other.virune': synthetic['leaf.virune'] };
	const { update } = session(files);
	await update();
	files['bridge.virune'] = files['bridge.virune'].replace('./leaf', './other');
	const { actual } = await update();
	assert.deepEqual(direct(actual, 'right'), ['other.virune#leaf']);
	assert.ok(!actual.has('leaf.virune#leaf'));
});

test('a failed edit cannot yield an old answer and a repair can be indexed', async () => {
	const files = { ...synthetic };
	const { update, build, index } = session(files);
	await update();
	files['leaf.virune'] = 'pub fn leaf(x: Int) -> String => "bad"\n';
	const invalid = await build();
	assert.throws(() => index(invalid), /invalid project/);
	files['leaf.virune'] = synthetic['leaf.virune'];
	await update();
});

test('a consumer cannot mutate future answers by writing to a prior result', async () => {
	const { update } = session(synthetic);
	const { actual } = await update();
	actual.get('main.virune#left').outgoing.get('leaf.virune#leaf')[0].start = -1;
	actual.get('main.virune#invoke').unknown[0].reason = 'corrupt';
	actual.clear();
	await update();
});

test('a late joiner must not guess a binding when the original span has gone', async () => {
	const files = { ...synthetic };
	const { build } = session(files);
	await build();
	files['leaf.virune'] = '\n' + files['leaf.virune'];
	const changed = await build();
	// If the compiler eventually supplies fresh origins, joining is safe.
	const graph = indexCalls(changed);
	if (graph.get('main.virune#left').unknown.some(g => g.reason === 'missing-origin')) {
		assert.throws(() => createCallIndexer()(changed), /fresh project build/);
	} else {
		assert.deepEqual(direct(createCallIndexer()(changed), 'left'), ['leaf.virune#leaf']);
	}
});
