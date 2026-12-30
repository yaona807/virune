// Fixed screening rule. No omission outcome enters this module.
import assert from 'node:assert/strict';

export const methods = ['D', 'A', 'I', 'L', 'S', 'C', 'E'];
const bit = (list, path) => list ? Number(list.includes(path)) : null;
const sum = (...terms) => terms.includes(null) ? null : terms.reduce((a, b) => a + b, 0);

function covers(check, path) {
	return !check.supplied.includes(path) || check.reached.includes(path);
}

export function screen(pair, { base, head, api, lexical, probe }) {
	const eligible = Boolean(base && head && !base.errors.length && !head.errors.length);
	if (!eligible) return { eligible, candidates: [] };
	assert.equal(base.inputs, pair.old.inputs);
	assert.equal(head.inputs, pair.new.inputs);
	const closure = probe?.probe.experimentalCheckedSourceClosure;
	if (closure) {
		for (const [check, entries] of [[base, closure.base], [head, closure.head]]) {
			assert.deepEqual(entries.map(([path]) => path), check.reached);
		}
	}
	const candidates = pair.edits.map(([path, lines]) => {
		const outside = !covers(base, path) || !covers(head, path);
		const kind = !base.supplied.includes(path) ? 'added' : !head.supplied.includes(path) ? 'deleted' : 'modified';
		const A = bit(api?.api, path);
		const I = bit(lexical?.imports, path);
		const L = bit(lexical?.tokens, path);
		const S = outside || !closure ? null : bit(probe.linked, path);
		const C = sum(A, I, L);
		const E = sum(C, S);
		return { path, lines, kind, outside, D: 1, A, I, L, S, C, E };
	});
	return { eligible, candidates };
}

export function order(candidates, method) {
	// Do not silently rank only the visible subset.
	if (!candidates.length || candidates.some(row => !Number.isInteger(row[method]))) return null;
	return candidates.map((_, i) => i).sort((left, right) => {
		const a = candidates[left];
		const b = candidates[right];
		return b[method] - a[method] || b.lines - a.lines || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	});
}
