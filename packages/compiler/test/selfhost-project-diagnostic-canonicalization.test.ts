import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildProject } from '../src/project/project.js';
import { stageArtifact } from '../src/selfhost/bootstrap-stage-executor.js';
import { materializeBootstrapStageCompiler } from '../src/selfhost/bootstrap-stage-loader.js';
import { kernelInputFromProjectBuild } from '../src/selfhost/bootstrap-stage-runner.js';
import type { KernelInputV1 } from '../src/selfhost/contract.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import type { ProjectCompilerResultV1 } from '../src/selfhost/project-compiler-adapter.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const mvpRoot = join(repositoryRoot, 'selfhost', 'mvp');
const entryPath = 'src/main.virune';
const missingImport = (name: string) => `import { missing } from "./${name}.virune"\n`;
const validSource = 'pub fn run() -> Int => 1\n';

function output(result: ProjectCompilerResultV1) {
	const { stats: _stats, ...rest } = result;
	return rest;
}

test('Stage 1 and self-emitted Stage 2 sort and deduplicate project diagnostics', async () => {
	const build = await buildProject(mvpRoot, { write: false });
	assert.deepEqual(build.diagnostics.filter(item => item.severity === 'error'), []);
	const profile = kernelInputFromProjectBuild(build);
	const initial = await compileWithLegacyKernel(profile);
	assert.equal(initial.accepted, true);
	const root = join(repositoryRoot, '.test-tmp');
	await mkdir(root, { recursive: true });
	const temporaryRoot = await mkdtemp(join(root, 'project-diagnostic-canonicalization-'));
	try {
		const stage1 = await materializeBootstrapStageCompiler(stageArtifact('stage1', {
			...initial,
			platform: 'node',
			diagnostics: [],
			dependencies: initial.dependencies.map(item => ({ ...item, resolvedPath: item.resolvedPath ?? null })),
		}), temporaryRoot);
		try {
			const built = stage1.compiler.compile(profile);
			assert.equal(built.accepted, true);
			const stage2 = await materializeBootstrapStageCompiler(stageArtifact('stage2', built), temporaryRoot);
			try {
				const checked = stage2.openCheckedProjectSession();
				const prepared = stage2.openProjectFrontendSession();
				const cases = [
					{ sources: [{ path: entryPath, text: validSource }], paths: [] },
					{ sources: [{ path: entryPath, text: missingImport('first') + validSource }], paths: [entryPath] },
					{ sources: [{ path: entryPath, text: missingImport('first') + missingImport('second') + validSource }], paths: [entryPath] },
					{ sources: [{ path: entryPath, text: missingImport('second') + validSource },
						{ path: 'src/a.virune', text: missingImport('first') + validSource }], paths: ['src/a.virune', entryPath] },
				];
				for (const { sources, paths } of cases) {
					const input: KernelInputV1 = { ...profile, entryPath, sources };
					const expected = stage1.compiler.compile(input);
					assert.equal(expected.accepted, paths.length === 0);
					assert.equal(expected.emittedModules.length, paths.length === 0 ? 1 : 0);
					assert.deepEqual(expected.diagnostics.map(item => [item.code, item.sourcePath]),
						paths.map(path => ['SHP2104', path]));
					for (const result of [stage2.compiler.compile(input), prepared.compile(input), checked.compile(input), checked.compile(input)]) {
						assert.deepEqual(output(result), output(expected));
					}
				}

				// Equal offsets across run boundaries must retain both messages, in order.
				const lines = 129;
				const malformed = { ...profile, entryPath, sources: [{ path: entryPath, text: '}\n'.repeat(lines) }] };
				const expected = Array.from({ length: lines }, (_, i) => [
					[2 * i, 'Expected a declaration'],
					[2 * i, 'Parser made no progress at module scope'],
				]).flat();
				for (const result of [stage1.compiler.compile(malformed), stage2.compiler.compile(malformed),
					prepared.compile(malformed), checked.compile(malformed)]) {
					assert.equal(result.accepted, false);
					assert.deepEqual(result.emittedModules, []);
					assert.deepEqual(result.diagnostics.map(d => [d.span.start.offset, d.message]), expected);
				}
			} finally {
				await stage2.dispose();
			}
		} finally {
			await stage1.dispose();
		}
	} finally {
		await rm(temporaryRoot, { recursive: true, force: true });
	}
});
