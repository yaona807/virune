// Offline measurement only. The small reference ledger records native
// diff-tree results, independently of the ls-tree inventory comparator.
import assert from 'node:assert/strict';
import { comparisonPlan } from './pair.mjs';
import { changes } from './inventory.mjs';
import { localGit } from './local-git.mjs';
import capture from './capture.json' with { type: 'json' };
import reference from './reference.json' with { type: 'json' };
import observations from './observations.json' with { type: 'json' };

const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && args[0] === '--git'));
const git = args.length ? localGit() : null;
const { repositoryId, baseRef, base, requests } = capture;
const totals = { replay: git ? 'local-git' : 'ledger-only', prs: requests.length, nonMainExcluded: capture.nonMain.length,
	apiBaseDiffers: 0, noApiTest: 0, current: 0, historical: 0, wrongHead: 0, noScopeEdits: 0, manufactured: 0 };
const arms = {};
function measured(delta, expected, key) {
	const totals = arms[key] ??= { pairs: 0, different: 0, shared: 0, extra: 0, missed: 0 };
	const set = new Set(expected);
	const shared = delta.filter(item => set.has(item)).length;
	totals.pairs++;
	totals.different += Number(shared !== expected.length || shared !== delta.length);
	totals.shared += shared;
	totals.extra += delta.length - shared;
	totals.missed += expected.length - shared;
}

const image = index => index === 0 ? null : ['100644', reference.blobs[index]];
for (const row of requests) {
	const { number: pullRequest, head, test, common, parents } = row;
	const graph = git ?? { commonBases: () => [common], parents: () => parents };
	if (git) {
		assert.deepEqual(git.parents(test), parents);
		assert.deepEqual(git.commonBases(base, head), [common]);
	}
	const current = { repositoryId, baseRef, base, pullRequest, head };
	const review = comparisonPlan({ ...current, role: 'review' }, graph);
	const integration = { ...current, role: 'test-merge', candidate: test };
	const plans = { naive: { before: base, after: head }, review };
	assert.deepEqual([review.before, review.after], [common, head]);
	if (row.apiBase !== base) totals.apiBaseDiffers++;
	if (!row.apiTestAvailable) totals.noApiTest++;
	if (parents.length === 2 && parents[0] === base && parents[1] === head) {
		plans.test = comparisonPlan(integration, graph);
		totals.current++;
	} else {
		assert.throws(() => comparisonPlan(integration, graph), /inconsistent experimental comparison/);
		if (parents.length === 2 && parents[1] === head) {
			// Supplemental historical comparison. Never substitute it for the failed test.
			plans.history = comparisonPlan({ ...integration, base: parents[0] }, graph);
			totals.historical++;
		} else totals.wrongHead++;
	}
	assert.deepEqual(Object.keys(plans).sort(), Object.keys(row.changes).sort());
	const observations = {};
	for (const [role, { before, after }] of Object.entries(plans)) {
		const fixed = reference.deltas[row.changes[role]].map(([path, left, right]) =>
			[reference.paths[path], image(left), image(right)]);
		observations[role] = git ? changes(git.inventory(before), git.inventory(after)) : fixed;
		assert.deepEqual(observations[role], fixed);
	}
	if (!observations.review.length) {
		totals.noScopeEdits++;
		if (observations.naive.length) totals.manufactured++;
	}
	for (const [role, observed] of Object.entries(observations)) {
		if (role === 'review') continue;
		for (const [key, project] of Object.entries({ paths: entry => entry[0], exact: entry => JSON.stringify(entry) })) {
			measured(observed.map(project), observations.review.map(project), role + '-' + key);
		}
	}
}
if (git) {
	// All aliases for a measured projection must also have the same scoped
	// modes and Git blob ids. recompute.mjs checks the selected bytes.
	const materials = id => changes(new Map(), git.inventory(id)).filter(([path]) =>
		path === 'selfhost/mvp/virune.json' || (path.startsWith('selfhost/mvp/src/') && path.endsWith('.virune')));
	for (const { commits } of observations.states) {
		const expected = materials(commits[0]);
		for (const id of commits.slice(1)) assert.deepEqual(materials(id), expected);
	}
}
console.log(JSON.stringify({ ...totals, arms }, null, 2));
