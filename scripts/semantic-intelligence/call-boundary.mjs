// Experimental source review only. A policy specifies distinct function IDs.
// A route ends on its first call to the destination. It cannot pass through
// the excluded function. Repeated visits to other functions are allowed.
import { queryCalls } from './call-query.mjs';

// Cut both directions consistently without mutating the shared index.
// Calls into either terminal remain visible. Their bodies are out of scope.
function stopAt(index, terminals) {
	const graph = new Map(index);
	for (const id of terminals) {
		const { incoming, outgoing } = graph.get(id);
		graph.set(id, { incoming, outgoing: new Map(), unknown: [] });
		for (const callee of outgoing.keys()) {
			const row = graph.get(callee);
			const next = new Map(row.incoming);
			next.delete(id);
			graph.set(callee, { ...row, incoming: next });
		}
	}
	return graph;
}

// A shortest witness explains presence. The sites on all qualifying walks
// also expose alternate branches, parallel calls and recursive detours.
// This relation contains no return edges or argument/value information.
export function callsAvoiding(index, { from, to, avoid }) {
	const ids = [from, to, avoid];
	if (ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) {
		throw new Error('Expected distinct source, destination and excluded function IDs');
	}
	const missing = ids.filter(id => !index.has(id));
	const evidence = { from, to, avoid, missing, witness: [], sites: [], unknown: [] };
	if (missing.length) return evidence;

	const graph = stopAt(index, [avoid, to]);
	const forward = queryCalls(graph, from, 'outgoing');
	// Even an off-route branch may hide an indirect route to the destination.
	evidence.unknown = forward.unknown;
	const predecessor = new Map(forward.matches.map(({ id, via }) => [id, via]));
	if (!predecessor.has(to)) return evidence;
	const path = [to];
	while (path.at(-1) !== from) path.push(predecessor.get(path.at(-1)));
	evidence.witness = path.reverse();

	const backward = queryCalls(graph, to, 'incoming');
	const ends = new Set([to, ...backward.matches.map(match => match.id)]);
	const starts = new Set([from, ...predecessor.keys()]);
	// A linked site u -> v belongs iff from reaches u and v reaches to in
	// the cut graph. Concatenation is valid for walks, even in a cycle.
	for (const caller of [...starts.intersection(ends)].sort()) {
		const edges = graph.get(caller).outgoing;
		for (const callee of [...edges.keys()].sort()) {
			if (!ends.has(callee)) continue;
			for (const site of edges.get(callee)) evidence.sites.push({ caller, callee, ...site });
		}
	}
	return evidence;
}

// A positive witness suffices even with gaps. Absence is relative to named
// calls in this checked entry closure, never a claim about runtime safety.
export function bypassStatus(evidence) {
	if (evidence.witness.length) return 'observed';
	if (evidence.missing.length || evidence.unknown.length) return 'unknown';
	return 'absent-in-relation';
}

// Compare existence under the same selectors. A second path while one
// already exists is not a transition from absence to presence.
export function compareBoundary(before, after, rule) {
	const base = callsAvoiding(before, rule);
	const head = callsAvoiding(after, rule);
	const a = bypassStatus(base);
	const b = bypassStatus(head);
	const change = a === 'unknown' || b === 'unknown' ? 'unknown'
		: a === b ? (a === 'observed' ? 'observed-in-both' : 'absent-in-both-relations')
		: b === 'observed' ? 'introduced' : 'removed-from-relation';
	return { base, head, change };
}
