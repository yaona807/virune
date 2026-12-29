import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { IncrementalProjectBuilder } from '../src/project/incremental.js';
import { buildProject, type ProjectBuildResult, type ProjectHost } from '../src/project/project.js';

for (const visibility of ['pub', 'internal']) {
	test(`incremental checks follow the private representation of a newtype with ${visibility} visibility`, async () => {
		const root = resolve('virtual-newtype-cache');
		const provider = join(root, 'src/model.virune');
		const entry = join(root, 'src/main.virune');
		const files = new Map([
			[join(root, 'virune.json'), JSON.stringify({
				languageVersion: '1.0', platform: 'node', target: 'es2022',
				entry: 'src/main.virune', sourceDir: 'src', outDir: 'dist',
				sourceMap: true, sourcesContent: true,
			})],
			[entry, 'import { Handle } from "./model.virune"\n'
				+ 'import { other } from "./other.virune"\n'
				+ 'fn encode(value: Handle) -> Result<String, List<JsonError>> => Json.encode<Handle>(value)\n'
				+ 'fn same(a: Handle, b: Handle) -> Bool => a == b\n'],
			[join(root, 'src/other.virune'), 'pub fn other() -> Int => 1\n'],
		]);
		const host: ProjectHost = { async readFile(path) {
			const text = files.get(resolve(path));
			if (text === undefined) throw Object.assign(new Error(path), { code: 'ENOENT' });
			return text;
		} };
		const builder = new IncrementalProjectBuilder();
		const options = { write: false, host };
		const products = (result: ProjectBuildResult) => result.modules.map(m => [m.source.path, m.outputPath, m.output, m.diagnostics]);
		let intCode: string | undefined;
		for (const [label, base, unrelated, checked, codes] of [
			['initial', 'type Base = Int', 'Bool', 3, []],
			['unused private type', 'type Base = Int', 'String', 1, []],
			['representation', 'type Base = String', 'String', 2, []],
			['unchanged', 'type Base = String', 'String', 0, []],
			['unsupported operations', 'record Base { n: Int }', 'String', 2, ['L2048', 'L2049']],
			['invalid attribute', '@mustUse(123n)\nrecord Base { n: Int }', 'String', 2, ['L2091', 'L2048', 'L2049']],
			['repair', 'type Base = Int', 'Bool', 2, []],
		] as const) {
			files.set(provider, `${base}\ntype Unused = ${unrelated}\ntype Repr = Base\n${visibility} newtype Handle = Repr\n`);
			const warm = await builder.build(root, options);
			const fresh = await buildProject(root, options);
			assert.deepEqual(fresh.diagnostics.map(d => d.code), codes, label);
			assert.deepEqual(warm.diagnostics, fresh.diagnostics, label);
			assert.deepEqual(products(warm), products(fresh), label);
			assert.equal(warm.stats.checkedModules, checked, label);
			assert.equal(warm.stats.reusedCheckedModules, 3 - checked, label);
			assert.equal(warm.stats.parsedModules, checked === 3 ? 3 : Number(checked !== 0), label);
			const code = warm.modules.find(m => m.source.path === entry)?.output?.code;
			if (label === 'initial') {
				assert.ok(code);
				intCode = code;
			}
			if (label === 'representation') {
				assert.ok(code);
				assert.notEqual(code, intCode);
			}
			if (label === 'repair') assert.equal(code, intCode);
		}
		// Even a rejected provider can introduce new consumer diagnostics.
		for (const definition of ['type Base = Int', 'record Base { item: List<Int, String> }', 'type Base = Int']) {
			files.set(provider, 'type Handle = Int\n' + definition + `\n${visibility} newtype Handle = Base\n`);
			const warm = await builder.build(root, options);
			const fresh = await buildProject(root, options);
			assert.ok(fresh.diagnostics.some(d => d.code === 'L1001'));
			assert.equal(fresh.modules.find(m => m.source.path === entry)?.diagnostics.some(d => d.code === 'L2041'), definition.startsWith('record'));
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			assert.deepEqual(products(warm), products(fresh));
		}
	});
}

test('fingerprinting a long private alias chain does not consume a stack frame per alias', async () => {
	const root = resolve('virtual-newtype-depth');
	const count = 12_288;
	const declarations = Array.from({ length: count }, (_, i) => `type T${i} = ${i === 0 ? 'Int' : 'T' + (i - 1)}`);
	const source = declarations.join('\n') + `\npub newtype Handle = T${count - 1}\n`;
	const host: ProjectHost = { async readFile(path) {
		if (path === join(root, 'src/main.virune')) return source;
		if (path === join(root, 'virune.json')) return JSON.stringify({
			languageVersion: '1.0', platform: 'node', target: 'es2022',
			entry: 'src/main.virune', sourceDir: 'src', outDir: 'dist',
			sourceMap: false, sourcesContent: false,
		});
		throw Object.assign(new Error(path), { code: 'ENOENT' });
	} };
	const result = await buildProject(root, { host, write: false });
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.modules[0]?.output);
});
