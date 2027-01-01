// No CLI-supplied sources, program execution, JS provider, cache or writes.
// Each fixture has at most one function with discards. Only in this corpus
// can the file-level diagnostic count be compared to the selected function.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject } from '@virune/compiler/experimental';
import { KwDiscard, lex } from '../packages/compiler/dist/src/syntax/tokens.js';
import { compareExperimentalDiscardCounts } from './semantic-discard-evidence.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const root = resolve(sep, 'discard-corpus');
const errors = p => p.diagnostics.filter(d => d.severity === 'error').map(d => d.code);

function load(name) {
	const bytes = readFileSync(new URL('./fixtures/semantic-evidence/discard-' + name + '-v1.json', import.meta.url));
	const data = JSON.parse(bytes);
	assert.equal(data.schemaVersion, 1);
	assert.equal(data.profile, 'lexical-checked-discards');
	assert.equal(new Set(data.pairs.map(p => p.id)).size, data.pairs.length);
	return { ...data, sha256: digest(bytes) };
}

function check(tree) {
	const files = { ...tree, 'virune.json': '{"sourceMap":false,"sourcesContent":false}' };
	return buildProject(root, { write: false, host: { async readFile(path) {
		const key = relative(root, path).split(sep).join('/');
		if (!Object.hasOwn(files, key)) throw new Error('Missing corpus material');
		return files[key];
	} } });
}

// Compare the original projection to one fresh check removing all explicit
// discard keywords. A count at the DiagnosticBag limit may be censored.
async function batch(tree) {
	const patched = {};
	for (const [path, text] of Object.entries(tree)) {
		let source = text;
		for (const token of lex(text).tokens) {
			if (token.tokenType !== KwDiscard) continue;
			source = source.slice(0, token.startOffset) + ' '.repeat(token.image.length) + source.slice(token.endOffset + 1);
		}
		patched[path] = source;
	}
	const project = await check(patched);
	const codes = errors(project);
	if (project.diagnostics.length >= 100 || codes.some(code => code !== 'L2097')) return null;
	return codes.length;
}

async function measure({ id, base, head, key }) {
	const a = await check(base);
	const b = await check(head);
	const diagnostics = [errors(a), errors(b)];
	if (diagnostics.some(side => side.length)) return { id, diagnostics, status: 'unavailable' };
	const observation = compareExperimentalDiscardCounts(a, b);
	const bytes = Buffer.from(JSON.stringify(observation));
	const reference = { sha256: digest(bytes), bytes: bytes.length };
	const row = observation.rows.find(r => r.key === key);
	if (!row || !row.before || !row.after) return { id, ...reference, status: 'unpaired' };
	assert.ok(observation.rows.every(r => r.key === key || (!r.before?.sites.length && !r.after?.sites.length)));
	const sides = [row.before, row.after];
	return {
		id, ...reference, status: 'paired', sites: sides.map(side => side.sites),
		statements: sides.map(side => side.sites.length),
		projected: sides.map(side => side.unknown ? null : side.required),
		batch: [await batch(base), await batch(head)],
	};
}

export function scoreDiscardCounts(rows, method) {
	const result = { tp: 0, fp: 0, fn: 0, tn: 0, exact: 0, unknown: 0, unavailable: 0 };
	for (const r of rows) {
		if (r.id.startsWith('P') || r.expected.control !== null) continue;
		if (r.status !== 'paired') {
			result.unavailable++;
			continue;
		}
		const [a, b] = r[method];
		if (a === null || b === null) {
			result.unknown++;
			continue;
		}
		const [x, y] = r.expected.counts;
		if (a === x && b === y) result.exact++;
		if (a !== b) result[r.expected.change ? 'tp' : 'fp']++;
		else result[r.expected.change ? 'fn' : 'tn']++;
	}
	return result;
}

export async function measureDiscardCorpus() {
	const subjects = load('subjects');
	const samples = [];
	for (const pair of subjects.pairs) samples.push(await measure(pair));
	const truth = load('expectations');
	assert.deepEqual(samples.map(r => r.id), truth.pairs.map(r => r.id));
	const rows = samples.map((r, i) => ({ ...r, expected: truth.pairs[i] }));
	return {
		experimental: true, schemaVersion: 1, subjectsSha256: subjects.sha256, expectationsSha256: truth.sha256,
		basis: 'D pairs with binary source expectations. One rejection blocks both sides. Controls and pilot P retained in rows.',
		scores: Object.fromEntries(['statements', 'projected', 'batch'].map(k => [k, scoreDiscardCounts(rows, k)])),
		rows,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	if (process.argv.length !== 2) throw new Error('This benchmark takes no arguments');
	process.stdout.write(JSON.stringify(await measureDiscardCorpus()) + '\n');
}
