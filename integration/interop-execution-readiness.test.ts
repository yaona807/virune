import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { makeCliProject, runCli } from './cli-test-helpers.js';

async function configureProject(root: string, platform: 'node' | 'browser'): Promise<void> {
	await runCli(['init', root]);
	await writeFile(join(root, 'virune.json'), JSON.stringify({
		languageVersion: '1.0',
		platform,
		sourceDir: 'src',
		outDir: 'dist',
		entry: 'src/main.virune',
		target: 'es2022',
		sourceMap: true,
		sourcesContent: true,
	}, null, 2) + '\n');
	await writeFile(join(root, 'src/library.d.ts'), 'export declare function load(): string;\n');
	await writeFile(join(root, 'src/library.js'), 'throw new Error("interop-runtime-should-not-execute");\nexport function load() { return "ok"; }\n');
}

function interopMain(): string {
	return [
		'import js { load } from "./library.js"',
		'',
		'pub fn main() -> Unit uses JavaScript {',
		'\tdiscard load()',
		'\treturn Unit',
		'}',
		'',
	].join('\n');
}

function interopUnused(): string {
	return [
		'import js { load } from "./library.js"',
		'',
		'fn unused() -> Unit uses JavaScript {',
		'\tdiscard load()',
		'\treturn Unit',
		'}',
		'',
	].join('\n');
}

function rejectedForRuntimeResolution(error: unknown): boolean {
	if (typeof error !== 'object' || error === null || !('stderr' in error)) return false;
	const stderr = String((error as { stderr: string }).stderr);
	return stderr.includes('error[INTEROP_RUNTIME_RESOLUTION]')
		&& stderr.includes('refusing direct execution')
		&& !stderr.includes('interop-runtime-should-not-execute');
}

test('CLI check and build preserve pending bundler obligations while run refuses direct execution', async () => {
	const root = await makeCliProject();
	await configureProject(root, 'browser');
	await writeFile(join(root, 'src/main.virune'), interopMain());

	assert.match((await runCli(['check', root])).stdout, /Checked/u);
	assert.match((await runCli(['build', root])).stdout, /Built/u);
	await assert.rejects(runCli(['run', root]), rejectedForRuntimeResolution);
});

test('CLI run refuses pending runtime resolution in an executed Virune dependency', async () => {
	const root = await makeCliProject();
	await configureProject(root, 'browser');
	await writeFile(join(root, 'src/dependency.virune'), [
		'import js { load } from "./library.js"',
		'',
		'pub fn useLoad() -> Unit uses JavaScript {',
		'\tdiscard load()',
		'\treturn Unit',
		'}',
		'',
	].join('\n'));
	await writeFile(join(root, 'src/main.virune'), [
		'import { useLoad } from "./dependency.virune"',
		'',
		'pub fn main() -> Unit uses JavaScript {',
		'\tuseLoad()',
		'\treturn Unit',
		'}',
		'',
	].join('\n'));

	await assert.rejects(runCli(['run', root]), rejectedForRuntimeResolution);
});

test('CLI run ignores pending runtime resolution in an unexecuted source module', async () => {
	const root = await makeCliProject();
	await configureProject(root, 'browser');
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Unit {\n\treturn Unit\n}\n');
	await writeFile(join(root, 'src/unused.virune'), interopUnused());

	await runCli(['run', root]);
});

test('CLI run ignores pending runtime resolution in a type-only Virune dependency', async () => {
	const root = await makeCliProject();
	await configureProject(root, 'browser');
	await writeFile(join(root, 'src/types.virune'), [
		'import js { load } from "./library.js"',
		'',
		'pub record Config {',
		'\tvalue: String',
		'}',
		'',
	].join('\n'));
	await writeFile(join(root, 'src/main.virune'), [
		'import type { Config } from "./types.virune"',
		'',
		'pub fn main() -> Unit {',
		'\treturn Unit',
		'}',
		'',
	].join('\n'));

	await runCli(['run', root]);
});

test('CLI test with no emitted tests does not require runtime-resolution discharge', async () => {
	const root = await makeCliProject();
	await configureProject(root, 'browser');
	await writeFile(join(root, 'src/main.virune'), interopMain());

	assert.match((await runCli(['test', root])).stdout, /No Virune tests found/u);
});

test('CLI test refuses to spawn tests with pending runtime resolution', async () => {
	const root = await makeCliProject();
	await configureProject(root, 'browser');
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Unit {\n\treturn Unit\n}\n');
	await writeFile(join(root, 'src/runtime.test.virune'), [
		'import js { load } from "./library.js"',
		'',
		'test "runtime resolution" {\n\texpect(true)\n}',
		'',
	].join('\n'));

	await assert.rejects(runCli(['test', root]), rejectedForRuntimeResolution);
});

test('CLI test ignores pending runtime resolution outside the selected test closure', async () => {
	const root = await makeCliProject();
	await configureProject(root, 'browser');
	await writeFile(join(root, 'src/main.virune'), interopMain());
	await writeFile(join(root, 'src/plain.test.virune'), 'test "plain" {\n\texpect(true)\n}\n');

	await runCli(['test', root]);
});

test('CLI test ignores pending runtime resolution in matching files that are not spawned', async () => {
	const root = await makeCliProject();
	await configureProject(root, 'browser');
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Unit {\n\treturn Unit\n}\n');
	await writeFile(join(root, 'src/plain.test.virune'), 'test "plain" {\n\texpect(true)\n}\n');
	await writeFile(join(root, 'src/unused.test.virune'), interopUnused());

	await runCli(['test', root]);
});

test('CLI run accepts a linked workspace package with a resolved Node entry', { skip: process.platform === 'win32' }, async () => {
	const root = await makeCliProject();
	await configureProject(root, 'node');
	const name = 'demo-local-workspace';
	const pkg = join(root, 'packages/demo');
	await mkdir(pkg, { recursive: true });
	await mkdir(join(root, 'node_modules'), { recursive: true });
	await writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', exports: './index.mjs' }));
	await writeFile(join(pkg, 'index.mjs'), 'export function load() { console.log("workspace loaded"); return "ok"; }\n');
	await symlink('../packages/demo', join(root, 'node_modules', name), 'dir');
	await writeFile(join(root, 'src/main.virune'), interopMain().replace('./library.js', name));
	assert.match((await runCli(['run', root])).stdout, /workspace loaded/u);
});

test('CLI run preserves direct execution when Node runtime resolution is discharged', async () => {
	const root = await makeCliProject();
	await configureProject(root, 'node');
	await writeFile(join(root, 'src/library.js'), 'export function load() { return "ok"; }\n');
	await writeFile(join(root, 'src/main.virune'), interopMain());

	await runCli(['run', root]);
});
