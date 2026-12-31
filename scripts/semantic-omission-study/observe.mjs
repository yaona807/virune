// One cold observation per invocation. Only prepared, hash-verified sources.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { compiledJsTreeSha256 } from '../semantic-compiled-identity.mjs';
import { root, pairs, stage, corpusSha256, directory, readState, omit, sha } from './inputs.mjs';
import { changedApi, lexical, linked } from './signals.mjs';

const [number, task, ...extra] = process.argv.slice(2);
const pair = pairs.find(item => String(item.pr) === number);
assert(pair && !extra.length && ['base', 'head', 'api', 'lexical', 'probe', ...pair.edits.map((_, i) => 'omit-' + i)].includes(task));
const script = path => sha(readFileSync(new URL(path, import.meta.url)));
const modelSha256 = sha(JSON.stringify([
	process.version, ...['compiler', 'runtime', 'js-interop'].map(p => compiledJsTreeSha256(root, 'packages/' + p + '/dist/src')),
	compiledJsTreeSha256(root, 'packages/stdlib/dist'),
	...['../../package-lock.json', '../../packages/cli/dist/src/api.js', '../probe-project-semantic-review.mjs',
		'../semantic-compiled-identity.mjs', '../semantic-local-project-reader.mjs',
		'./observe.mjs', './check.mjs', './signals.mjs', './inputs.mjs'].map(script),
]));
const meta = { pr: pair.pr, task, corpusSha256, modelSha256 };

async function observe() {
	if (!pair.old.tree) return { ...meta, status: 'missing-base-project' };
	const base = readState(pair, 'old');
	const head = readState(pair, 'new');
	const a = directory(pair, 'old');
	const b = directory(pair, 'new');
	let facts;
	if (task === 'lexical') {
		facts = await lexical(pair, base, head);
	} else if (task === 'api') {
		const { createApiSnapshot } = await import('../../packages/cli/dist/src/api.js');
		const work = mkdtempSync(join(stage, 'api-'));
		try {
			const old = (await createApiSnapshot({ root: a, output: join(work, 'base.json') })).snapshot;
			const proposed = (await createApiSnapshot({ root: b, output: join(work, 'head.json') })).snapshot;
			facts = { api: changedApi(pair, old, proposed), old, proposed };
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	} else if (task === 'probe') {
		const { compareExperimentalProjectReview } = await import('../probe-project-semantic-review.mjs');
		const probe = await compareExperimentalProjectReview(a, b, { includeCheckedSourceClosure: true });
		facts = { linked: linked(pair, probe), probe };
	} else {
		const { check } = await import('./check.mjs');
		if (task === 'base') facts = await check(a, base);
		else if (task === 'head') facts = await check(b, head);
		else {
			const [path] = pair.edits[Number(task.slice(5))];
			facts = { path, ...await check(b, omit(base, head, path)) };
		}
	}
	return { ...meta, status: 'observed', facts };
}

try {
	console.log(JSON.stringify(await observe()));
} catch {
	console.log(JSON.stringify({ ...meta, status: 'unavailable' }));
	process.exitCode = 1;
}
