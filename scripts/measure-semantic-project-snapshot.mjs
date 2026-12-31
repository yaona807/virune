// Local, synthetic benchmark only. Observe all subjects before joining labels.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkExperimentalEntryInputs } from './semantic-project-inputs.mjs';
import { snapshotExperimentalEntry } from './semantic-project-snapshot.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const answer = (a, b) => a === b ? 'no' : 'yes';

function load(name) {
	const bytes = readFileSync(new URL('./fixtures/semantic-evidence/callable-' + name + '-v1.json', import.meta.url));
	const corpus = JSON.parse(bytes);
	assert.equal(corpus.schemaVersion, 1);
	assert.equal(corpus.profile, 'entry-public-callable-types');
	assert.equal(new Set(corpus.pairs.map(x => x.id)).size, corpus.pairs.length);
	return { ...corpus, sha256: digest(bytes) };
}

async function observe(tree, manifest, key) {
	const files = Object.entries({ ...tree, 'virune.json': JSON.stringify(manifest) })
		.map(([path, text]) => [path, Buffer.from(text)]);
	let item;
	try {
		item = await snapshotExperimentalEntry(files);
	} catch (error) {
		const rejected = /^Cannot record invalid project \((L\d+)\)$/u.exec(error.message);
		if (!rejected) throw error;
		return { rejected: rejected[1] };
	}
	const { modelSha256, snapshot } = item;
	const bytes = Buffer.from(JSON.stringify(snapshot));
	const receipt = { modelSha256, sha256: digest(bytes), bytes: bytes.length };
	const root = snapshot.roots.find(row => row.root === key);
	if (!root) return { ...receipt, unpaired: true };
	// Obtain the existing display separately from the new type projection.
	const { project } = await checkExperimentalEntryInputs(files);
	const [file, name] = key.split('#');
	const { ast, semantic } = project.modules.find(m => relative(project.root, m.source.path).split(sep).join('/') === file);
	const fn = ast.declarations.find(d => d.kind === 'FunctionDeclaration' && d.public && d.name === name);
	const display = semantic.arena.display(semantic.symbols.get(fn.symbolId).typeId);
	const state = root.dimensions.publicAbi;
	return {
		...receipt, display, implementation: root.implementationSha256,
		signature: state.coverage === 'modeled' ? root.publicAbi[0].signature : null, reasons: state.reasons,
	};
}

function compare(base, head) {
	if (base.rejected || head.rejected) return { projected: 'unavailable', display: 'unavailable', sentinel: null };
	assert.equal(base.modelSha256, head.modelSha256);
	if (base.unpaired || head.unpaired) return { projected: 'unpaired', display: 'unpaired', sentinel: null };
	return {
		projected: base.signature === null || head.signature === null ? 'unknown' : answer(base.signature, head.signature),
		display: answer(base.display, head.display), sentinel: base.implementation !== head.implementation,
	};
}

function counts(rows, method) {
	const scores = { tp: 0, fp: 0, tn: 0, fn: 0, unknown: 0, unavailable: 0, unpaired: 0 };
	for (const row of rows) {
		if (row.expected !== 'yes' && row.expected !== 'no') continue;
		const value = row[method];
		if (value === 'yes') scores[row.expected === 'yes' ? 'tp' : 'fp']++;
		else if (value === 'no') scores[row.expected === 'no' ? 'tn' : 'fn']++;
		else scores[value]++;
	}
	return scores;
}

export async function measureExperimentalCallableCorpus() {
	const subjects = load('subjects');
	const samples = [];
	for (const { id, base, head, key } of subjects.pairs) {
		const a = await observe(base, subjects.manifest, key);
		const b = await observe(head, subjects.manifest, key);
		samples.push({ id, base: a, head: b, ...compare(a, b) });
	}
	const truth = load('expectations');
	assert.deepEqual(truth.pairs.map(x => x.id), samples.map(x => x.id));
	const rows = samples.map((item, i) => ({ ...item, expected: truth.pairs[i].expected }));
	const evaluation = rows.filter(row => row.id.startsWith('T'));
	return {
		experimental: true, schemaVersion: 1, subjectsSha256: subjects.sha256, expectationsSha256: truth.sha256,
		scope: 'T pairs with a binary callable-type expectation. Calibration P, invalid and unpaired controls retained separately in rows.',
		evaluation: { projected: counts(evaluation, 'projected'), display: counts(evaluation, 'display') },
		rows,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	if (process.argv.length !== 2) throw new Error('This local benchmark takes no inputs');
	process.stdout.write(JSON.stringify(await measureExperimentalCallableCorpus()) + '\n');
}
