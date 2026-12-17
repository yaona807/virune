import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureRevisions } from './benchmark-selfhost-incremental.mjs';
import { runFixedSeedBootstrap } from './run-selfhost-fixed-seed-bootstrap.mjs';
import { validateKernelInput } from '../packages/compiler/dist/src/selfhost/contract.js';

// Run after npm run build, with a local copy of the pinned release Seed.
assert(process.argv.length === 3 && process.argv[2], 'Usage: node scripts/probe-selfhost-stage3-incremental-edit.mjs <seed.tgz>');
const artifactPath = resolve(process.argv[2]);
const root = fileURLToPath(new URL('..', import.meta.url));
const corpus = JSON.parse(await readFile(join(root, '.github/self-hosting/differential-corpus-v1.json'), 'utf8'));
const fixture = corpus.fixtures.find(({ id }) => id === 'project-multimodule-alias-import');
assert(fixture && fixture.expectedDivergences.length === 0, 'Expected the non-divergent alias-import fixture');
const cold = validateKernelInput(fixture.input);
const providerPath = 'src/helper.virune';
const provider = cold.sources.find(source => source.path === providerPath);
assert(provider && cold.sources.length === 2, 'Expected the provider and consumer sources');
const editedText = provider.text.replace('return value + value\n', 'return value + value + value\n');
assert.notEqual(editedText, provider.text, 'Expected the existing provider function body');
const edited = validateKernelInput({
	...cold,
	sources: cold.sources.map(source => source === provider ? { ...source, text: editedText } : source),
});
const revisions = [
	{ name: 'cold', input: cold, accepted: true },
	{ name: 'implementation-edit', input: edited, accepted: true },
];

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const withoutStats = ({ stats, ...product }) => ({ stats, product });
const cache = join(root, '.cache');
await mkdir(cache, { recursive: true });
const temporaryRoot = await mkdtemp(join(cache, 'stage3-incremental-edit-'));
try {
	let report;
	const evidence = await runFixedSeedBootstrap({
		repositoryRoot: root, projectPath: join(root, 'selfhost/mvp'), artifactPath, temporaryRoot,
		onMatchedStage3: async ({ openCheckedProjectSession, compileFresh }, identity) => {
			const session = openCheckedProjectSession();
			const products = [];
			const rows = await measureRevisions({
				mode: 'selfhost-checked', revisions,
				incremental: async input => {
					const result = withoutStats(await session.compile(input));
					products.push(result.product);
					return result;
				},
				fresh: async input => withoutStats(await compileFresh(input)),
			});
			const emitted = products.map(({ emittedModules }) => {
				const outputs = new Map(emittedModules.map(module => [module.sourcePath, module.code]));
				assert.deepEqual([...outputs.keys()].sort(), cold.sources.map(source => source.path).sort());
				for (const [path, code] of outputs) {
					assert(typeof code === 'string' && code.trim().length > 0, `Expected non-empty JavaScript for ${path}`);
				}
				return outputs;
			});
			const [before, after] = emitted;
			assert.notEqual(after.get(providerPath), before.get(providerPath), 'Edited provider JavaScript did not change');
			assert.equal(after.get(cold.entryPath), before.get(cold.entryPath), 'Unchanged consumer JavaScript changed');
			assert.equal(rows[0].stats.reusedEmittedModules, 0, 'Cold session reported emission reuse');
			assert.equal(rows[0].stats.invalidatedModules, 0, 'Cold session reported invalidation');
			report = {
				claim: 'experimental-matched-stage3-incremental-edit',
				productionEligible: false,
				fixtureId: fixture.id,
				stage3Identity: identity,
				revisions: rows.map(({ milliseconds, ...row }, index) => ({
					...row, providerJavaScriptSha256: sha256(emitted[index].get(providerPath)),
				})),
			};
		},
	});
	assert(evidence.status === 'match' && report !== undefined, 'No matched Stage 3 edit evidence');
	console.log(JSON.stringify(report));
} finally {
	await rm(temporaryRoot, { recursive: true, force: true });
}
