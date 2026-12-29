import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { buildProject } from '@virune/compiler/experimental';
import { compareExperimentalDiscardCounts as compare } from './semantic-discard-evidence.mjs';

const entry = 'src/main.virune';
const key = entry + '#probe';
const ordinary = 'fn next() -> Int => 1\n';
const required = 'fn next() -> Result<Int, String> => Ok(1)\n';
const source = (decl, stmt = 'discard next()') =>
	decl + 'pub fn probe() -> Int {\n\t' + stmt + '\n\treturn 1\n}\n';

async function check(text, rootName = 'discard-test', extra = {}) {
	const root = resolve(sep, rootName);
	const files = { 'virune.json': '{}', [entry]: text, ...extra };
	const project = await buildProject(root, { write: false, host: { async readFile(path) {
		const name = relative(root, path).split(sep).join('/');
		assert.ok(Object.hasOwn(files, name));
		return files[name];
	} } });
	return project;
}

function pair(a, b) {
	const report = compare(a, b);
	assert.equal(report.experimental, true);
	return report.rows.find(row => row.key === key);
}

test('the same discard changes obligation when its producer changes, without relying on the displayed type', async () => {
	const a = await check(source(ordinary));
	const b = await check(source(required));
	const { before, after, change } = pair(a, b);
	assert.equal(change, 'increase');
	assert.equal(before.required, 0);
	assert.equal(after.required, 1);
	assert.equal(before.sites[0].typeKind, 'primitive');
	assert.equal(after.sites[0].typeKind, 'result');
	assert.equal(pair(b, a).change, 'decrease');
	assert.deepEqual((await check(source(ordinary, 'next()'))).diagnostics, []);
	assert.deepEqual((await check(source(required, 'next()'))).diagnostics.map(d => d.code), ['L2097']);
});

test('source ranges point to the keyword in UTF-16, with exact source identities', async () => {
	const text = source('// 🌿 discard\n' + required, 'discard (next()) // discard').replaceAll('\n', '\r\n');
	const a = await check(text);
	const b = await check(text, 'different');
	const report = compare(a, b);
	assert.deepEqual(report, compare(b, a));
	assert.deepEqual(report.baseSources, [{ path: entry, sha256: createHash('sha256').update(text).digest('hex') }]);
	const startOffset = text.indexOf('discard (');
	assert.deepEqual(pair(a, b).after.sites, [{
		startOffset, endOffset: startOffset + 7, nestedInLambda: false, typeKind: 'result', checkedMustUse: 'yes',
	}]);
});

test('keep nested lambda sites identifiable even though they may never run', async () => {
	const text = source(required, 'let op = fn() -> Int {\n\t\tdiscard next()\n\t\treturn 1\n\t}\n\tdiscard 0');
	const a = await check(source(required));
	const b = await check(text);
	const { after, change } = pair(a, b);
	assert.equal(change, 'same-count');
	assert.deepEqual(after.sites.map(x => [x.checkedMustUse, x.nestedInLambda]), [['yes', true], ['no', false]]);
});

test('do not infer handling, tracking a value past a binding, or a match by source position', async () => {
	const a = await check(source(required));
	const b = await check(source(required, 'let unused = next()'));
	assert.equal(pair(a, b).change, 'decrease');
	assert.deepEqual(pair(a, b).after.sites, []);
	const c = await check(source(required).replace('probe', 'renamed'));
	assert.equal(pair(a, c).change, 'unpaired');
	assert.equal(pair(a, c).after, null);
	assert.equal(compare(a, c).rows.find(row => row.key.endsWith('#renamed')).before, null);
});

test('limit comparisons by the number of unclassified sites on each side', async () => {
	const a = await check(source(required));
	const b = await check(source(required, 'discard next()\n\tdiscard next()'));
	const empty = await check(source(ordinary));
	const statement = a.modules[0].ast.declarations[1].body.statements[0];
	delete statement.expression.inferredTypeId;
	const { before, change } = pair(a, empty);
	assert.equal(before.required, 0);
	assert.equal(before.unknown, 1);
	assert.equal(before.sites[0].reason, 'missing-checked-operand');
	assert.equal(change, 'unknown');
	assert.equal(pair(empty, a).change, 'unknown');
	assert.equal(pair(a, b).change, 'increase');
	assert.equal(pair(b, a).change, 'decrease');
});

test('refuse invalid, reused, incompatible or unanchored observations', async () => {
	const a = await check(source(required));
	assert.throws(() => compare(a, { ...a, stats: { ...a.stats, reusedParsedModules: 1 } }), /fresh/u);
	assert.throws(() => compare(a, { ...a, stats: { ...a.stats, reusedCheckedModules: 1 } }), /fresh/u);
	assert.throws(() => compare(a, { ...a, config: { ...a.config, platform: 'browser' } }), /Incompatible/u);
	const bad = await check(source(ordinary, 'discard missing()'));
	assert.throws(() => compare(bad, a), /successful/u);
	const b = await check(source(required));
	b.modules[0].source.text = b.modules[0].source.text.replace('discard', '       ');
	assert.throws(() => compare(a, b), /keyword anchor/u);
});
