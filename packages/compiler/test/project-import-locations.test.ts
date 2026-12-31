import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildProject, ProjectBuildCache, projectRuntimeModuleClosure, type ProjectBuildResult, type ProjectHost } from '../src/project/project.js';

test('a reused parse can have a newly checked signature after a transitive dependency edit', async () => {
	const root = resolve('virtual-checked-imports');
	const model = join(root, 'src/model.virune');
	const provider = join(root, 'src/provider.virune');
	const entry = join(root, 'src/main.virune');
	const files = new Map([
		[provider, 'import { Color } from "./model.virune"\npub fn value(n: Int) -> Int => n\n'],
		[entry, 'import { value } from "./provider.virune"\nfn main() -> Int => value(5)\n'],
	]);
	const host: ProjectHost = { async readFile(path) {
		const text = files.get(path);
		if (text === undefined) throw Object.assign(new Error(path), { code: 'ENOENT' });
		return text;
	} };
	const options = { write: false, host, incrementalCache: new ProjectBuildCache() };
	const client = (r: ProjectBuildResult) => r.modules.find(m => m.source.path === entry)!;
	const imported = (r: ProjectBuildResult) => client(r).semantic!.globalScope.lookup('value')!;
	const first = 'pub enum Color { Red, Blue }\n';
	files.set(model, first);
	const initial = await buildProject(root, options);
	assert.deepEqual(initial.diagnostics, []);
	const original = structuredClone(imported(initial));
	for (const text of [first.replace('Blue', 'Blue, Green'), 'pub enum Color {', first, first]) {
		files.set(model, text);
		const warm = await buildProject(root, options);
		const fresh = await buildProject(root, { host, write: false });
		assert.deepEqual(warm.diagnostics, fresh.diagnostics);
		// The provider can have a different number of synthetic imports
		// during recovery. Compare parameter bindings in the current tree.
		const binding = (r: ProjectBuildResult) => {
			const d = imported(r).declaration;
			assert.ok(d?.kind === 'FunctionDeclaration' && 'parameters' in d);
			return d.parameters.map(parameter => parameter.symbolId);
		};
		assert.deepEqual(binding(warm), binding(fresh));
		assert.equal(client(warm).semantic!.arena, client(initial).semantic!.arena);
		assert.deepEqual(imported(initial), original);
	}
});

for (const via of ['provider', 'bridge']) {
	test(`reused symbols follow declarations in the current source through ${via}`, async () => {
		const root = resolve('virtual-import-locations');
		const provider = join(root, 'src/provider.virune');
		const entry = join(root, 'src/main.virune');
		const files = new Map([
			[join(root, 'virune.json'), JSON.stringify({
				languageVersion: '1.0', platform: 'node', target: 'es2022',
				entry: 'src/main.virune', sourceDir: 'src', outDir: 'dist',
				sourceMap: true, sourcesContent: true,
			})],
			[join(root, 'src/bridge.virune'), 'pub import { value, Box, Tag, make, get } from "./provider.virune"\n'],
			[join(root, 'src/other.virune'), 'pub fn other() -> Int => 1\n'],
			[entry, 'import { other } from "./other.virune"\n' + `import { value, Box, Tag } from "./${via}.virune"\n`
				// The two clauses share an implicit type. Replaying either in
				// isolation would synthesize another binding for the same type.
				+ `import { make } from "./${via}.virune"\nimport { get } from "./${via}.virune"\n`
				+ 'fn main(box: Box) -> Int => value() + box.item + get(make())\nfn tag() -> Tag => A\n'],
		]);
		const host: ProjectHost = { async readFile(path) {
			const text = files.get(resolve(path));
			if (text === undefined) throw Object.assign(new Error(path), { code: 'ENOENT' });
			return text;
		} };
		const cache = new ProjectBuildCache();
		const options = { write: false, host, incrementalCache: cache };
		const declaration = 'pub fn value() -> Int => 42\npub record Box { item: Int }\npub enum Tag { A, B(Int) }\n'
			+ 'pub record Wrapped { item: Int }\npub fn make() -> Wrapped => Wrapped { item: 42 }\n'
			+ 'pub fn get(v: Wrapped) -> Int => v.item\n';
		files.set(provider, declaration);
		const initial = await buildProject(root, options);
		const client = (result: ProjectBuildResult) => result.modules.find(m => m.source.path === entry)!;
		const imported = (result: ProjectBuildResult) => {
			const semantic = client(result).semantic!;
			return ['value', 'Box', 'Tag', 'A', 'B', 'make', 'get'].map(name => {
				const symbol = semantic.globalScope.lookup(name)!;
				assert.equal(semantic.symbols.get(symbol.id), symbol);
				return symbol;
			});
		};
		assert.deepEqual(initial.diagnostics, []);
		const original = structuredClone(imported(initial));
		const prefix = 'fn decoy() -> Int => 1\n/// Current value\n';
		for (const text of [prefix + declaration, '// 🍐 日本語\r\n' + declaration, declaration]) {
			files.set(provider, text);
			const result = await buildProject(root, options);
			const fresh = await buildProject(root, { write: false, host });
			assert.deepEqual(result.diagnostics, []);
			assert.deepEqual(imported(result), imported(fresh));
			assert.deepEqual(imported(initial), original);
			assert.equal(result.stats.checkedModules, 1);
			assert.equal(result.stats.emittedModules, 1);
			assert.equal(client(result).semantic!.arena, client(initial).semantic!.arena);
			assert.equal(client(result).output, client(initial).output);
			if (via === 'provider') {
				assert.equal(client(result).semantic!.globalScope.lookup('other'), client(initial).semantic!.globalScope.lookup('other'));
			}
			assert.deepEqual(projectRuntimeModuleClosure(result, [entry]).map(m => m.source.path),
				projectRuntimeModuleClosure(fresh, [entry]).map(m => m.source.path));
			assert.equal(client(await buildProject(root, options)), client(result));
		}

		// A build outside this cache cannot attest to its imported snapshots.
		// A shallow copy also loses the private runtime dependency information.
		for (const copy of [false, true]) {
			const saved = cache.get(entry)!;
			const detached = copy ? { ...saved.built } : client(await buildProject(root, { host, write: false }));
			cache.set(entry, { ...saved, built: detached });
			files.set(provider, copy ? declaration : prefix + declaration);
			const repaired = await buildProject(root, options);
			const fresh = await buildProject(root, { host, write: false });
			assert.notEqual(client(repaired).semantic, detached.semantic);
			assert.deepEqual(repaired.diagnostics, fresh.diagnostics);
			assert.deepEqual(imported(repaired).map(s => s.span), imported(fresh).map(s => s.span));
			assert.deepEqual(projectRuntimeModuleClosure(repaired, [entry]).map(m => m.source.path),
				projectRuntimeModuleClosure(fresh, [entry]).map(m => m.source.path));
			assert.deepEqual(imported(initial), original);
		}
	});
}
