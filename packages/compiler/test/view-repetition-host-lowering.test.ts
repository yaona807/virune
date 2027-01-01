import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { JsInteropProvider } from '../src/interop/types.js';
import { buildProject, ProjectBuildCache } from '../src/project/project.js';

const config = JSON.stringify({
	languageVersion: '1.0',
	platform: 'browser',
	sourceDir: 'src',
	outDir: 'dist',
	entry: 'src/main.virune',
	target: 'es2022',
	sourceMap: true,
	sourcesContent: true,
});

const jsxValidationProvider: JsInteropProvider = {
	id: 'view-repetition-host-lowering-test',
	version: '1',
	generation: 1,
	resolveImport: () => { throw new Error('unexpected JavaScript import'); },
	getProperty: () => undefined,
	resolveCall: () => undefined,
	resolveConstruct: () => undefined,
	getAwaitedType: () => undefined,
	display: () => '<unused>',
	resolveJsxUsage: () => ({ accepted: true }),
};

const externalArrayProvider: JsInteropProvider = {
	...jsxValidationProvider,
	id: 'view-repetition-host-lowering-array-test',
	resolveImport(request) {
		return {
			type: {
				ref: { providerId: 'view-repetition-host-lowering-array-test', generation: 1, id: 'values-array' },
				display: 'ReadonlyArray<number>',
				category: 'array',
				origin: { moduleSpecifier: request.moduleSpecifier, exportName: request.importedName ?? 'values' },
			},
			runtime: { kind: 'named', importedName: request.importedName ?? 'values' },
			witness: {
				moduleSpecifier: request.moduleSpecifier,
				runtimeEntry: 'dist/library.js',
				runtimeFormat: 'esm',
				conditions: ['import', 'browser'],
				platform: request.platform,
				providerVersion: 'view-repetition-host-lowering-array-test-1',
			},
		};
	},
	resolveArrayElement: () => ({
		ref: { providerId: 'view-repetition-host-lowering-array-test', generation: 1, id: 'values-element' },
		display: 'number',
		category: 'primitive',
		primitive: 'number',
	}),
	display(ref) {
		if (ref.id === 'values-array') return 'ReadonlyArray<number>';
		if (ref.id === 'values-element') return 'number';
		return '<unused>';
	},
};

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
	await mkdir(resolve('.cache'), { recursive: true });
	const root = await mkdtemp(join(resolve('.cache'), 'view-repetition-host-lowering-'));
	try {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'virune.json'), config, 'utf8');
		await run(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function errors(result: Awaited<ReturnType<typeof buildProject>>) {
	return result.diagnostics.filter(item => item.severity === 'error');
}

function moduleOutput(result: Awaited<ReturnType<typeof buildProject>>, root: string, path = 'src/main.virune'): string | undefined {
	return result.modules.find(module => module.source.path === resolve(root, path))?.output?.code;
}

test('identity-free View repetition is rejected instead of falling back to structural emission', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/main.virune'), `component Page() uses JavaScript {
	return view {
		for item in [1, 2] {
			span() {
				{ item }
			}
		}
	}
}
`, 'utf8');
		const result = await buildProject(root, { write: false, jsInteropProvider: jsxValidationProvider });
		assert.ok(errors(result).some(item => item.code === 'L0002'));
		assert.equal(moduleOutput(result, root), undefined);
	});
});

test('dependency packages cannot provide the project-owned repetition Host locator', async () => {
	await withProject(async root => {
		await mkdir(join(root, 'node_modules/locator-package'), { recursive: true });
		await writeFile(join(root, 'node_modules/locator-package/package.json'), JSON.stringify({
			name: 'locator-package',
			version: '1.0.0',
			virune: './index.virune',
		}), 'utf8');
		await writeFile(join(root, 'node_modules/locator-package/index.virune'), '@repetitionHost("render", 1)\nextern js "./repetition-host.js" {}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), `import "locator-package"

component Page() uses JavaScript {
	return view {
		for item in [1, 2] by item {
			span() {
				{ item }
			}
		}
	}
}
`, 'utf8');
		const result = await buildProject(root, { write: false, jsInteropProvider: jsxValidationProvider });
		assert.ok(errors(result).some(item => item.code === 'L2135' && item.message.includes('requires exactly one project @repetitionHost locator')));
		assert.equal(moduleOutput(result, root), undefined);

		const cache = new ProjectBuildCache();
		const first = join(root, 'src/first.virune');
		const second = join(root, 'src/second.virune');
		const locator = '@repetitionHost("first", 1)\nextern js "./first.js" {}\n';
		await writeFile(second, locator);
		async function revision(additionalEntries: string[]) {
			const options = { write: false, jsInteropProvider: jsxValidationProvider, additionalEntries };
			const warm = await buildProject(root, { ...options, incrementalCache: cache });
			const clean = await buildProject(root, options);
			assert.deepEqual(warm.diagnostics, clean.diagnostics);
			assert.deepEqual(warm.modules.map(m => m.output), clean.modules.map(m => m.output));
			return warm;
		}
		await revision([]);
		assert.ok(errors(await revision([])).some(item => item.code === 'L2135'));
		await writeFile(first, locator);
		const ready = await revision([first]);
		assert.deepEqual(errors(ready), []);
		assert.ok(moduleOutput(ready, root)?.includes('$viruneRepetitionHostModule["first"]('));
		const ambiguous = await revision([first, second]);
		assert.ok(errors(ambiguous).some(item => item.code === 'L2135' && item.message.includes('ambiguous')));
		assert.equal(moduleOutput(ambiguous, root), undefined);
		const recovered = await revision([first]);
		assert.equal(recovered.stats.parsedModules, 0);
		assert.equal(moduleOutput(recovered, root), moduleOutput(ready, root));
		await writeFile(first, '// shifted\r\n' + locator);
		assert.equal(moduleOutput(await revision([first]), root), moduleOutput(ready, root));
		await writeFile(first, locator.replace('"first"', '"replacement"'));
		assert.ok(moduleOutput(await revision([first]), root)?.includes('$viruneRepetitionHostModule["replacement"]('));
		await writeFile(first, '');
		assert.ok(errors(await revision([first])).some(item => item.code === 'L2135'));
	});
});

test('Host ownership follows the current root even when a cached path shares its prefix', async () => {
	const root = resolve('virtual-project');
	const sibling = root + '-other';
	const locator = join(sibling, 'src/node_modules-local/host.virune');
	const files = new Map([[locator, '@repetitionHost("render", 1)\nextern js "./host.js" {}\n']]);
	for (const directory of [root, sibling]) {
		files.set(join(directory, 'virune.json'), config);
		files.set(join(directory, 'src/main.virune'), `component Page() uses JavaScript {
	return view {
		for item in [1, 2] by item {
			span() {
				{ item }
			}
		}
	}
}
`);
	}
	const host = { async readFile(path: string) {
		const text = files.get(path);
		assert.notEqual(text, undefined, path);
		return text!;
	} };
	const cache = new ProjectBuildCache();
	const options = { write: false, host, jsInteropProvider: jsxValidationProvider, additionalEntries: [locator] };
	// Visit the rejecting root first so its entry has the same file ID as in a clean build.
	for (const directory of [root, sibling, root]) {
		const warm = await buildProject(directory, { ...options, incrementalCache: cache });
		const clean = await buildProject(directory, options);
		assert.deepEqual(warm.diagnostics, clean.diagnostics);
		assert.deepEqual(warm.modules.map(m => m.output), clean.modules.map(m => m.output));
		if (directory === root) {
			assert.ok(errors(warm).some(item => item.code === 'L2135'));
			assert.equal(moduleOutput(warm, directory), undefined);
		} else {
			assert.deepEqual(errors(warm), []);
			assert.ok(moduleOutput(warm, directory)?.includes('$viruneRepetitionHostModule["render"]('));
		}
	}
});

test('identity-bearing View repetition fails closed without a project Host locator', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/main.virune'), `component Page() uses JavaScript {
	return view {
		for item in [1, 2] by item {
			span() {
				{ item }
			}
		}
	}
}
`, 'utf8');
		const result = await buildProject(root, { write: false, jsInteropProvider: jsxValidationProvider });
		assert.ok(errors(result).some(item => item.code === 'L2135' && item.message.includes('requires exactly one project @repetitionHost locator')));
		assert.equal(moduleOutput(result, root), undefined);
	});
});

test('ambiguous project Host locators keep identity repetition fail closed', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/first.virune'), '@repetitionHost("first", 1)\nextern js "./first-host.js" {}\n', 'utf8');
		await writeFile(join(root, 'src/second.virune'), '@repetitionHost("second", 1)\nextern js "./second-host.js" {}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), `import "./first.virune"
import "./second.virune"

component Page() uses JavaScript {
	return view {
		for item in [1, 2] by item {
			span() {
				{ item }
			}
		}
	}
}
`, 'utf8');
		const result = await buildProject(root, { write: false, jsInteropProvider: jsxValidationProvider });
		assert.ok(errors(result).some(item => item.code === 'L2135' && item.message.includes('ambiguous')));
		assert.equal(moduleOutput(result, root), undefined);
	});
});

test('identity repetition emits the uniform Host protocol with rebased locator provenance and current value reads', async () => {
	await withProject(async root => {
		await mkdir(join(root, 'src/infra'), { recursive: true });
		await writeFile(join(root, 'src/infra/locator.virune'), '@repetitionHost("render", 1)\nextern js "./repetition-host.js" {}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), `import "./infra/locator.virune"

component Page() uses JavaScript {
	return view {
		for item, index in [1, 2] by item {
			span() {
				{ item }
			}
			span() {
				{ index }
			}
		}
		for label in ["a", "b"] by label {
			span() {
				{ label }
			}
		}
	}
}
`, 'utf8');
		const result = await buildProject(root, { write: false, jsInteropProvider: jsxValidationProvider });
		assert.deepEqual(errors(result), []);
		const code = moduleOutput(result, root);
		assert.ok(code);
		assert.ok(code.includes('import * as $viruneRepetitionHostModule from "./infra/repetition-host.js";'));
		assert.ok(code.includes('$viruneRepetitionHostModule["render"]('));
		assert.match(code, /const \$viewSnapshotCtx\d+ = rootTaskContext\(\);/u);
		assert.match(code, /const \$viewBodyCtx\d+ = rootTaskContext\(\);/u);
		assert.match(code, /"i:" \+ \(item\)/u);
		assert.match(code, /"s:" \+ \(label\)/u);
		assert.match(code, /\.push\(\{ id: \$viewIdentity\d+, index: \$viewIndex\d+, value: item \}\);/u);
		const duplicateGuard = code.indexOf('.has($viewIdentity');
		const snapshotPush = code.indexOf('.push({ id: $viewIdentity');
		assert.ok(duplicateGuard >= 0);
		assert.ok(snapshotPush > duplicateGuard);
		assert.match(code, /\$viewReadValue\d+\(\)/u);
		assert.match(code, /\$viewReadIndex\d+\(\)/u);
		assert.match(code, /return <>/u);
	});
});

test('multiple View children remain one identity-owned Host body group', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/locator.virune'), '@repetitionHost("render", 1)\nextern js "./repetition-host.js" {}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), `import "./locator.virune"

component Page() uses JavaScript {
	return view {
		for item in [1] by item {
			span() {
				"first"
			}
			strong() {
				"second"
			}
		}
	}
}
`, 'utf8');
		const result = await buildProject(root, { write: false, jsInteropProvider: jsxValidationProvider });
		assert.deepEqual(errors(result), []);
		const code = moduleOutput(result, root);
		assert.ok(code);
		assert.equal((code.match(/\$viruneRepetitionHostModule\["render"\]\(/gu) ?? []).length, 1);
		assert.equal((code.match(/return <>/gu) ?? []).length, 1);
		assert.match(code, /return <><span>\{"first"\}<\/span><strong>\{"second"\}<\/strong><\/>;/u);
	});
});

test('Host snapshot preserves sparse External Array source-index traversal', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/locator.virune'), '@repetitionHost("render", 1)\nextern js "./repetition-host.js" {}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), `import "./locator.virune"
import js { values } from "./library.js"

component Page() uses JavaScript {
	return view {
		for value, index in values by index {
			"body"
		}
	}
}
`, 'utf8');
		const result = await buildProject(root, { write: false, jsInteropProvider: externalArrayProvider });
		assert.deepEqual(errors(result), []);
		const code = moduleOutput(result, root);
		assert.ok(code);
		assert.match(code, /if \(!Object\.prototype\.hasOwnProperty\.call\(\$viewSource\d+, \$viewIndex\d+\)\) continue;/u);
		assert.match(code, /const value = \$viewSource\d+\[\$viewIndex\d+\];/u);
		assert.match(code, /\.push\(\{ id: \$viewIdentity\d+, index: \$viewIndex\d+, value: value \}\);/u);
	});
});

test('nested identity repetition composes through the same Host and reads the outer current value lazily', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/locator.virune'), '@repetitionHost("render", 1)\nextern js "./repetition-host.js" {}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), `import "./locator.virune"

component Page() uses JavaScript {
	return view {
		for outer, outerIndex in [[1, 2]] by outerIndex {
			for inner in outer by inner {
				span() {
					{ inner }
				}
			}
		}
	}
}
`, 'utf8');
		const result = await buildProject(root, { write: false, jsInteropProvider: jsxValidationProvider });
		assert.deepEqual(errors(result), []);
		const code = moduleOutput(result, root);
		assert.ok(code);
		assert.equal((code.match(/\$viruneRepetitionHostModule\["render"\]\(/gu) ?? []).length, 2);
		assert.match(code, /const \$viewSource\d+ = \$viewReadValue\d+\(\);/u);
	});
});

test('changing only Host locator evidence invalidates cached identity repetition emission', async () => {
	await withProject(async root => {
		const locator = join(root, 'src/locator.virune');
		await writeFile(locator, '@repetitionHost("renderFirst", 1)\nextern js "./repetition-host.js" {}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), `import "./locator.virune"

component Page() uses JavaScript {
	return view {
		for item in [1, 2] by item {
			span() {
				{ item }
			}
		}
	}
}
`, 'utf8');
		const cache = new ProjectBuildCache();
		const first = await buildProject(root, { write: false, incrementalCache: cache, jsInteropProvider: jsxValidationProvider });
		assert.deepEqual(errors(first), []);
		const firstCode = moduleOutput(first, root);
		assert.ok(firstCode?.includes('$viruneRepetitionHostModule["renderFirst"]('));
		const main = join(root, 'src/main.virune');
		const parsed = cache.get(main)?.parsed;
		assert.ok(parsed);

		await writeFile(locator, '@repetitionHost("renderSecond", 1)\nextern js "./repetition-host.js" {}\n', 'utf8');
		const second = await buildProject(root, { write: false, incrementalCache: cache, jsInteropProvider: jsxValidationProvider });
		assert.deepEqual(errors(second), []);
		const secondCode = moduleOutput(second, root);
		assert.ok(secondCode?.includes('$viruneRepetitionHostModule["renderSecond"]('));
		assert.ok(!secondCode?.includes('["renderFirst"]('));
		assert.equal(cache.get(main)?.parsed, parsed);
		assert.equal(second.stats.reusedParsedModules, 1);
		assert.equal(second.stats.reusedEmittedModules, 0);
	});
});

test('incremental repetition sites follow the current parse through edits, rejection and invalidation', async () => {
	await withProject(async root => {
		const main = join(root, 'src/main.virune');
		const locator = join(root, 'src/locator.virune');
		const present = '@repetitionHost("render", 1)\nextern js "./repetition-host.js" {}\n';
		const repeated = `import "./locator.virune"
component Page() uses JavaScript {
	return view {
		for item in [1, 2] by item {
			span() {
				{ item }
			}
		}
	}
}
`;
		const plain = 'import "./locator.virune"\npub fn value() -> Int => 1\n';
		const cache = new ProjectBuildCache();
		const options = { write: false, jsInteropProvider: jsxValidationProvider };
		async function revision(source: string, host: string) {
			await writeFile(main, source);
			await writeFile(locator, host);
			const result = await buildProject(root, { ...options, incrementalCache: cache });
			const fresh = await buildProject(root, options);
			assert.deepEqual(result.diagnostics, fresh.diagnostics);
			assert.deepEqual(result.modules.map(m => m.output), fresh.modules.map(m => m.output));
			const parsed = cache.get(main)?.parsed;
			assert.ok(parsed);
			return { parsed, result };
		}

		const first = await revision(plain, present);
		const changed = await revision(repeated, present);
		assert.ok(moduleOutput(changed.result, root)?.includes('$viruneRepetitionHostModule'));
		const missing = await revision(repeated, '');
		assert.equal(missing.parsed, changed.parsed);
		assert.ok(errors(missing.result).some(item => item.code === 'L2135'));
		const shifted = await revision('// 🎲\r\n' + repeated, '');
		assert.notEqual(shifted.parsed, changed.parsed);
		const repaired = await revision(repeated, present);
		assert.deepEqual(errors(repaired.result), []);
		cache.invalidate(main);
		const invalidated = await revision(repeated, present);
		assert.notEqual(invalidated.parsed, repaired.parsed);
		const restored = await revision(plain, present);
		assert.equal(moduleOutput(restored.result, root), moduleOutput(first.result, root));
	});
});

test('incremental repetition hosts distinguish editor strings that encode to the same UTF-8 bytes', async () => {
	const root = resolve('virtual-repetition-host-editor');
	const main = join(root, 'src/main.virune');
	const locator = join(root, 'src/locator.virune');
	const sources = new Map([
		[join(root, 'virune.json'), config],
		[main, `import "./locator.virune"
component Page() uses JavaScript {
	return view {
		for item in [1, 2] by item {
			span() {
				{ item }
			}
		}
	}
}
`],
	]);
	const host = { async readFile(path: string) {
		const text = sources.get(path);
		if (text === undefined) throw new Error('Missing virtual source ' + path);
		return text;
	} };
	const options = { write: false, host, jsInteropProvider: jsxValidationProvider };
	for (const field of ['export', 'module']) {
		const cache = new ProjectBuildCache();
		let previous: string | undefined;
		for (const value of ['\uFFFD', '\uD83C', '\uDFB2', '\uDFB2', '🎲', '\uFFFD']) {
			const name = field === 'export' ? value : 'render';
			const specifier = field === 'module' ? `./repetition-${value}.js` : './repetition-host.js';
			sources.set(locator, `@repetitionHost("${name}", 1)\nextern js "${specifier}" {}\n`);
			const warm = await buildProject(root, { ...options, incrementalCache: cache });
			const fresh = await buildProject(root, options);
			assert.deepEqual(errors(fresh), []);
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			const code = moduleOutput(fresh, root);
			assert.ok(code?.includes(`$viruneRepetitionHostModule[${JSON.stringify(name)}](`));
			assert.ok(code?.includes(`from ${JSON.stringify(specifier)};`));
			assert.deepEqual(warm.modules.map(module => module.output), fresh.modules.map(module => module.output));
			assert.equal(warm.stats.reusedParsedModules, previous === undefined ? 0 : previous === value ? 2 : 1);
			assert.equal(warm.stats.reusedCheckedModules, previous === value ? 2 : 0);
			previous = value;
		}
	}
});
