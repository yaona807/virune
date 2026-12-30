// A local selection experiment, not a GitHub webhook or policy engine.
// The controller supplies FRESH authoritative coordinates and a trusted
// object database. Never let the proposed tree or a receipt choose either.
function requireInput(condition) {
	if (!condition) throw new Error('Unavailable or inconsistent experimental comparison inputs.');
}

export function objectId(id) {
	requireInput(typeof id === 'string' && /^[0-9a-f]{40}$/u.test(id) && !/^0+$/u.test(id));
	return id;
}

const positive = n => Number.isSafeInteger(n) && n > 0;

export function comparisonPlan(current, graph) {
	const { role, repositoryId, baseRef, base, pullRequest, head, candidate } = current;
	const review = role === 'review';
	const group = role === 'merge-group';
	requireInput(review || group || role === 'test-merge');
	const keys = ['role', 'repositoryId', 'baseRef', 'base',
		...(group ? [] : ['pullRequest', 'head']), ...(review ? [] : ['candidate'])];
	requireInput(Object.getPrototypeOf(current) === Object.prototype && positive(repositoryId)
		&& Object.keys(current).length === keys.length && keys.every(key => Object.hasOwn(current, key)));
	// Deliberately narrow subset, not a general Git ref parser.
	requireInput(typeof baseRef === 'string' && baseRef.startsWith('refs/heads/') && baseRef.length <= 256
		&& baseRef.split('/').every(s => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/u.test(s)
			&& !s.includes('..') && !s.endsWith('.') && !s.endsWith('.lock')));
	const subject = { role, repositoryId, baseRef, base: objectId(base) };
	if (!group) {
		requireInput(positive(pullRequest));
		Object.assign(subject, { pullRequest, head: objectId(head) });
	}
	if (!review) subject.candidate = objectId(candidate);

	let before = base;
	if (review) {
		const bases = graph.commonBases(base, head);
		requireInput(Array.isArray(bases) && bases.length === 1);
		before = objectId(bases[0]);
	} else if (!group) {
		const parents = graph.parents(candidate);
		requireInput(Array.isArray(parents) && parents.length === 2 && parents[0] === base && parents[1] === head);
	}
	// The separately trusted merge_group binding covers the entire group.
	// Never deduce membership or contribution from parent order or ref names.
	return { version: 1, experimental: true, subject, before, after: review ? head : candidate };
}

// Compare the entire selection, even when the compared objects are unchanged.
// Matching plans do not validate a previous analyzer result.
export function reproducePlan(current, graph, previous) {
	const plan = comparisonPlan(current, graph);
	requireInput(Buffer.isBuffer(previous) && previous.equals(Buffer.from(JSON.stringify(plan))));
	return plan;
}
