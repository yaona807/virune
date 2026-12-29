// Run the small labeled examples, optionally with an unlabeled local
// project as the final argument. Analyze sources without running them.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { fixture, labels, additional } from './binding-cases.mjs';
import { realCases } from './call-cases.mjs';
import { partitionCalls } from './call-bindings.mjs';
import { checkLocalProject, createCallIndexer, indexCalls } from './call-query.mjs';
import { checkFixture } from './measure-calls.mjs';

function details(project) {
	const index = createCallIndexer({ bindings: true })(project);
	const plain = indexCalls(project);
	const all = [];
	let linked = 0;
	for (const [key, { outgoing, incoming, unknown }] of index) {
		const raw = plain.get(key);
		assert.deepEqual(outgoing, raw.outgoing);
		assert.deepEqual(incoming, raw.incoming);
		assert.deepEqual(unknown.map(({ caller, start, end, reason }) => ({ caller, start, end, reason })), raw.unknown);
		for (const sites of outgoing.values()) linked += sites.length;
		all.push(...unknown);
	}
	const { outside, unresolved } = partitionCalls(all);
	const counts = entries => Object.fromEntries(Object.entries(Object.groupBy(entries,
		s => [s.reason, s.binding, s.callback].filter(Boolean).join('/'))).map(([reason, values]) => [reason, values.length]));
	return {
		linked, unlinked: all.length, outside: outside.length, unresolved: unresolved.length,
		byReason: counts(all), all, selected: new Set(outside),
	};
}

export function compare(project, expected, hash) {
	assert.equal(project.modules.length, 1);
	const { text } = project.modules[0].source;
	if (hash) assert.equal(createHash('sha256').update(text).digest('hex'), hash, 'Use the labeled revision');
	const { all, selected, ...observations } = details(project);
	const name = site => site.caller.split('#').at(-1) + '/' + text.slice(site.start, site.end);
	const labels = Object.entries(expected).flatMap(([caller, calls]) =>
		calls.map(raw => ({ name: caller + '/' + raw.replace(/^\?/u, ''), outside: !raw.startsWith('?') })));
	assert.deepEqual(all.map(name).sort(), labels.map(l => l.name).sort(), 'Missing or extra call');
	function score(accept) {
		const missing = labels.filter(l => l.outside).map(l => l.name);
		const extra = [];
		for (const site of all.filter(accept)) {
			const i = missing.indexOf(name(site));
			if (i < 0) extra.push(name(site));
			else missing.splice(i, 1);
		}
		const tp = labels.filter(l => l.outside).length - missing.length;
		return { tp, fp: extra.length, fn: missing.length, extra, missing };
	}
	return {
		...observations,
		byKind: score(s => s.reason === 'builtin' || s.reason === 'FieldExpression'),
		byBinding: score(s => Boolean(s.binding)),
		byArguments: score(s => selected.has(s)),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [directory, ...extra] = process.argv.slice(2);
	if (extra.length) throw new Error('Expected at most one trusted directory');
	const check = source => checkFixture({ 'main.virune': source });
	const report = { fixture: compare(await check(fixture), labels.fixture), real: {}, additional: {} };
	for (const { directory: path, sha256 } of realCases) {
		report.real[path] = compare(await checkLocalProject(path), labels[path], sha256);
	}
	const read = await createLocalProjectReader('conformance');
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	for (const [file, hash, calls] of additional) {
		const text = decoder.decode(await read(resolve('conformance', file + '.virune')));
		report.additional[file] = compare(await check(text), calls, hash);
	}
	if (directory) {
		const { all, selected, ...summary } = details(await checkLocalProject(directory));
		report.scale = summary;
	}
	process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}
