import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { buildProject } from '@virune/compiler/experimental';
import { measureDiscardCorpus, scoreDiscardCounts } from './measure-semantic-discards.mjs';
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

test('a change in an imported annotation can affect byte-identical caller sites', async () => {
	const caller = source('import { Job as Work, make } from "./helper.virune"\n', 'discard make()');
	const provider = 'pub record Job { n: Int }\npub fn make() -> Job => Job { n: 1 }\n';
	const a = await check(caller, 'plain', { 'src/helper.virune': provider });
	const b = await check(caller, 'marked', { 'src/helper.virune': '@mustUse\n' + provider });
	assert.equal(pair(a, b).change, 'increase');
	assert.equal(pair(a, b).before.sites[0].typeKind, 'named');
	assert.equal(pair(a, b).after.sites[0].typeKind, 'named');
	assert.deepEqual(compare(a, b).baseSources[1], compare(a, b).headSources[1]);
});

test('a newtype constructor uses the declaring module’s create member', async () => {
	const value = 'newtype Ticket = Int\nfn next() -> Ticket => Ticket.create(1)\n';
	assert.equal(pair(await check(source(value)), await check(source('@mustUse\n' + value))).change, 'increase');
});

test('all checked sites survive past the diagnostic cap, censored answers are not negative answers', async () => {
	const run = (n, prefix = 'discard') => check(source(required, Array(n).fill(prefix + ' next()').join('\n\t')));
	const { before, after, change } = pair(await run(101), await run(102));
	assert.deepEqual([before.required, after.required, change], [101, 102, 'increase']);
	for (const size of [101, 102]) {
		const masked = await run(size, '       ');
		assert.deepEqual(masked.diagnostics.map(d => d.code), Array(100).fill('L2097'));
	}
	const score = scoreDiscardCounts([{
		id: 'D', status: 'paired', batch: [null, null], expected: { counts: [101, 102], change: true, control: null },
	}], 'batch');
	assert.deepEqual(score, { tp: 0, fp: 0, fn: 0, tn: 0, exact: 0, unknown: 1, unavailable: 0 });
});

test('check hand-labeled lexical sites, retaining invalid and unpaired cases separately', async () => {
	const { rows, scores } = await measureDiscardCorpus();
	assert.equal(rows.length, 56);
	assert.equal(rows.filter(row => row.id.startsWith('P')).length, 4);
	for (const row of rows) {
		const { expected, id } = row;
		assert.ok(expected.reason.trim());
		if (expected.control) {
			assert.equal(row.status, expected.control === 'invalid' ? 'unavailable' : 'unpaired', id);
		} else if (row.status === 'unavailable') {
			// Keep both original Ticket(1) fixtures. The corrected spelling
			// appears in a separate test above, outside the measured cohort.
			assert.ok(['D13', 'D16'].includes(id));
			assert.deepEqual(row.diagnostics[1], ['L2012']);
		} else {
			assert.equal(row.status, 'paired');
			assert.deepEqual(row.projected, expected.counts, id);
			assert.equal(expected.change, expected.counts[0] !== expected.counts[1]);
			for (const [i, side] of ['base', 'head'].entries()) {
				assert.deepEqual(row.sites[i].map(site => ({
					path: entry, start: site.startOffset, end: site.endOffset,
					required: site.checkedMustUse === 'yes', nested: site.nestedInLambda,
				})), expected[side], id);
			}
		}
	}
	for (const { tp, fp, fn, tn, unknown, unavailable } of Object.values(scores)) {
		assert.equal(tp + fp + fn + tn + unknown + unavailable, 48);
	}
});
