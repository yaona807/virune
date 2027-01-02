import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildInteropAdapters, copyInteropRuntimeAssets } from '../src/index.js';
import { fixtureRoot } from './fixture.js';

test('adapter build emits ESM and versioned ABI metadata', async () => {
	const root = await fixtureRoot();
	await mkdir(join(root, 'src/interop'), { recursive: true });
	await writeFile(join(root, 'src/interop/library.interop.ts'), `import { greet } from "../library.js";\nexport function invoke(value: unknown): unknown {\n\treturn typeof value === "string" ? greet(value) : undefined\n}\n`, 'utf8');
	const result = await buildInteropAdapters({ projectRoot: root, sourceDir: 'src', outDir: 'dist', write: true });
	assert.deepEqual(result.diagnostics, []);
	assert.equal(result.artifacts.length, 1);
	assert.match(await readFile(join(root, 'dist/interop/library.interop.mjs'), 'utf8'), /export function invoke/u);
	const abi = JSON.parse(await readFile(join(root, 'dist/interop/library.interop.virune-abi.json'), 'utf8')) as { schemaVersion: number; abiVersion: number; sourceHash: string; abiHash: string; provider: { id: string; version: string }; exports: unknown[] };
	assert.equal(abi.schemaVersion, 1);
	assert.equal(abi.abiVersion, 1);
	assert.match(abi.sourceHash, /^[0-9a-f]{64}$/u);
	assert.match(abi.abiHash, /^[0-9a-f]{64}$/u);
	assert.deepEqual(abi.provider, { id: 'typescript', version: '6.0.3' });
	assert.equal(abi.exports.length, 1);
});

test('adapter exports and ABI hashes use the same locale-independent order', async () => {
	const root = await fixtureRoot();
	const names = ['z', 'ä', 'a\u0308', 'A', 'a', 'Å', 'Z'];
	const source = (order: readonly string[]) => order.map(name => 'export function ' + name + '(x: number): number { return x }\n').join('');
	await writeFile(join(root, 'src/forward.interop.ts'), source(names));
	await writeFile(join(root, 'src/reverse.interop.ts'), source([...names].reverse()));
	const result = await buildInteropAdapters({ projectRoot: root, write: true });
	assert.deepEqual(result.diagnostics, []);
	assert.equal(result.artifacts.length, 2);
	const hashes: string[] = [];
	for (const artifact of result.artifacts) {
		const abi = JSON.parse(await readFile(artifact.abiPath, 'utf8')) as { exports: unknown[]; abiHash: string };
		assert.deepEqual(artifact.exports.map(item => item.name), ['A', 'Z', 'a', 'a\u0308', 'z', 'Å', 'ä']);
		assert.deepEqual(abi.exports, artifact.exports);
		hashes.push(abi.abiHash);
	}
	assert.equal(hashes[0], hashes[1]);
});

test('adapter ABI rejects generics and callbacks', async () => {
	const root = await fixtureRoot();
	await mkdir(join(root, 'src/interop'), { recursive: true });
	await writeFile(join(root, 'src/interop/invalid.interop.ts'), `export function generic<T>(value: T): T { return value }\nexport function callback(fn: (value: string) => string): string { return fn("x") }\n`, 'utf8');
	const result = await buildInteropAdapters({ projectRoot: root, sourceDir: 'src', outDir: 'dist', write: false });
	assert.ok(result.diagnostics.some(item => item.includes('must not be generic')));
	assert.ok(result.diagnostics.some(item => item.includes('callbacks and callable objects')));
});

test('copies local JavaScript runtime assets beside emitted modules', async () => {
	const root = await fixtureRoot();
	const result = await copyInteropRuntimeAssets({ projectRoot: root, sourceDir: 'src', outDir: 'dist' });
	assert.ok(result.files.some(file => file.endsWith('library.js')));
	assert.match(await readFile(join(root, 'dist/library.js'), 'utf8'), /export function greet/u);
});

test('adapter Node declarations follow the project root, not the invocation directory', async () => {
	const otherRoot = await fixtureRoot();
	const projectRoot = await fixtureRoot();
	const explicitRoot = await fixtureRoot();
	const writeNodeDeclarations = async (root: string, member: string): Promise<void> => {
		const declarations = join(root, 'node_modules/@types/node');
		await mkdir(declarations, { recursive: true });
		await writeFile(join(declarations, 'package.json'), '{"name":"@types/node","version":"24.0.0","types":"index.d.ts"}', 'utf8');
		await writeFile(join(declarations, 'index.d.ts'), `declare module "node:util" { export function ${member}(value: string): string; }\n`, 'utf8');
	};
	await writeNodeDeclarations(otherRoot, 'cwdOnly');
	await writeNodeDeclarations(explicitRoot, 'projectOnly');
	const runAdapter = async (root: string, cwd: string, member: string, module = 'node:util'): Promise<string[]> => {
		await writeFile(join(root, 'src/api.interop.ts'), `import { ${member} } from "${module}";\nexport function invoke(): string { return ${member}("value"); }\n`, 'utf8');
		const entry = new URL('../src/index.js', import.meta.url).href;
		const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `import { buildInteropAdapters } from ${JSON.stringify(entry)}; const result = await buildInteropAdapters({ projectRoot: process.argv[1] }); console.log(JSON.stringify(result.diagnostics));`, root], { cwd });
		return JSON.parse(stdout) as string[];
	};
	assert.deepEqual(await runAdapter(projectRoot, otherRoot, 'stripVTControlCharacters'), []);
	assert.deepEqual(await runAdapter(projectRoot, projectRoot, 'stripVTControlCharacters'), []);
	assert.ok((await runAdapter(projectRoot, otherRoot, 'cwdOnly')).some(item => item.includes("has no exported member 'cwdOnly'")));
	assert.deepEqual(await runAdapter(explicitRoot, otherRoot, 'projectOnly'), []);
	assert.ok((await runAdapter(projectRoot, projectRoot, 'identity', 'lodash')).some(item => item.includes("Cannot find module 'lodash'")));
});

test('custom output directories never become runtime inputs on the next build', async () => {
	const root = await fixtureRoot();
	const sourceDir = 'src';
	const outDir = 'src/build';
	await mkdir(join(root, 'src/build-a'));
	await writeFile(join(root, 'src/build-a/sub.cjs'), 'module.exports = 1\n');
	const options = { projectRoot: root, sourceDir, outDir };
	const first = await copyInteropRuntimeAssets(options);
	assert.deepEqual(first.files, [join(root, 'src/build-a/sub.cjs'), join(root, 'src/library.js')]);
	await writeFile(join(root, 'src/library.js'), 'export const current = 2\n');
	const second = await copyInteropRuntimeAssets(options);
	assert.deepEqual(second.files, first.files);
	assert.equal(await readFile(join(root, outDir, 'library.js'), 'utf8'), 'export const current = 2\n');
	await assert.rejects(readFile(join(root, outDir, 'build/library.js')), { code: 'ENOENT' });
});

test('an ancestor output cannot copy an asset back into the source tree', async () => {
	const root = await fixtureRoot();
	const options = { projectRoot: root, sourceDir: 'src', outDir: 'src/..' };
	const original = await readFile(join(root, 'src/library.js'), 'utf8');
	await mkdir(join(root, 'src/src'));
	await writeFile(join(root, 'src/src/library.js'), 'export const value = 7\n');
	await assert.rejects(copyInteropRuntimeAssets(options), /source directory/u);
	assert.equal(await readFile(join(root, 'src/library.js'), 'utf8'), original);
	// Validate every destination before starting even a non-conflicting copy.
	await assert.rejects(readFile(join(root, 'library.js')), { code: 'ENOENT' });
});

test('an adapter cannot overwrite a runtime input under an ancestor outDir', async () => {
	const root = await fixtureRoot();
	const source = join(root, 'src/text.interop.mjs');
	const original = 'export function value() { return 42 }\n';
	await writeFile(source, original);
	await mkdir(join(root, 'src/src'));
	await writeFile(join(root, 'src/src/text.interop.ts'), 'export function value(): number { return 7 }\n');
	const result = await buildInteropAdapters({ projectRoot: root, outDir: '.', write: true });
	assert.ok(result.diagnostics.some(item => item.includes('text.interop.mjs') && item.includes('source directory')));
	assert.equal(await readFile(source, 'utf8'), original);
	await assert.rejects(readFile(join(root, 'src/text.interop.virune-abi.json')), { code: 'ENOENT' });
});

test('in-place adapter builds preserve an edited runtime and the last successful ABI', async () => {
	const root = await fixtureRoot();
	const file = join(root, 'src/text.interop.ts');
	const options = { projectRoot: root, outDir: 'src', write: true };
	await writeFile(file, 'export function read(): number { return 3 }\n');
	const first = await buildInteropAdapters(options);
	assert.deepEqual(first.diagnostics, []);
	const { outputPath, abiPath } = first.artifacts[0]!;
	const original = 'export function read() { return 42 }\n';
	const abi = await readFile(abiPath, 'utf8');
	await writeFile(outputPath, original);
	await writeFile(file, 'export function read(): string { return "changed" }\n');
	const second = await buildInteropAdapters(options);
	assert.ok(second.diagnostics.some(item => item.includes('text.interop.mjs') && item.includes('overwrite')));
	assert.equal(await readFile(outputPath, 'utf8'), original);
	assert.equal(await readFile(abiPath, 'utf8'), abi);
});

test('constructing a standalone TypeScript provider does not load the compiler', async () => {
	const root = await fixtureRoot();
	const entry = new URL('../src/index.js', import.meta.url).href;
	const script = `
import { registerHooks } from 'node:module';
const compilerImports = [];
registerHooks({ resolve(specifier, context, next) {
	if (specifier === '@virune/compiler' || specifier.startsWith('@virune/compiler/')) compilerImports.push(specifier);
	return next(specifier, context);
} });
const { TypeScriptInteropProvider } = await import(${JSON.stringify(entry)});
const provider = new TypeScriptInteropProvider({ projectRoot: process.argv[1] });
provider.dispose();
console.log(JSON.stringify(compilerImports));
`;
	const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, root]);
	assert.deepEqual(JSON.parse(stdout), []);
});

test('the CLI, standalone adapter and compiler use the same generated-file planner', async () => {
	const source = await readFile(new URL('../../../compiler/src/project/generated-files.ts', import.meta.url), 'utf8');
	for (const name of ['js-interop', 'cli']) {
		const mirror = await readFile(new URL(`../../../${name}/src/generated-files.ts`, import.meta.url), 'utf8');
		assert.equal(mirror.slice(mirror.indexOf('\n') + 1), source, name);
	}
});

test('a standalone adapter build does not require any compiler implementation import', async () => {
	const root = await fixtureRoot();
	await writeFile(join(root, 'src/library.interop.ts'), 'export function invoke(value: string): string { return value }\n');
	const entry = new URL('../src/index.js', import.meta.url).href;
	const script = `
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
	if (specifier === '@virune/compiler' || specifier.startsWith('@virune/compiler/')) throw Error('unexpected compiler import: ' + specifier);
	return next(specifier, context);
} });
const { buildInteropAdapters } = await import(${JSON.stringify(entry)});
const result = await buildInteropAdapters({ projectRoot: process.argv[1], write: true });
console.log(JSON.stringify({ diagnostics: result.diagnostics, count: result.artifacts.length }));
`;
	const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, root]);
	assert.deepEqual(JSON.parse(stdout), { diagnostics: [], count: 1 });
	assert.match(await readFile(join(root, 'dist/library.interop.mjs'), 'utf8'), /export function invoke/u);
});
