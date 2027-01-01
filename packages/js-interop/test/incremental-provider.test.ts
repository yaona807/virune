import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { buildProject, IncrementalProjectBuilder } from '@virune/compiler/experimental';
import { CachedTypeScriptInteropProvider } from '../src/cached-provider.js';
import { TypeScriptInteropProvider } from '../src/index.js';
import { fixtureRoot } from './fixture.js';

const source = `import js { state } from "./library.js"
import { value } from "./pure.virune"

pub fn check() -> Int uses JavaScript {
	if state.flag {
		return value()
	}
	return 0
}
`;

async function project(): Promise<string> {
	const root = await fixtureRoot();
	await writeFile(join(root, 'virune.json'), JSON.stringify({
		languageVersion: '1.0', platform: 'node', entry: 'src/main.virune', sourceDir: 'src',
		outDir: 'dist', target: 'es2022', sourceMap: true, sourcesContent: true,
	}));
	await writeFile(join(root, 'src/main.virune'), source);
	await writeFile(join(root, 'src/pure.virune'), 'pub fn value() -> Int => 1\n');
	await writeFile(join(root, 'src/library.js'), 'export const state = { flag: true };\n');
	return root;
}

for (const Provider of [TypeScriptInteropProvider, CachedTypeScriptInteropProvider]) {
	test(`incremental builds respect replacement ${Provider.name} instances within a generation`, async t => {
		const root = await project();
		t.after(() => rm(root, { recursive: true, force: true }));
		const options = Provider === TypeScriptInteropProvider ? { projectRoot: root } : { projectRoot: root, generation: 7 };
		const builder = new IncrementalProjectBuilder();
		// The last replacement keeps the declaration text but still owns different type handles.
		for (const [index, flag] of ['boolean', 'string', 'boolean', 'boolean'].entries()) {
			await writeFile(join(root, 'src/library.d.ts'), `export declare const state: { flag: ${flag} };\n`);
			const provider = new Provider(options);
			const reference = new Provider(options);
			try {
				const incremental = await builder.build(root, { write: false, jsInteropProvider: provider });
				const fresh = await buildProject(root, { write: false, jsInteropProvider: reference });
				assert.deepEqual(fresh.diagnostics.map(d => d.code), flag === 'boolean' ? [] : ['L2043']);
				assert.deepEqual(incremental.diagnostics, fresh.diagnostics);
				assert.deepEqual(incremental.modules.map(m => m.output), fresh.modules.map(m => m.output));
				const state = incremental.modules.find(m => m.source.path === join(root, 'src/main.virune'))
					?.semantic?.interop.usages.find(usage => usage.kind === 'import');
				assert.ok(state);
				assert.equal(provider.getProperty(state.foreignType.ref, 'flag')?.display, flag);
				assert.equal(incremental.stats.checkedModules, index === 0 ? 2 : 1);
				assert.equal(incremental.stats.reusedParsedModules, index === 0 ? 0 : 2);
				assert.equal(incremental.stats.reusedCheckedModules, index === 0 ? 0 : 1);

				// A forwarding proxy must retain the provider's scope without reading a private field on the proxy.
				const repeat = await builder.build(root, { write: false, jsInteropProvider: new Proxy(provider, {}) });
				assert.equal(repeat.stats.reusedCheckedModules, 2);
				assert.deepEqual(repeat.diagnostics, fresh.diagnostics);

				if (index === 0) {
					// Refreshing imported locations keeps the JS handles from this
					// generation. The next provider still has to check them again.
					const imported = (build: typeof incremental) => build.modules.find(m => m.source.path === join(root, 'src/main.virune'))!
						.semantic!.globalScope.lookup('value')!;
					await writeFile(join(root, 'src/pure.virune'), '// 移動\r\npub fn value() -> Int => 1\n');
					const moved = await builder.build(root, { write: false, jsInteropProvider: provider });
					const current = await buildProject(root, { write: false, jsInteropProvider: reference });
					assert.equal(moved.stats.reusedCheckedModules, 1);
					assert.notDeepEqual(imported(moved), imported(incremental));
					assert.deepEqual(imported(moved), imported(current));
					assert.deepEqual(moved.diagnostics, current.diagnostics);
				}
			} finally {
				provider.dispose();
				reference.dispose();
			}
		}
	});
}

test('disposing and reusing a TypeScript provider invalidates its checked handles', async t => {
	const root = await project();
	t.after(() => rm(root, { recursive: true, force: true }));
	const provider = new TypeScriptInteropProvider({ projectRoot: root });
	t.after(() => provider.dispose());
	const builder = new IncrementalProjectBuilder();
	const options = { write: false, jsInteropProvider: provider };
	const declaration = join(root, 'src/library.d.ts');
	await writeFile(declaration, 'export declare const state: { flag: string };\n');
	const before = await builder.build(root, options);
	assert.deepEqual(before.diagnostics.map(d => d.code), ['L2043']);
	provider.dispose();
	await writeFile(declaration, 'export declare const state: { flag: boolean };\n');
	const after = await builder.build(root, options);
	assert.deepEqual(after.diagnostics, []);
	assert.equal(after.stats.reusedCheckedModules, 1);
	assert.equal(after.stats.reusedParsedModules, 2);
});

test('JSX validation is scoped even for a component with no JavaScript imports', async t => {
	const root = await project();
	t.after(() => rm(root, { recursive: true, force: true }));
	const pkg = join(root, 'node_modules/panel');
	await mkdir(pkg, { recursive: true });
	await writeFile(join(pkg, 'package.json'), JSON.stringify({
		name: 'panel', type: 'module',
		exports: { './jsx-runtime': { types: './jsx-runtime.d.ts', default: './jsx-runtime.js' } },
	}));
	await writeFile(join(pkg, 'jsx-runtime.js'), 'export function jsx() {}\n');
	await writeFile(join(root, 'tsconfig.json'), JSON.stringify({
		compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'panel' }, include: ['src/**/*'],
	}));
	await writeFile(join(root, 'src/main.virune'), 'component Page() uses JavaScript {\nreturn view {\npanel(tone: "warm")\n}\n}\n');
	const builder = new IncrementalProjectBuilder();
	for (const tone of ['warm', 'cold']) {
		const declaration = 'export namespace JSX { interface Element { readonly tag: string } interface IntrinsicElements { panel: { tone: "' + tone + '" } } }\n';
		await writeFile(join(pkg, 'jsx-runtime.d.ts'), declaration);
		const provider = new TypeScriptInteropProvider({ projectRoot: root });
		try {
			const result = await builder.build(root, { write: false, jsInteropProvider: provider });
			assert.deepEqual(result.diagnostics.map(d => d.code), tone === 'warm' ? [] : ['L4308']);
			assert.equal(result.modules[0]?.output !== undefined, tone === 'warm');
			assert.equal(result.stats.checkedModules, 1);
		} finally {
			provider.dispose();
		}
	}
});
