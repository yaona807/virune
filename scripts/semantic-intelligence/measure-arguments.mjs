// From the built repository root. Read checked sources only. Report the
// detached module separately from the normal project entry closure.
// The hand labels describe the source at 666d3ac9cb701151508c4c947169fad7380b4a30.
// Extract only the trusted source projects:
//   pinned=$(mktemp -d)
//   git archive 666d3ac9cb701151508c4c947169fad7380b4a30 examples/user-directory selfhost/kernel selfhost/mvp | tar -x -C "$pinned"
//   node scripts/semantic-intelligence/measure-arguments.mjs "$pinned"
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { expected, files, real, unsupported } from './argument-cases.mjs';
import { checkLocalProject } from './call-query.mjs';
import { checkFixture } from './measure-calls.mjs';
import { projectReturns, traceReturn } from './return-slice.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');

function score(summaries, labels) {
	const inputs = { tp: 0, fp: 0, fn: 0 };
	const sites = { tp: 0, fp: 0, fn: 0 };
	const missing = [], mismatchedCounts = [];
	function collect(counts, values, expected) {
		const selected = new Set(values), needed = new Set(expected);
		counts.tp += selected.intersection(needed).size;
		counts.fp += selected.difference(needed).size;
		counts.fn += needed.difference(selected).size;
	}
	for (const [id, [parameters, lines, calls]] of Object.entries(labels)) {
		const row = summaries.get(id);
		if (row?.status !== 'normal-returns') {
			missing.push({ id, reason: row?.reason ?? 'outside-entry' });
			inputs.fn += parameters.length;
			sites.fn += lines.length;
			continue;
		}
		collect(inputs, row.parameters, parameters);
		collect(sites, row.sites.map(site => site.line), lines);
		const count = row.sites.flatMap(site => site.calls).length;
		if (count !== calls) mismatchedCounts.push({ id, expected: calls, observed: count });
	}
	return { inputs, sites, missing, mismatchedCounts };
}

function measure(project, labels = {}, example) {
	const matched = projectReturns(project);
	const all = projectReturns(project, { allArguments: true });
	const unknown = {}, changed = [];
	let calls = 0, callers = 0, returnedSites = 0, totalSites = 0;
	for (const [id, row] of matched) {
		const other = all.get(id);
		assert.equal(row.status, other.status, 'Mismatched analysis population for ' + id);
		if (row.status === 'unknown') {
			unknown[row.reason] = (unknown[row.reason] ?? 0) + 1;
			continue;
		}
		const count = row.sites.flatMap(s => s.calls).length;
		assert.ok(row.parameters.every(name => other.parameters.includes(name)));
		const allSites = new Set(other.sites.map(site => site.id));
		assert.ok(row.sites.every(site => allSites.has(site.id)));
		calls += count;
		if (count) callers++;
		returnedSites += row.sites.length;
		totalSites += row.total;
		if (row.parameters.length !== other.parameters.length || row.sites.length !== other.sites.length) {
			changed.push({ id, matched: row.parameters, all: other.parameters, sites: [row.sites.length, other.sites.length] });
		}
	}
	return {
		functions: matched.size, supported: matched.size - Object.values(unknown).reduce((a, b) => a + b, 0),
		callers, calls, returnedSites, totalSites, unknown, changed,
		all: score(all, labels), matched: score(matched, labels),
		...(example ? { example: traceReturn(matched, example) } : {}),
	};
}

const args = process.argv.slice(2);
if (args.length !== 1) {
	throw new Error('Expected the pinned source root from 666d3ac9cb701151508c4c947169fad7380b4a30');
}
const root = resolve(args[0]);
const authored = await checkFixture(files);
const report = { authored: measure(authored, expected, 'main.virune#distinct') };
const synthetic = projectReturns(authored);
report.authored.controls = unsupported.map(id => ({ id, ...synthetic.get(id) }));

for (const directory of ['examples/user-directory', 'selfhost/kernel']) {
	report[directory] = measure(await checkLocalProject(resolve(root, directory)));
}
const directory = resolve(root, 'selfhost/mvp');
const project = await checkLocalProject(directory);
const labels = {};
for (const [name, { sha256, cases }] of Object.entries(real)) {
	const file = 'src/' + name + '.virune';
	const module = project.modules.find(m => relative(project.root, m.source.path).split(sep).join('/') === file);
	if (module) assert.equal(hash(module.source.text), sha256, 'Use the labeled revision');
	for (const [fn, data] of Object.entries(cases)) labels[file + '#' + fn] = data;
}
report['selfhost/mvp'] = measure(project, labels, 'src/frontend-semantic.virune#builtinArity');

// Two expected functions are outside the default entry closure. Keep the
// misses above. Check the pinned, import-free source independently as well.
const read = await createLocalProjectReader(directory);
const bytes = await read(resolve(directory, 'src/project-import-binding.virune'));
const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const isolated = real['project-import-binding'];
assert.equal(hash(source), isolated.sha256, 'Use the labeled revision');
const separate = await checkFixture({ 'main.virune': source });
const targets = Object.entries(isolated.cases).map(([name, data]) => ['main.virune#' + name, data]);
report.isolated = measure(separate, Object.fromEntries(targets), 'main.virune#bindingLessThan');
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
