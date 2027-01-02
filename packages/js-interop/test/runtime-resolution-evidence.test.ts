import assert from 'node:assert/strict';
import { link, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { planInteropFiles } from '../src/interop-files.js';
import { TypeScriptInteropProvider } from '../src/index.js';
import { fixtureRoot } from './fixture.js';

test('Node resolves JavaScript re-exports from a file link at the loaded module location', { skip: process.platform === 'win32' }, async () => {
	const root = await realpath(await fixtureRoot());
	await mkdir(join(root, 'lib'));
	await writeFile(join(root, 'lib/value.mjs'), 'export { read } from "./helper.mjs"\n');
	await writeFile(join(root, 'lib/helper.mjs'), 'export function read() { return "physical" }\n');
	await writeFile(join(root, 'src/helper.mjs'), 'export function read() { return 17 }\n');
	await symlink('../lib/value.mjs', join(root, 'src/alias.mjs'));
	await link(join(root, 'lib/value.mjs'), join(root, 'src/second.mjs'));
	await writeFile(join(root, 'src/api.mjs'), 'export { read } from "./alias.mjs"\n');
	await symlink('../lib/value.mjs', join(root, 'src/typed.mjs'));
	await writeFile(join(root, 'src/typed.d.mts'), 'export declare function read(): "physical";\n');
	const provider = new TypeScriptInteropProvider({ projectRoot: root });
	try {
		for (const [name, entry, declaration, value, type] of [
			['alias.mjs', 'lib/value.mjs', 'lib/value.mjs', 'physical', 'string'],
			['second.mjs', 'src/second.mjs', 'src/second.mjs', 17, 'number'],
			['api.mjs', 'src/api.mjs', 'src/api.mjs', 'physical', 'string'],
			['typed.mjs', 'lib/value.mjs', 'src/typed.d.mts', 'physical', '"physical"'],
		] as const) {
			const result = provider.resolveImport({
				containingFile: join(root, 'src/main.virune'),
				moduleSpecifier: './' + name,
				kind: 'named',
				importedName: 'read',
				platform: 'node',
			});
			const actual = await import(pathToFileURL(join(root, 'src', name)).href) as { read(): unknown };
			assert.equal(actual.read(), value);
			assert.equal(result.type?.display, '() => ' + type);
			assert.equal(result.type?.navigation?.declarationPath, join(root, declaration));
			assert.equal(result.witness.runtimeEntry, entry);
			assert.equal(result.witness.declarationEntry, declaration);
		}
	} finally {
		provider.dispose();
	}
});

test('a bare JavaScript entry follows the current Node loader before TypeScript canonicalizes it', { skip: process.platform === 'win32' }, async () => {
	const root = await realpath(await fixtureRoot());
	const pkg = join(root, 'node_modules/linked-entry');
	await mkdir(pkg, { recursive: true });
	await mkdir(join(root, 'paths'));
	await mkdir(join(root, 'real/deep'), { recursive: true });
	await writeFile(join(pkg, 'package.json'), '{"name":"linked-entry","version":"1.0.0","exports":"./entry.mjs"}\n');
	await writeFile(join(root, 'paths/worker.mjs'), 'export function read() { return "logical" }\n');
	await writeFile(join(root, 'real/worker.mjs'), 'export function read() { return 42 }\n');
	await symlink('../real/deep', join(root, 'paths/jump'), 'dir');
	await symlink('../../paths/jump/../worker.mjs', join(pkg, 'entry.mjs'));
	const main = join(root, 'src/main.mjs');
	await writeFile(main, 'export { read } from "linked-entry"\nexport const url = import.meta.resolve("linked-entry")\n');
	const actual = await import(pathToFileURL(main).href) as { read(): unknown; url: string };
	const provider = new TypeScriptInteropProvider({ projectRoot: root });
	try {
		const { type, witness } = provider.resolveImport({
			containingFile: join(root, 'src/main.virune'), moduleSpecifier: 'linked-entry',
			kind: 'named', importedName: 'read', platform: 'node',
		});
		assert.equal(type?.display, '() => ' + typeof actual.read());
		assert.equal(type?.navigation?.declarationPath, fileURLToPath(actual.url));
		assert.equal(witness.runtimeFormat, 'esm');
		// The target is outside the package. It cannot attest to a local entry.
		assert.equal(witness.runtimeEntry, undefined);
	} finally {
		provider.dispose();
	}
});

test('a linked workspace package keeps package-relative runtime evidence', { skip: process.platform === 'win32' }, async () => {
	const root = await realpath(await fixtureRoot());
	const pkg = join(root, 'packages/demo');
	const name = 'demo-local-workspace';
	await mkdir(join(root, 'node_modules'));
	await mkdir(pkg, { recursive: true });
	await writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', exports: './index.mjs' }));
	await writeFile(join(pkg, 'index.mjs'), 'export function read() { return "physical" }\n');
	await symlink('../packages/demo', join(root, 'node_modules', name), 'dir');
	const main = join(root, 'src/main.mjs');
	await writeFile(main, 'export { read } from "demo-local-workspace"\n');
	const actual = await import(pathToFileURL(main).href) as { read(): string };
	assert.equal(actual.read(), 'physical');
	const provider = new TypeScriptInteropProvider({ projectRoot: root });
	try {
		const { type, witness } = provider.resolveImport({
			containingFile: join(root, 'src/main.virune'), moduleSpecifier: name,
			kind: 'named', importedName: 'read', platform: 'node',
		});
		assert.equal(type?.display, '() => string');
		assert.equal(type?.navigation?.declarationPath, join(pkg, 'index.mjs'));
		assert.equal(witness.packageName, name);
		assert.equal(witness.packageVersion, '1.0.0');
		assert.equal(witness.declarationEntry, 'index.mjs');
		assert.equal(witness.runtimeEntry, 'index.mjs');
		assert.equal(witness.runtimeFormat, 'esm');
		assert.ok(witness.packageJsonHash);
		assert.equal(witness.packageJsonHash, witness.declarationPackageJsonHash);
	} finally {
		provider.dispose();
	}
});

test('planned runtime assets have the same type and module evidence as the copied files', async () => {
	const root = await fixtureRoot();
	await mkdir(join(root, 'src/lib'));
	await writeFile(join(root, 'src/lib/package.json'), '{"type":"commonjs"}\n');
	await writeFile(join(root, 'src/lib/value.js'), 'export const value = 42\n');
	const request = {
		containingFile: join(root, 'src/main.virune'),
		moduleSpecifier: '../build/lib/value.js',
		kind: 'named' as const,
		importedName: 'value',
		platform: 'node' as const,
	};
	const plan = await planInteropFiles({ projectRoot: root, outDir: 'build' });
	const planned = new TypeScriptInteropProvider(plan.providerOptions).resolveImport(request);
	assert.equal(planned.witness.runtimeFormat, 'esm');
	assert.equal(planned.witness.runtimeEntry, 'build/lib/value.js');
	assert.ok(planned.witness.declarationGraphHash);
	assert.equal(planned.type?.display, '42');
	assert.ok(planned.type.navigation?.declarationPath);
	assert.throws(() => new TypeScriptInteropProvider({ projectRoot: root }).resolveImport(request), /Cannot find module/u);

	await plan.copyRuntimeAssets();
	const copied = new TypeScriptInteropProvider({ projectRoot: root }).resolveImport(request);
	assert.deepEqual(planned.witness, copied.witness);
	assert.equal(planned.type?.display, copied.type?.display);
	assert.equal(planned.type?.navigation?.declarationPath, copied.type?.navigation?.declarationPath);
});

test('runtime package evidence hashes the nearest package scope that determines format', async () => {
	const root = await fixtureRoot();
	const packageRoot = join(root, 'node_modules', 'nested-evidence-runtime');
	const runtimeRoot = join(packageRoot, 'sub');
	await mkdir(runtimeRoot, { recursive: true });
	await writeFile(join(packageRoot, 'package.json'), `${JSON.stringify({
		name: 'nested-evidence-runtime',
		version: '1.0.0',
		exports: {
			'.': {
				types: './index.d.ts',
				default: './sub/runtime.js',
			},
		},
	}, null, 2)}\n`, 'utf8');
	await writeFile(join(packageRoot, 'index.d.ts'), 'declare const value: string;\nexport default value;\n', 'utf8');
	await writeFile(join(runtimeRoot, 'runtime.js'), 'module.exports = "value";\n', 'utf8');
	const nestedPackageJson = join(runtimeRoot, 'package.json');
	await writeFile(nestedPackageJson, '{"type":"module"}\n', 'utf8');

	const request = {
		containingFile: join(root, 'src/main.virune'),
		moduleSpecifier: 'nested-evidence-runtime',
		kind: 'default' as const,
		platform: 'node' as const,
	};
	const moduleWitness = new TypeScriptInteropProvider({ projectRoot: root }).resolveImport(request).witness;
	assert.equal(moduleWitness.packageName, 'nested-evidence-runtime');
	assert.equal(moduleWitness.packageVersion, '1.0.0');
	assert.equal(moduleWitness.runtimeEntry, 'sub/runtime.js');
	assert.equal(moduleWitness.runtimeFormat, 'esm');
	assert.ok(moduleWitness.packageJsonHash);

	await writeFile(nestedPackageJson, '{"type":"commonjs"}\n', 'utf8');
	const commonJsWitness = new TypeScriptInteropProvider({ projectRoot: root }).resolveImport(request).witness;
	assert.equal(commonJsWitness.packageName, 'nested-evidence-runtime');
	assert.equal(commonJsWitness.packageVersion, '1.0.0');
	assert.equal(commonJsWitness.runtimeEntry, 'sub/runtime.js');
	assert.equal(commonJsWitness.runtimeFormat, 'commonjs');
	assert.ok(commonJsWitness.packageJsonHash);
	assert.notEqual(commonJsWitness.packageJsonHash, moduleWitness.packageJsonHash);
});

test('planned asset destination comparisons respect the host path casing rules', async () => {
	const root = await fixtureRoot();
	await writeFile(join(root, 'src/main.js'), 'export const value = 1\n');
	const plan = await planInteropFiles({ projectRoot: root, outDir: 'dist' });
	assert.ok(plan.outputConflict(join(root, 'dist/main.js')));
	if (process.platform === 'win32') assert.ok(plan.outputConflict(join(root, 'dist/MAIN.js')));
	else assert.equal(plan.outputConflict(join(root, 'dist/MAIN.js')), undefined);
});
