import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildProject } from '../src/project/project.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const mvpRoot = join(repositoryRoot, 'selfhost', 'mvp');
const temporaryRoot = join(repositoryRoot, '.test-tmp');

type ViruneResult<T> = { readonly $tag: 'Ok' | 'Err'; readonly $values: readonly [T] };
type ParseResult = {
	readonly accepted: boolean;
	readonly root: number;
	readonly nodes: readonly unknown[];
	readonly diagnostics: readonly unknown[];
};
type ParserApi = {
	readonly compileProjectMvp: (request: string) => ViruneResult<string>;
	readonly parseFrontendContract: (source: string) => ViruneResult<string>;
};
type LinkerApi = {
	readonly linkProjectJson: (request: string) => ViruneResult<string>;
};
type LinkResult = {
	readonly accepted: boolean;
	readonly dependencies: readonly {
		readonly modulePath: string;
		readonly sourceKind: string;
		readonly specifier: string;
		readonly resolvedPath: string | null;
		readonly typeOnly: boolean;
		readonly public: boolean;
	}[];
	readonly exportedSymbols: readonly {
		readonly modulePath: string;
		readonly name: string;
		readonly declarationKind: string;
	}[];
	readonly reachableModules: readonly string[];
	readonly unreachableModules: readonly string[];
	readonly diagnostics: readonly { readonly code: string; readonly modulePath: string | null; readonly specifier: string | null }[];
};

test('project linker extracts imports and public declarations from parser AST', async () => {
	const loaded = await loadLinker();
	try {
		const helper = 'pub fn value() -> Int {\n\treturn 1\n}\n';
		const main = [
			'import { value } from "./helper.virune"',
			'pub fn main() -> Int {',
			'\treturn value()',
			'}',
			'',
		].join('\n');
		const result = link(loaded, 'src/main.virune', [
			{ path: 'src/helper.virune', source: helper, parse: parse(loaded.parser, helper) },
			{ path: 'src/main.virune', source: main, parse: parse(loaded.parser, main) },
		]);
		assert.equal(result.accepted, true);
		assert.deepEqual(result.diagnostics, []);
		assert.deepEqual(result.dependencies, [{
			modulePath: 'src/main.virune',
			sourceKind: 'virune',
			specifier: './helper.virune',
			resolvedPath: 'src/helper.virune',
			typeOnly: false,
			public: false,
		}]);
		assert.deepEqual(result.exportedSymbols, [
			{ modulePath: 'src/helper.virune', name: 'value', declarationKind: 'FunctionDeclaration' },
			{ modulePath: 'src/main.virune', name: 'main', declarationKind: 'FunctionDeclaration' },
		]);
		assert.deepEqual(result.reachableModules, ['src/helper.virune', 'src/main.virune']);
		assert.deepEqual(result.unreachableModules, []);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('typed project linking agrees with standalone JSON on imports, declaration offsets and missing modules', async () => {
	const loaded = await loadLinker();
	try {
		const entryPath = 'src/main.virune';
		const helper = { path: 'src/helper.virune', text: '// 😀\nfn hidden() -> Int => 1\npub fn value() -> Int => hidden()\n' };
		const main = { path: entryPath, text: 'import { value } from "./helper.virune"\npub fn main() -> Int => value()\n' };
		for (const sources of [[helper, main], [main]]) {
			const standalone = link(loaded, entryPath, sources.map(({ path, text }) => ({
				path, source: text, parse: parse(loaded.parser, text),
			})));
			const reply = loaded.parser.compileProjectMvp(JSON.stringify({
				contractVersion: '1', languageVersion: '1.0', platform: 'node', entryPath, sources,
				emit: { target: 'es2022', sourceMap: false, sourcesContent: true },
			}));
			assert.equal(reply.$tag, 'Ok');
			const integrated = JSON.parse(reply.$values[0]) as Pick<LinkResult, 'accepted' | 'dependencies' | 'exportedSymbols' | 'diagnostics'>;
			assert.equal(integrated.accepted, sources.length === 2);
			assert.equal(integrated.accepted, standalone.accepted);
			assert.deepEqual(integrated.dependencies, standalone.dependencies);
			assert.deepEqual(integrated.exportedSymbols, standalone.exportedSymbols);
			assert.deepEqual(integrated.diagnostics.map(d => d.code), standalone.diagnostics.map(d => d.code));
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('project linker canonicalizes metadata and reachability independently of module order', async () => {
	const loaded = await loadLinker();
	try {
		const a = 'pub fn beta() -> Int {\n\treturn 1\n}\n';
		const z = [
			'pub fn zebra() -> Int {',
			'\treturn 2',
			'}',
			'',
			'pub fn alpha() -> Int {',
			'\treturn 3',
			'}',
			'',
		].join('\n');
		const main = [
			'import { zebra } from "./z.virune"',
			'import { beta } from "./a.virune"',
			'pub fn main() -> Int {',
			'\treturn 0',
			'}',
			'',
		].join('\n');
		const unused = 'pub fn unused() -> Int {\n\treturn 4\n}\n';
		const modules = [
			{ path: 'src/z.virune', source: z, parse: parse(loaded.parser, z) },
			{ path: 'src/unused.virune', source: unused, parse: parse(loaded.parser, unused) },
			{ path: 'src/main.virune', source: main, parse: parse(loaded.parser, main) },
			{ path: 'src/a.virune', source: a, parse: parse(loaded.parser, a) },
		];
		const first = link(loaded, 'src/main.virune', modules);
		const second = link(loaded, 'src/main.virune', [...modules].reverse());
		const expectedDependencies = [
			{
				modulePath: 'src/main.virune',
				sourceKind: 'virune',
				specifier: './a.virune',
				resolvedPath: 'src/a.virune',
				typeOnly: false,
				public: false,
			},
			{
				modulePath: 'src/main.virune',
				sourceKind: 'virune',
				specifier: './z.virune',
				resolvedPath: 'src/z.virune',
				typeOnly: false,
				public: false,
			},
		];
		const expectedExports = [
			{ modulePath: 'src/a.virune', name: 'beta', declarationKind: 'FunctionDeclaration' },
			{ modulePath: 'src/main.virune', name: 'main', declarationKind: 'FunctionDeclaration' },
			{ modulePath: 'src/unused.virune', name: 'unused', declarationKind: 'FunctionDeclaration' },
			{ modulePath: 'src/z.virune', name: 'alpha', declarationKind: 'FunctionDeclaration' },
			{ modulePath: 'src/z.virune', name: 'zebra', declarationKind: 'FunctionDeclaration' },
		];
		assert.equal(first.accepted, true);
		assert.equal(second.accepted, true);
		assert.deepEqual(first, second);
		assert.deepEqual(first.diagnostics, []);
		assert.deepEqual(first.dependencies, expectedDependencies);
		assert.deepEqual(first.exportedSymbols, expectedExports);
		assert.deepEqual(first.reachableModules, ['src/a.virune', 'src/main.virune', 'src/z.virune']);
		assert.deepEqual(first.unreachableModules, ['src/unused.virune']);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('project linker keeps stable canonical order for ordered, reversed and interleaved inputs', async () => {
	const loaded = await loadLinker();
	try {
		const names = Array.from({ length: 33 }, (_, i) => 'f' + String(i).padStart(2, '0'));
		const modulePath = (name: string) => 'src/' + (name.endsWith('0') ? '深🦊/' : 'a/') + name + '.virune';
		const specifier = (name: string) => './' + modulePath(name).slice(4);
		const modules = names.map(name => {
			const source = `// 🍑\npub fn ${name}() -> Int => 1\n`;
			return { path: modulePath(name), source, parse: parse(loaded.parser, source) };
		});
		const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
		const path = 'src/main.virune';
		const orderedNames = [...names].sort((a, b) => compare(specifier(a), specifier(b)));
		const expectedExports = [
			...names.map(name => ({ modulePath: modulePath(name), name, declarationKind: 'FunctionDeclaration' })),
			...names.map(name => ({ modulePath: path, name: 'use' + name, declarationKind: 'FunctionDeclaration' })),
		].sort((a, b) => compare(a.modulePath, b.modulePath) || compare(a.name, b.name));
		for (const order of [orderedNames, [...orderedNames].reverse(), names.map((_, i) => names[(i * 7) % names.length]!)]) {
			const imports = order.map(name => `import { ${name} } from "${specifier(name)}"\n`);
			imports.splice(imports.findIndex(line => line.includes('f10')), 0, `import { f10 as again } from "${specifier('f10')}"\n`);
			const source = imports.join('') + order.map(name => `pub fn use${name}() -> Int => ${name}()\n`).join('');
			const entry = { path, source, parse: parse(loaded.parser, source) };
			const input = [entry, ...modules];
			if (order === orderedNames) input.sort((a, b) => compare(a.path, b.path));
			else input.reverse();
			const before = JSON.stringify(input);
			const result = link(loaded, path, input);
			assert.equal(JSON.stringify(input), before);
			assert.equal(result.accepted, true);
			assert.deepEqual(result.diagnostics, []);
			assert.deepEqual(result.dependencies.map(edge => edge.specifier), orderedNames.map(specifier));
			assert.deepEqual(result.exportedSymbols, expectedExports);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('project linker reports cycles and missing targets once per dependency edge', async () => {
	const loaded = await loadLinker();
	try {
		const a = [
			'import { b } from "./b.virune"',
			'import { b } from "./b.virune"',
			'pub fn a() -> Int {',
			'\treturn b()',
			'}',
			'',
		].join('\n');
		const b = [
			'import { a } from "./a.virune"',
			'import { missing } from "./missing.virune"',
			'pub fn b() -> Int {',
			'\treturn a()',
			'}',
			'',
		].join('\n');
		const modules = [
			{ path: 'src/a.virune', source: a, parse: parse(loaded.parser, a) },
			{ path: 'src/b.virune', source: b, parse: parse(loaded.parser, b) },
		];
		const first = link(loaded, 'src/a.virune', modules);
		const second = link(loaded, 'src/a.virune', [...modules].reverse());
		assert.equal(first.accepted, false);
		assert.equal(second.accepted, false);
		assert.deepEqual(first, second);
		assert.deepEqual(first.dependencies.map(edge => [edge.modulePath, edge.specifier]), [
			['src/a.virune', './b.virune'], ['src/b.virune', './a.virune'], ['src/b.virune', './missing.virune'],
		]);
		assert.deepEqual(first.diagnostics.map(item => item.code), [
			'SHP2105',
			'SHP2105',
			'SHP2104',
		]);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('project linker distinguishes a shared descendant from an edge that closes a cycle', async () => {
	const loaded = await loadLinker();
	try {
		const linkedModule = (name: string, imports: readonly string[]) => {
			const source = [
				...imports.map(item => `import { ${item} } from "./${item}.virune"`),
				`pub fn ${name}() -> Int => 0`,
				'',
			].join('\n');
			return { path: `src/${name}.virune`, source, parse: parse(loaded.parser, source) };
		};
		const entry = linkedModule('main', ['a', 'b']);
		const a = linkedModule('a', ['shared']);
		const b = linkedModule('b', ['shared']);
		const diamond = link(loaded, entry.path, [entry, a, b, linkedModule('shared', [])]);
		assert.equal(diamond.accepted, true);
		assert.deepEqual(diamond.diagnostics, []);
		assert.deepEqual(diamond.reachableModules, ['src/a.virune', 'src/b.virune', 'src/main.virune', 'src/shared.virune']);

		const modules = [entry, a, b, linkedModule('shared', ['missing', 'a'])];
		const cycle = link(loaded, entry.path, modules);
		assert.equal(cycle.accepted, false);
		assert.deepEqual(cycle, link(loaded, entry.path, [...modules].reverse()));
		assert.deepEqual(cycle.reachableModules, diamond.reachableModules);
		assert.deepEqual(cycle.diagnostics.map(({ code, modulePath, specifier }) => [code, modulePath, specifier]), [
			['SHP2105', 'src/a.virune', './shared.virune'],
			['SHP2105', 'src/shared.virune', './a.virune'],
			['SHP2104', 'src/shared.virune', './missing.virune'],
		]);

		// Every edge in a component needs a diagnostic, including chords.
		// The one-way edges into other components must stay out of that set.
		const components = [
			linkedModule('main', ['a']),
			linkedModule('a', ['b', 'c']),
			linkedModule('b', ['c']),
			linkedModule('c', ['a', 'leaf']),
			linkedModule('leaf', []),
			linkedModule('x', ['y', 'leaf']),
			linkedModule('y', ['x', 'y']),
		];
		const disconnected = link(loaded, entry.path, components);
		assert.deepEqual(disconnected, link(loaded, entry.path, [...components].reverse()));
		assert.deepEqual(disconnected.reachableModules, [
			'src/a.virune', 'src/b.virune', 'src/c.virune', 'src/leaf.virune', 'src/main.virune',
		]);
		assert.deepEqual(disconnected.unreachableModules, ['src/x.virune', 'src/y.virune']);
		assert.deepEqual(disconnected.diagnostics.map(({ code, modulePath, specifier }) => [code, modulePath, specifier]), [
			['SHP2105', 'src/a.virune', './b.virune'],
			['SHP2105', 'src/a.virune', './c.virune'],
			['SHP2105', 'src/b.virune', './c.virune'],
			['SHP2105', 'src/c.virune', './a.virune'],
			['SHP2105', 'src/x.virune', './y.virune'],
			['SHP2105', 'src/y.virune', './x.virune'],
			['SHP2103', 'src/y.virune', './y.virune'],
		]);
		const missing = link(loaded, 'src/missing.virune', components);
		assert.deepEqual(missing.reachableModules, []);
		assert.deepEqual(missing.unreachableModules, components.map(item => item.path).sort());
		assert.equal(missing.diagnostics[0]?.code, 'SHP2101');
		assert.deepEqual(missing.diagnostics.slice(1), disconnected.diagnostics);
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('project linker resolves only existing targets while distinguishing missing and invalid paths', async () => {
	const loaded = await loadLinker();
	try {
		const path = 'src/main.virune';
		const source = [
			'import { helper } from "./helper.virune"',
			'import { own } from "./main.virune"',
			'import { outside } from "../../outside.virune"',
			'pub fn main() -> Int => helper()',
			'',
		].join('\n');
		const main = { path, source, parse: parse(loaded.parser, source) };
		const helper = 'pub fn helper() -> Int => 42\n';
		const noHelper = link(loaded, path, [main]);
		assert.deepEqual(noHelper.diagnostics.map(item => item.code), ['SHP2106', 'SHP2104', 'SHP2103']);
		assert.deepEqual(noHelper.dependencies.map(item => item.resolvedPath), [null, null, path]);
		assert.deepEqual(noHelper.reachableModules, [path]);

		const withHelper = link(loaded, path, [main, {
			path: 'src/helper.virune', source: helper, parse: parse(loaded.parser, helper),
		}]);
		assert.deepEqual(withHelper.diagnostics.map(item => item.code), ['SHP2106', 'SHP2103']);
		assert.deepEqual(withHelper.dependencies.map(item => item.resolvedPath), [null, 'src/helper.virune', path]);
		assert.deepEqual(withHelper.reachableModules, ['src/helper.virune', path]);
		const folder = 'src/🦊/' + '深'.repeat(128);
		const entry = folder + '/main.virune';
		const target = folder + '/nested/.hidden/helper.virune';
		const nested = 'import { helper } from "./nested/././.hidden/./helper.virune"\npub fn main() -> Int => helper()\n';
		const resolved = link(loaded, entry, [
			{ path: entry, source: nested, parse: parse(loaded.parser, nested) },
			{ path: target, source: helper, parse: parse(loaded.parser, helper) },
		]);
		assert.deepEqual(resolved.diagnostics, []);
		assert.deepEqual(resolved.dependencies.map(item => item.resolvedPath), [target]);

		for (const name of ['.hidden', '..hidden', '...']) {
			const partial = folder + '/a/b/main.virune';
			const provider = folder + '/' + name + '/helper.virune';
			const text = `import { helper } from "../../${name}/helper.virune"\npub fn main() -> Int => helper()\n`;
			const linked = link(loaded, partial, [
				{ path: partial, source: text, parse: parse(loaded.parser, text) },
				{ path: provider, source: helper, parse: parse(loaded.parser, helper) },
			]);
			assert.deepEqual(linked.diagnostics, []);
			assert.deepEqual(linked.dependencies.map(item => item.resolvedPath), [provider]);
		}

		const depth = 64;
		const deep = '🦊/'.repeat(depth) + 'main.virune';
		for (const extra of [0, 1]) {
			const relative = './' + '../'.repeat(depth + extra) + 'helper.virune';
			const text = `import { helper } from "${relative}"\npub fn main() -> Int => helper()\n`;
			const linked = link(loaded, deep, [
				{ path: deep, source: text, parse: parse(loaded.parser, text) },
				{ path: 'helper.virune', source: helper, parse: parse(loaded.parser, helper) },
			]);
			assert.deepEqual(linked.dependencies.map(item => item.resolvedPath), [extra ? null : 'helper.virune']);
			assert.deepEqual(linked.diagnostics.map(item => item.code), extra ? ['SHP2106'] : []);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

test('export prefixes preserve code-point offsets, separators, and invalid span handling', async () => {
	const loaded = await loadLinker();
	try {
		const source = [
			'// Non-BMP until the declarations: 🐈',
			'fn privateValue() -> Int {',
			'\treturn 1',
			'}',
			'pub fn spaced() -> Int {',
			'\treturn 2',
			'}',
			'pub\tfn tabbed() -> Int {',
			'\treturn 3',
			'}',
			'',
		].join('\r\n');
		const path = 'src/main.virune';
		const parsed = parse(loaded.parser, source);
		const exported = (parseResult: ParseResult) =>
			link(loaded, path, [{ path, source, parse: parseResult }]).exportedSymbols.map(item => item.name);
		assert.deepEqual(exported(parsed), ['spaced', 'tabbed']);
		type Position = { readonly offset: number };
		type Node = { readonly kind: string; readonly text: string; readonly span: { readonly start: Position; readonly end: Position } };
		const nodes = parsed.nodes as readonly Node[];
		const spaced = nodes.find(node => node.kind === 'FunctionDeclaration' && node.text === 'spaced');
		assert.ok(spaced);
		for (const [start, end] of [
			[spaced.span.start.offset, spaced.span.start.offset + 3],
			[spaced.span.start.offset, [...source].length + 1],
			[spaced.span.start.offset, spaced.span.start.offset - 1],
			[-1, spaced.span.end.offset],
		] as const) {
			const revised: readonly Node[] = nodes.map((node): Node => node !== spaced ? node : {
				...node,
				span: { start: { ...node.span.start, offset: start }, end: { ...node.span.end, offset: end } },
			});
			assert.deepEqual(exported({ ...parsed, nodes: revised }), ['tabbed']);
		}
	} finally {
		await rm(loaded.root, { recursive: true, force: true });
	}
});

function parse(module: ParserApi, source: string): ParseResult {
	const encoded = module.parseFrontendContract(source);
	assert.equal(encoded.$tag, 'Ok');
	const result = JSON.parse(encoded.$values[0]) as ParseResult;
	assert.equal(result.accepted, true);
	return result;
}

function link(
	loaded: { readonly linker: LinkerApi },
	entryPath: string,
	modules: readonly { readonly path: string; readonly source: string; readonly parse: ParseResult }[],
): LinkResult {
	const encoded = loaded.linker.linkProjectJson(JSON.stringify({ entryPath, modules }));
	assert.equal(encoded.$tag, 'Ok');
	return JSON.parse(encoded.$values[0]) as LinkResult;
}

type LinkerOutputFile = {
	readonly relativePath: string;
	readonly code: string;
};

let linkerOutputFiles: readonly LinkerOutputFile[] | undefined;

async function buildLinkerOutputFiles(): Promise<readonly LinkerOutputFile[]> {
	const result = await buildProject(mvpRoot, {
		write: false,
		additionalEntries: ['src/project-linker.virune'],
	});
	const errors = result.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => `${item.code}:${item.message}`), []);

	const configuredOutDir = resolve(mvpRoot, 'dist');
	const files: LinkerOutputFile[] = [];
	for (const built of result.modules) {
		if (built.output === undefined || built.outputPath === undefined) continue;
		files.push({ relativePath: relative(configuredOutDir, built.outputPath), code: built.output.code });
	}
	return files;
}

async function loadLinker(): Promise<{
	readonly root: string;
	readonly parser: ParserApi;
	readonly linker: LinkerApi;
}> {
	// The fixture inputs are fixed. Cache emitted strings only, after a successful build;
	// each test still materializes, checks, and imports its own compiler and linker.
	const files = linkerOutputFiles ??= await buildLinkerOutputFiles();
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'selfhost-project-linker-'));
	const outputPaths: string[] = [];
	for (const file of files) {
		const outputPath = join(root, file.relativePath);
		await mkdir(dirname(outputPath), { recursive: true });
		await writeFile(outputPath, file.code);
		outputPaths.push(outputPath);
	}
	for (const outputPath of outputPaths.sort()) await execFileAsync(process.execPath, ['--check', outputPath]);
	return {
		root,
		parser: await import(`${pathToFileURL(join(root, 'main.js')).href}?parser=${Date.now()}`) as ParserApi,
		linker: await import(`${pathToFileURL(join(root, 'project-linker.js')).href}?linker=${Date.now()}`) as LinkerApi,
	};
}
