// node scripts/semantic-intelligence/measure-conditioned.mjs <trusted-mvp-dir>
// See conditioned-cases.mjs for the source revision. Generated code is never run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { checkLocalProject, indexCalls } from './call-query.mjs';
import { createConditionedQuery } from './conditioned-calls.mjs';
import { expectedSources, questions } from './conditioned-cases.mjs';

function compare(actual, expected) {
	// Count repeated calls on a line separately.
	const missing = [...expected];
	const extra = [];
	for (const call of actual) {
		const i = missing.indexOf(call);
		if (i < 0) extra.push(call);
		else missing.splice(i, 1);
	}
	return { tp: expected.length - missing.length, fp: extra.length, fn: missing.length, missing, extra };
}

const [directory, ...rest] = process.argv.slice(2);
if (!directory || rest.length) throw new Error('Expected one trusted MVP directory');
const project = await checkLocalProject(directory);
const modules = new Map(project.modules.map(({ source }) => [relative(project.root, source.path).split(sep).join('/'), source.text]));
for (const [file, hash] of Object.entries(expectedSources)) {
	const text = modules.get('src/' + file + '.virune');
	assert(text && createHash('sha256').update(text).digest('hex') === hash, 'Expected pinned source for ' + file);
}

const index = indexCalls(project);
const query = createConditionedQuery(project);
const totals = {};
const cases = [];
for (const { file, name, facts, expected, group } of questions) {
	const path = 'src/' + file + '.virune';
	const text = modules.get(path);
	const caller = path + '#' + name;
	const label = ({ start, end }) => text.slice(0, start).split('\n').length + ' ' + text.slice(start, end);
	const original = index.get(caller);
	const result = query(caller, new Map(Object.entries(facts)), { explain: true });
	assert.deepEqual(result.unknown, original.unknown);
	const all = [...original.outgoing.values()].flat();
	const anchors = calls => calls.map(({ start, end }) => [start, end]).sort(([a], [b]) => a - b);
	assert.deepEqual(anchors([...result.candidates, ...result.excluded]), anchors(all));
	const direct = compare(all.map(label), expected);
	const filtered = compare(result.candidates.map(label), expected);
	const gaps = result.unknown.length;
	cases.push({ group, caller, facts, expected, direct, filtered, gaps, unplaced: result.unplaced.length });
	for (const key of ['all', group]) {
		const counts = totals[key] ??= { questions: 0, withGaps: 0, direct: [0, 0, 0], filtered: [0, 0, 0] };
		counts.questions++;
		if (gaps) counts.withGaps++;
		for (const [method, { tp, fp, fn }] of Object.entries({ direct, filtered })) {
			counts[method][0] += tp;
			counts[method][1] += fp;
			counts[method][2] += fn;
		}
	}
}

console.log(JSON.stringify({ order: ['tp', 'fp', 'fn'], totals, cases }));
