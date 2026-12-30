// Run from the repository root after building. Extract the trusted pinned
// source project (do not execute historical tools):
//   pinned=$(mktemp -d)
//   git archive c3e54bd8592befc2fe5464a6c73191dace8fb10c selfhost/mvp | tar -x -C "$pinned"
//   node scripts/semantic-intelligence/measure-boundaries.mjs "$pinned/selfhost/mvp"
// For the optional #910 replay, also extract selfhost/mvp from
// e771d256ae5be40b1c73a394a8c72864e727c4b7 and
// 835048250f0c3fe3a48a3111e5656c3917e26f0c into separate directories;
// pass those base and head project paths after the pinned project path.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { history, questions, sources } from './boundary-cases.mjs';
import { bypassStatus, callsAvoiding, compareBoundary } from './call-boundary.mjs';
import { checkLocalProject, indexCalls, queryCalls } from './call-query.mjs';

// Labels use physical LF lines (also for CRLF). JavaScript's multiline
// anchors also break on U+2028/U+2029 inside Virune string literals.
export function lineNumbers(text) {
	const starts = [0, ...Array.from(text.matchAll(/\n/gu), m => m.index + 1)];
	return offset => 1 + starts.findLastIndex(start => start <= offset);
}

async function load(directory, expected) {
	const project = await checkLocalProject(directory);
	const index = indexCalls(project);
	const hashes = {}, lines = new Map();
	for (const { source } of project.modules) {
		const file = relative(project.root, source.path).split(sep).join('/');
		if (Object.hasOwn(expected, file)) hashes[file] = createHash('sha256').update(source.text).digest('hex');
		lines.set(file, lineNumbers(source.text));
	}
	assert.deepEqual(hashes, expected, 'Use the pinned sources for these hand-read lines');
	function location({ caller, start }) {
		const file = caller.slice(0, caller.lastIndexOf('#'));
		return file + ':' + lines.get(file)(start);
	}
	return { index, location };
}

// Score the multiset of source lines, not just the distinct callees.
function score(expected, actual) {
	const missed = [...expected];
	const extra = [];
	for (const site of actual) {
		const i = missed.indexOf(site);
		if (i === -1) extra.push(site);
		else missed.splice(i, 1);
	}
	return { tp: expected.length - missed.length, fp: extra.length, fn: missed.length, missed };
}

function measure({ index, location }, rule) {
	const { from, to, avoid, expected } = rule;
	const observation = callsAvoiding(index, rule);
	assert.deepEqual(observation.missing, []);
	const forward = queryCalls(index, from, 'outgoing');
	const previous = new Map(forward.matches.map(m => [m.id, m.via]));
	const roots = new Set([from, ...previous.keys()]);
	const all = [];
	for (const caller of roots) {
		for (const sites of index.get(caller).outgoing.values()) {
			for (const site of sites) all.push(location({ caller, ...site }));
		}
	}
	const first = previous.has(to) ? [to] : [];
	while (first.length && first.at(-1) !== from) first.push(previous.get(first.at(-1)));
	// Give each witness all parallel calls for each of its hops. A path
	// crossing the forbidden function contributes no bypass evidence.
	function pathSites(path) {
		if (path.includes(avoid)) return [];
		return path.slice(1).flatMap((callee, i) => {
			const caller = path[i];
			return index.get(caller).outgoing.get(callee).map(site => location({ caller, ...site }));
		});
	}
	const found = observation.sites.map(location);
	return {
		from, to, avoid, expected, found, witness: observation.witness,
		status: bypassStatus(observation), unknown: observation.unknown.length,
		methods: {
			allForward: score(expected, all),
			filterFirst: score(expected, pathSites(first.reverse())),
			firstAvoiding: score(expected, pathSites(observation.witness)),
			allAvoiding: score(expected, found),
		},
	};
}

function pooled(rows) {
	const totals = {};
	for (const { methods } of rows) {
		for (const [key, { tp, fp, fn }] of Object.entries(methods)) {
			const sum = totals[key] ??= { tp: 0, fp: 0, fn: 0 };
			sum.tp += tp;
			sum.fp += fp;
			sum.fn += fn;
		}
	}
	return totals;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const args = process.argv.slice(2);
	if (![1, 3].includes(args.length)) throw new Error('Expected pinned project directory, optionally followed by both #910 directories');
	const current = await load(args[0], sources);
	const rows = questions.map(rule => measure(current, rule));
	const report = { totals: pooled(rows), rows };
	if (args.length === 3) {
		const base = await load(args[1], history.base);
		const head = await load(args[2], history.head);
		const { change } = compareBoundary(base.index, head.index, history.before);
		report.pr910 = { change, base: measure(base, history.before), head: measure(head, history.after) };
	}
	process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}
