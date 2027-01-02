import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { rootTaskContext, TaskCancelledError } from '@virune/runtime';
import { buildProject, ProjectBuildCache, type ProjectHost } from '../src/project/project.js';

async function withProject(run: (root: string) => Promise<void>, parent = tmpdir()): Promise<void> {
	const root = await mkdtemp(join(parent, 'virune-project-host-'));
	try {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'virune.json'), JSON.stringify({
			languageVersion: '1.0',
			platform: 'node',
			sourceDir: 'src',
			outDir: 'dist',
			entry: 'src/main.virune',
			target: 'es2022',
			sourceMap: true,
			sourcesContent: true,
		}), 'utf8');
		await run(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function overlayHost(entries: ReadonlyMap<string, string>): ProjectHost {
	return {
		readFile: async path => entries.get(resolve(path)) ?? readFile(path, 'utf8'),
	};
}

test('buildProject analyzes unsaved entry text supplied by a ProjectHost', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		await writeFile(entry, 'pub fn main() -> Unit {\n\treturn\n}\n', 'utf8');
		const host = overlayHost(new Map([[resolve(entry), 'pub fn main() -> Unit {\n\tlet value: String = 1\n}\n']]));
		const result = await buildProject(root, { write: false, host });
		assert.ok(result.diagnostics.some(diagnostic => diagnostic.severity === 'error'));
	});
});

test('buildProject analyzes unsaved imported modules supplied by a ProjectHost', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const dependency = join(root, 'src/value.virune');
		await writeFile(entry, 'import { value } from "./value.virune"\n\npub fn main() -> Unit {\n\tlet result: Int = value()\n}\n', 'utf8');
		await writeFile(dependency, 'pub fn value() -> Int => 1\n', 'utf8');
		const host = overlayHost(new Map([[resolve(dependency), 'pub fn value() -> String => "one"\n']]));
		const result = await buildProject(root, { write: false, host });
		assert.ok(result.diagnostics.some(diagnostic => diagnostic.severity === 'error'));
	});
});

test('each unavailable public type is diagnosed once per import across direct and indirect uses', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const model = join(root, 'src/model.virune');
		const api = join(root, 'src/api.virune');
		await writeFile(model, 'pub record Row { id: Int }\npub record Other { id: Int }\n');
		await writeFile(api, `import { Row, Other } from "./model.virune"
pub record Pair { row: Row, other: Other }
pub fn read(p: Pair) -> Int => 1
pub fn more(x: Other) -> Int => 2
pub fn ok() -> Int => 3
`);
		const cache = new ProjectBuildCache();
		for (const [names, expected] of [
			[['read, more'], ['1:Other', '1:Row']],
			[['more', 'read'], ['1:Other', '2:Other', '2:Row']],
			[['ok'], []],
			[['more, read'], ['1:Other', '1:Row']],
		] as const) {
			const imports = names.map(items => 'import type { ' + items + ' } from "./api.virune"').join('\n');
			await writeFile(entry, imports + '\npub fn main() -> Int => 7\n');
			const cold = await buildProject(root, { write: false });
			const warm = await buildProject(root, { write: false, incrementalCache: cache });
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			const reported = cold.diagnostics.map(d => {
				assert.equal(d.code, 'L4011');
				return d.span.start.line + ':' + /type (\w+);/u.exec(d.message)?.[1];
			});
			assert.deepEqual(reported.sort(), expected, imports);
			const caller = cold.modules.find(item => item.source.path === entry);
			assert.ok(caller?.semantic);
			assert.equal(caller.output !== undefined, expected.length === 0);
		}
	});
});

for (const [code, imported, provider] of [
	['L4004', 'import { absent }', 'pub fn value() -> Int => 42'],
	['L4011', 'import type { Key }', 'pub type Key = Missing'],
	['L4012', 'import type { Key, Key as Other }', 'pub type Key = Int'],
] as const) {
	test(`an invalid import (${code}) prevents emission without skipping semantic checks`, async () => {
		await withProject(async root => {
			const entry = join(root, 'src/main.virune');
			const api = join(root, 'src/api.virune');
			const program = ' from "./api.virune"\npub fn main() -> Int => 42\n';
			await writeFile(api, provider + '\n');
			await writeFile(entry, imported + program);
			const rejected = await buildProject(root, { write: true });
			assert.ok(rejected.diagnostics.some(d => d.code === code));
			const caller = rejected.modules.find(module => module.source.path === entry);
			assert.ok(caller?.semantic);
			assert.equal(caller.output, undefined);
			assert.equal(caller.outputPath, undefined);
			for (const file of ['main.js', 'main.js.map']) {
				await assert.rejects(readFile(join(root, 'dist', file)), { code: 'ENOENT' });
			}
			if (code !== 'L4011') assert.ok(rejected.modules.find(module => module.source.path === api)?.output);

			await writeFile(api, 'pub type Key = Int\n');
			await writeFile(entry, 'import type { Key }' + program);
			const repaired = await buildProject(root, { write: true });
			assert.deepEqual(repaired.diagnostics, []);
			assert.match(await readFile(join(root, 'dist/main.js'), 'utf8'), /function main\(/);
			assert.ok(await readFile(join(root, 'dist/main.js.map'), 'utf8'));
		});
	});
}

test('project errors prevent output for the affected source on fresh and cached builds', async () => {
	const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
	for (const [code, prefix] of [
		['L4010', 'internal enum Ticket { Empty }\npub fn ticket() -> Ticket => Ticket.Empty\n'],
		['L4010', 'import { Hidden } from "./model.virune"\npub fn expose(value: Hidden) -> Unit => Unit\n'],
		['L4018', 'pub import { Hidden } from "./model.virune"\n'],
		['L4015', 'pub import type { value } from "./model.virune"\n'],
		['L4016', 'pub import { Label } from "./model.virune"\npub import { Label } from "./model.virune"\n'],
		['L4019', 'internal import { value as other } from "./model.virune"\n'],
		['L4003', 'import { missing } from "./missing"\n'],
		['L5001', 'import { missing } from "./missing.virune"\n'],
	] as const) {
		await withProject(async root => {
			const entry = join(root, 'src/main.virune');
			const provider = join(root, 'src/model.virune');
			const dependency = 'import { helper } from "./model.virune"\n';
			const main = 'pub fn main() -> Int => helper()\n';
			await writeFile(entry, dependency + prefix + main);
			await writeFile(provider, 'internal record Hidden {}\npub record Label {}\npub fn value() -> Int => 1\npub fn helper() -> Int => 42\n');
			const builder = new IncrementalProjectBuilder();
			for (const write of [false, true]) {
				const result = await builder.build(root, { write });
				assert.deepEqual(result.diagnostics.map(d => d.code), [code], prefix);
				const caller = result.modules.find(m => m.source.path === entry);
				assert.ok(caller?.semantic);
				assert.equal(result.diagnostics[0]!.span.fileId, caller.source.id);
				assert.equal(caller.output, undefined, prefix);
				assert.equal(caller.outputPath, undefined);
				assert.ok(result.modules.find(m => m.source.path === provider)?.output);
				assert.equal(result.stats.emittedModules + result.stats.reusedEmittedModules, 1);
			}
			for (const suffix of ['js', 'js.map']) {
				await assert.rejects(readFile(join(root, 'dist/main.' + suffix)), { code: 'ENOENT' });
				assert.ok(await readFile(join(root, 'dist/model.' + suffix)));
			}
			await writeFile(entry, dependency + main);
			const repaired = await builder.build(root, { write: true });
			assert.deepEqual(repaired.diagnostics, []);
			assert.ok(await readFile(join(root, 'dist/main.js')));
			assert.ok(await readFile(join(root, 'dist/main.js.map')));
		});
	}
});

test('an invalid edit preserves the last successful JavaScript and source map', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const outputs = () => Promise.all(['main.js', 'main.js.map'].map(name => readFile(join(root, 'dist', name), 'utf8')));
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		await writeFile(entry, 'pub fn main() -> Int => 1\n');
		assert.deepEqual((await builder.build(root)).diagnostics, []);
		const before = await outputs();
		await writeFile(entry, 'import { missing } from "./missing.virune"\npub fn main() -> Int => 2\n');
		for (const build of [() => buildProject(root), () => builder.build(root)]) {
			const invalid = await build();
			assert.deepEqual(invalid.diagnostics.map(d => d.code), ['L5001']);
			assert.deepEqual(await outputs(), before);
		}
		await writeFile(entry, 'pub fn main() -> Int => 2\n');
		assert.deepEqual((await builder.build(root)).diagnostics, []);
		const after = await outputs();
		assert.notEqual(after[0], before[0]);
		assert.notEqual(after[1], before[1]);
	});
});

test('a cycle can move a project error between otherwise unchanged modules', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const a = join(root, 'src/a.virune');
		const b = join(root, 'src/b.virune');
		const importA = 'import { a } from "./a.virune"\n';
		const importB = 'import { b } from "./b.virune"\n';
		const files = new Map([
			[a, importB + 'pub fn a() -> Int => 1\n'],
			[b, importA + 'pub fn b() -> Int => 2\n'],
		]);
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const options = { host: overlayHost(files), write: false };
		for (const blocked of [b, a, a, b]) {
			files.set(entry, (blocked === b ? importA + importB : importB + importA) + 'pub fn main() -> Int => 42\n');
			const warm = await builder.build(root, options);
			const fresh = await buildProject(root, options);
			assert.deepEqual(warm.diagnostics.map(d => d.code), ['L4002']);
			assert.equal(warm.modules.find(m => m.source.id === warm.diagnostics[0]!.span.fileId)?.source.path, blocked);
			for (const module of warm.modules) {
				assert.ok(module.semantic);
				assert.equal(module.output !== undefined, module.source.path !== blocked, module.source.path);
			}
			assert.deepEqual(warm.modules.map(m => m.output), fresh.modules.map(m => m.output));
		}
	});
});

test('buildProject can analyze an additional standalone file without the default entry', async () => {
	const root = await mkdtemp(join(tmpdir(), 'virune-standalone-host-'));
	try {
		const entry = join(root, 'sample.virune');
		await writeFile(entry, 'fn value() -> Int => 1\n', 'utf8');
		const result = await buildProject(root, {
			write: false,
			additionalEntries: [entry],
			includeConfigEntry: false,
		});
		assert.equal(result.modules.length, 1);
		assert.equal(result.modules[0]?.source.path, resolve(entry));
		assert.equal(result.diagnostics.some(diagnostic => diagnostic.code === 'L5001'), false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('project errors beyond the diagnostic limit still prevent emission and cache reuse', async () => {
	await withProject(async root => {
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const entry = join(root, 'src/main.virune');
		const late = join(root, 'src/late.virune');
		const valid = join(root, 'src/valid.virune');
		const files = new Map([
			[entry, 'pub fn main() -> Int => 1\n'],
			[late, 'import { missing } from "./absent.virune"\npub fn late() -> Int => 2\n'],
			[valid, 'pub fn value() -> Int => 3\n'],
		]);
		const options = { host: overlayHost(files), write: false, additionalEntries: [late, valid] };
		const noisy = Array.from({ length: 100 }, (_, i) => 'import { v' + i + ' } from "./absent.virune"\n').join('');
		for (const prefix of ['', noisy, noisy, '']) {
			files.set(entry, prefix + 'pub fn main() -> Int => 1\n');
			const warm = await builder.build(root, options);
			const fresh = await buildProject(root, options);
			for (const result of [fresh, warm]) {
				assert.equal(result.diagnostics.length, prefix ? 100 : 1);
				assert.ok(result.diagnostics.every(d => d.code === 'L5001'));
				const blocked = result.modules.find(m => m.source.path === late)!;
				assert.equal(blocked.output, undefined);
				assert.equal(blocked.outputPath, undefined);
				assert.ok(result.modules.find(m => m.source.path === valid)?.output);
			}
		}
	});
});

test('incremental build reuses unchanged parse, type-check, and emit results', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const dependency = join(root, 'src/value.virune');
		await writeFile(entry, 'import { value } from "./value.virune"\n\npub fn main() -> Unit {\n\tlet result: Int = value()\n}\n', 'utf8');
		await writeFile(dependency, 'pub fn value() -> Int => 1\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const initial = await builder.build(root, { write: false });
		assert.equal(initial.stats.parsedModules, 2);
		assert.equal(initial.stats.checkedModules, 2);
		const repeated = await builder.build(root, { write: false });
		assert.equal(repeated.stats.reusedParsedModules, 2);
		assert.equal(repeated.stats.reusedCheckedModules, 2);
		assert.equal(repeated.stats.reusedEmittedModules, 2);
		assert.deepEqual(repeated.modules.map(module => module.output?.code), initial.modules.map(module => module.output?.code));
	});
});

test('an unchanged dependency reuses a check only if the checker actually ran', async () => {
	const root = resolve('virtual-legacy-check-reuse');
	const entry = join(root, 'src/main.virune');
	const dependency = join(root, 'src/value.virune');
	const files = new Map([
		[join(root, 'virune.json'), JSON.stringify({
			languageVersion: '1.0',
			platform: 'node',
			sourceDir: 'src',
			outDir: 'dist',
			entry: 'src/main.virune',
			target: 'es2022',
			sourceMap: false,
			sourcesContent: true,
		})],
	]);
	const host: ProjectHost = { async readFile(path) {
		const content = files.get(path);
		if (content === undefined) throw new Error('missing ' + path);
		return content;
	} };
	const source = 'import { value } from "./value.virune"\npub fn main() -> Int => value() + ';
	const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
	for (const [body, hasCheck, diagnosticCode] of [
		['pub fn value( -> Int {\n', false, 'L0002'],
		['pub fn value() -> Int => "wrong"\n', true, 'L2043'],
		['pub fn value() -> Int => 5\n', true, undefined],
	] as const) {
		const builder = new IncrementalProjectBuilder();
		files.set(dependency, body);
		files.set(entry, source + '1\n');
		const initial = await builder.build(root, { write: false, host });
		const initialDependency = initial.modules.find(module => module.source.path === dependency);
		assert.ok(initialDependency);
		assert.equal(initialDependency.semantic !== undefined, hasCheck);
		assert.ok(diagnosticCode
			? initial.diagnostics.some(diagnostic => diagnostic.code === diagnosticCode)
			: initial.diagnostics.length === 0);
		files.set(entry, source + '2\n');
		const fresh = await buildProject(root, { write: false, host });
		const edited = await builder.build(root, { write: false, host });
		assert.deepEqual(edited.diagnostics, fresh.diagnostics);
		assert.deepEqual(edited.modules.map(module => module.output), fresh.modules.map(module => module.output));
		assert.equal(edited.stats.reusedParsedModules, 1);
		assert.equal(edited.stats.reusedCheckedModules, Number(hasCheck));
		assert.equal(edited.stats.checkedModules + edited.stats.reusedCheckedModules, fresh.stats.checkedModules);
	}
});

test('incremental reuse distinguishes editor buffers that encode to the same UTF-8 bytes', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const files = new Map<string, string>();
		const host = overlayHost(files);
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		let previous: string | undefined;
		for (const value of ['\uFFFD', '\uD83C', '🎲', '\uDFB2', '\uFFFD', '\uFFFD']) {
			const text = `pub fn value() -> String => "${value}"\n`;
			files.set(entry, text);
			const warm = await builder.build(root, { write: false, host });
			const fresh = await buildProject(root, { write: false, host });
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			assert.ok(fresh.modules[0]?.output);
			assert.equal(warm.modules[0]?.source.text, text);
			assert.deepEqual(warm.modules[0]?.output, fresh.modules[0].output);
			assert.equal(warm.stats.reusedParsedModules, Number(value === previous));
			assert.equal(warm.stats.reusedEmittedModules, Number(value === previous));
			previous = value;
		}
	});
});

test('an unchanged re-export tracks a missing, restored or changed provider export', async () => {
	await withProject(async root => {
		const provider = join(root, 'src/provider.virune');
		const files = new Map([
			[join(root, 'src/main.virune'), 'import { value } from "./api.virune"\npub fn main() -> Int => value()\n'],
			[join(root, 'src/api.virune'), 'pub import { value } from "./provider.virune"\n'],
		]);
		const host = overlayHost(files);
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const valid = 'pub fn value() -> Int => 1\n';
		const hidden = 'fn value() -> Int => 1\n';
		for (const text of [hidden, valid, 'pub fn value() -> String => "one"\n', hidden, valid]) {
			files.set(provider, text);
			const warm = await builder.build(root, { write: false, host });
			const fresh = await buildProject(root, { write: false, host });
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			assert.deepEqual(warm.modules.map(m => m.output), fresh.modules.map(m => m.output));
			assert.equal(warm.diagnostics.some(d => d.severity === 'error'), text !== valid);
			assert.equal(warm.stats.checkedModules, 3);
		}
	});
});

test('cached imported diagnostics follow provider source positions through re-exports', async () => {
	const root = resolve('virtual-legacy-diagnostic-position-reuse');
	const a = join(root, 'src/a.virune');
	const b = join(root, 'src/b.virune');
	const bridge = join(root, 'src/bridge.virune');
	const helper = join(root, 'src/helper.virune');
	const entry = join(root, 'src/main.virune');
	const aText = 'pub record Box { value: List<Int, String> }\n';
	const bText = 'pub record Other { value: Int, value: Bool }\n';
	const helperText = 'pub fn value() -> Int => 1\n';
	const sources = new Map([
		[join(root, 'virune.json'), JSON.stringify({
			languageVersion: '1.0',
			platform: 'node',
			sourceDir: '.',
			outDir: 'dist',
			entry: 'src/main.virune',
			target: 'es2022',
			sourceMap: false,
			sourcesContent: true,
		})],
		[a, aText], [b, bText], [helper, helperText],
		[bridge, 'pub import type {Box} from "./a.virune"\npub import type {Other} from "./b.virune"\n'],
		[entry, 'import type {Box, Other} from "./bridge.virune"\nimport { value } from "./helper.virune"\npub fn main() -> Int => value()\n'],
	]);
	const host: ProjectHost = { async readFile(path) {
		const text = sources.get(resolve(path));
		if (text === undefined) throw Object.assign(new Error('Virtual source not found'), { code: 'ENOENT' });
		return text;
	} };
	const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
	const builder = new IncrementalProjectBuilder();
	for (const [label, changed, text, parsed, checked, emitted, aLine, bLine] of [
		['cold', null, null, 5, 5, 1, 1, 1],
		['unchanged', null, null, 0, 0, 0, 1, 1],
		['shift provider a', a, '// shifted 😀\r\n' + aText, 1, 3, 0, 2, 1],
		['unchanged shifted a', null, null, 0, 0, 0, 2, 1],
		['edit unrelated helper body', helper, helperText.replace('=> 1', '=> 42'), 1, 1, 1, 2, 1],
		['shift provider b', b, '// changed 🧪\r\n' + bText, 1, 3, 0, 2, 2],
	] as const) {
		if (changed !== null && text !== null) sources.set(changed, text);
		const options = { write: false, host };
		const warm = await builder.build(root, options);
		const fresh = await buildProject(root, options);
		assert.deepEqual(warm.diagnostics, fresh.diagnostics, label);
		const products = (build: typeof fresh) => build.modules.map(module => [module.source.path, module.diagnostics, module.outputPath, module.output]);
		assert.deepEqual(products(warm), products(fresh), label);
		assert.deepEqual(warm.stats, {
			parsedModules: parsed,
			reusedParsedModules: 5 - parsed,
			checkedModules: checked,
			reusedCheckedModules: 5 - checked,
			emittedModules: emitted,
			reusedEmittedModules: 1 - emitted,
			invalidatedModules: 0,
		}, label);
		const paths = new Map(warm.modules.map(module => [module.source.id, module.source.path]));
		for (const consumer of [bridge, entry]) {
			const module = warm.modules.find(module => module.source.path === consumer);
			assert.ok(module);
			assert.deepEqual(module.diagnostics.map(diagnostic => [
				diagnostic.code, paths.get(diagnostic.span.fileId), diagnostic.span.start.line, diagnostic.span.end.line,
			]), [['L2041', a, aLine, aLine], ['L1003', b, bLine, bLine]], label);
		}
	}
});

test('changing the project root invalidates checked and emitted results at the same source path', async () => {
	await withProject(async root => {
		const nested = join(root, 'src', 'nested');
		const source = join(nested, 'src', 'shared.virune');
		await mkdir(join(nested, 'src'), { recursive: true });
		// The project configs and the additional entry's absolute path and
		// text are identical; only the interpretation of its root changes.
		await writeFile(join(nested, 'virune.json'), await readFile(join(root, 'virune.json'), 'utf8'), 'utf8');
		await writeFile(source, 'pub record Item { value: Int }\npub fn make() -> Item => Item { value: 42 }\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const options = { write: false, includeConfigEntry: false, additionalEntries: [source] };

		for (const [index, [projectRoot, sourcePath, outputPath, recheck]] of ([
			[root, 'src/nested/src/shared.virune', join(root, 'dist', 'nested', 'src', 'shared.js'), true],
			[root + '/.', 'src/nested/src/shared.virune', join(root, 'dist', 'nested', 'src', 'shared.js'), false],
			[nested, 'src/shared.virune', join(nested, 'dist', 'shared.js'), true],
			[nested + '/.', 'src/shared.virune', join(nested, 'dist', 'shared.js'), false],
			[root, 'src/nested/src/shared.virune', join(root, 'dist', 'nested', 'src', 'shared.js'), true],
		] as const).entries()) {
			const cold = await buildProject(projectRoot, options);
			const warm = await builder.build(projectRoot, options);
			assert.deepEqual(cold.diagnostics, []);
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.config, cold.config);
			assert.equal(cold.modules.length, 1);
			assert.equal(warm.modules.length, 1);
			const fresh = cold.modules[0]!;
			const cached = warm.modules[0]!;
			assert.equal(fresh.source.path, source);
			assert.deepEqual(cached.source, fresh.source);
			assert.equal(fresh.outputPath, outputPath);
			assert.equal(cached.outputPath, fresh.outputPath);
			assert.ok(fresh.output);
			assert.deepEqual(cached.output, fresh.output);
			const map = JSON.parse(fresh.output.map) as { sources: string[] };
			assert.deepEqual(map.sources, [sourcePath]);
			for (const built of [fresh, cached]) {
				const semantic = built.semantic;
				assert.ok(semantic);
				const typeId = semantic.namedTypes.get('Item');
				assert.ok(typeId !== undefined);
				const named = semantic.arena.get(typeId);
				assert.equal(named.kind, 'named');
				if (named.kind !== 'named') throw new Error('expected a nominal record');
				assert.equal(named.definitionId, 'project:' + sourcePath + '#Item');
			}
			// Exact unchanged source text can still reuse its parsed AST.
			// Root-specific checking and emission, however, must be rebuilt.
			assert.deepEqual(warm.stats, {
				parsedModules: index === 0 ? 1 : 0,
				reusedParsedModules: index === 0 ? 0 : 1,
				checkedModules: recheck ? 1 : 0,
				reusedCheckedModules: recheck ? 0 : 1,
				emittedModules: recheck ? 1 : 0,
				reusedEmittedModules: recheck ? 0 : 1,
				invalidatedModules: 0,
			});
		}
	});
});

test('changing the root rechecks internal import visibility for identical resolved dependencies', async () => {
	await withProject(async root => {
		const nested = join(root, 'src', 'nested');
		const caller = join(root, 'src', 'caller.virune');
		const provider = join(nested, 'src', 'shared.virune');
		await mkdir(join(nested, 'src'), { recursive: true });
		await writeFile(join(nested, 'virune.json'), await readFile(join(root, 'virune.json'), 'utf8'), 'utf8');
		await writeFile(caller, 'import { answer } from "./nested/src/shared.virune"\npub fn main() -> Int => answer()\n', 'utf8');
		await writeFile(provider, 'internal fn answer() -> Int => 42\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const options = { write: false, includeConfigEntry: false, additionalEntries: [caller] };
		// Same files and relative dependency, but the caller is outside the
		// nested project's package. Rejection and its import diagnostics may
		// only be reused inside the same normalized root.
		for (const [index, [projectRoot, visible, recheck]] of ([
			[root, true, true], [nested, false, true], [nested + '/.', false, false], [root, true, true],
		] as const).entries()) {
			const fresh = await buildProject(projectRoot, options);
			const warm = await builder.build(projectRoot, options);
			assert.equal(fresh.modules.length, 2);
			if (visible) assert.deepEqual(fresh.diagnostics, []);
			else assert.ok(fresh.diagnostics.some(diagnostic => diagnostic.code === 'L4004'));
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			const product = (result: typeof fresh) => result.modules.map(({ source, output, outputPath, diagnostics }) =>
				({ source, output, outputPath, diagnostics }));
			assert.deepEqual(product(warm), product(fresh));
			assert.equal(warm.modules.filter(module => module.output !== undefined).length, visible ? 2 : 1);
			assert.deepEqual(warm.stats, {
				parsedModules: index === 0 ? 2 : 0,
				reusedParsedModules: index === 0 ? 0 : 2,
				checkedModules: recheck ? 2 : 0,
				reusedCheckedModules: recheck ? 0 : 2,
				emittedModules: recheck ? (visible ? 2 : 1) : 0,
				reusedEmittedModules: recheck ? 0 : (visible ? 2 : 1),
				invalidatedModules: 0,
			});
		}
	});
});

test('implementation-only changes do not re-check dependent modules', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const dependency = join(root, 'src/value.virune');
		await writeFile(entry, 'import { value } from "./value.virune"\n\npub fn main() -> Unit {\n\tlet result: Int = value()\n}\n', 'utf8');
		await writeFile(dependency, 'pub fn value() -> Int => 1\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		await builder.build(root, { write: false });
		await writeFile(dependency, 'pub fn value() -> Int => 2\n', 'utf8');
		const changed = await builder.build(root, { write: false });
		assert.equal(changed.stats.parsedModules, 1);
		assert.equal(changed.stats.reusedParsedModules, 1);
		assert.equal(changed.stats.checkedModules, 1);
		assert.equal(changed.stats.reusedCheckedModules, 1);
	});
});

test('public signature changes invalidate dependent modules', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const dependency = join(root, 'src/value.virune');
		await writeFile(entry, 'import { value } from "./value.virune"\n\npub fn main() -> Unit {\n\tlet result: Int = value()\n}\n', 'utf8');
		await writeFile(dependency, 'pub fn value() -> Int => 1\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		await builder.build(root, { write: false });
		await writeFile(dependency, 'pub fn value() -> String => "changed"\n', 'utf8');
		const changed = await builder.build(root, { write: false });
		assert.equal(changed.stats.checkedModules, 2);
		assert.ok(changed.diagnostics.some(diagnostic => diagnostic.severity === 'error'));
	});
});

test('public imported signatures resolve chained aliases before checking the caller', async () => {
	await withProject(async root => {
		const source = join(root, 'src/main.virune');
		const provider = join(root, 'src/api.virune');
		const direct = [
			'pub record Box<T> { value: T }',
			'pub record Twin<T> { value: T }',
			'pub type Middle = Box<Int>',
			'pub type Intermediate = Middle',
			'pub type Chosen = Box<Int>',
			'pub type Tree = List<Tree>',
			'pub fn empty(input: Tree) -> Int => 1',
			'pub fn echo(input: List<Chosen>) -> List<Chosen> => input',
		].join('\n');
		for (const typeImports of [
			'import type { Box } from "./api.virune"',
			'import type { Box, Chosen, Intermediate, Middle } from "./api.virune"',
		]) {
			const files = new Map([
				[source, ['import { echo, empty } from "./api.virune"', typeImports,
					'pub fn main() -> Int => List.length(echo([Box { value: 7 }]))'].join('\n')],
				[provider, direct],
			]);
			const host = overlayHost(files);
			const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
			const builder = new IncrementalProjectBuilder();
			const baseline = await builder.build(root, { write: false, host });
			assert.deepEqual(baseline.diagnostics, []);
			const contents = (result: typeof baseline) => result.modules.map(module => module.output?.code);
			const chained = direct.replace('Chosen = Box<Int>', 'Chosen = Intermediate');
			for (const api of [chained, chained, chained.replace('Middle = Box<Int>', 'Middle = Twin<Int>'), chained]) {
				files.set(provider, api);
				const cold = await buildProject(root, { write: false, host });
				const warm = await builder.build(root, { write: false, host });
				assert.deepEqual(warm.diagnostics, cold.diagnostics);
				assert.deepEqual(contents(warm), contents(cold));
				if (api === chained) {
					assert.deepEqual(warm.diagnostics, []);
					assert.deepEqual(contents(warm), contents(baseline));
				} else {
					assert.deepEqual(warm.diagnostics.map(diagnostic => diagnostic.code), ['L2043']);
					assert.equal(warm.modules.find(module => module.source.path === source)?.output, undefined);
				}
			}
		}
	});
});

test('public re-exports invalidate callers only for reachable signature changes', async () => {
	await withProject(async root => {
		const source = join(root, 'src/main.virune');
		const provider = join(root, 'src/api.virune');
		const api = [
			'pub type Input = Int',
			'pub type Unrelated = Int',
			'pub fn echo(input: List<Input>) -> List<Input> => input',
		].join('\n');
		const files = new Map([
			[source, 'import { echo } from "./barrel.virune"\npub fn main() -> Int => List.length(echo([7]))\n'],
			[join(root, 'src/barrel.virune'), 'pub import { echo } from "./api.virune"\n'],
			[provider, api],
		]);
		const host = overlayHost(files);
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const distinct = api.replace('Input = Int', 'Input = String');
		for (const [edit, checked] of [
			[api, 3],
			[api.replace('Unrelated = Int', 'Unrelated = String'), 2],
			[distinct, 3],
			[distinct, 0],
			[api, 3],
		] as const) {
			files.set(provider, edit);
			const cold = await buildProject(root, { write: false, host });
			const warm = await builder.build(root, { write: false, host });
			assert.equal(warm.stats.checkedModules, checked);
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.modules.map(module => module.output?.code), cold.modules.map(module => module.output?.code));
			const client = warm.modules.find(module => module.source.path === source);
			if (edit === distinct) {
				assert.deepEqual(warm.diagnostics.map(diagnostic => diagnostic.code), ['L2043']);
				assert.equal(client?.output, undefined);
			} else {
				assert.deepEqual(warm.diagnostics, []);
				assert.ok(client?.output);
			}
		}
	});
});

test('public import closure preserves the order of recursive nominal declarations', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const api = join(root, 'src/api.virune');
		const host = overlayHost(new Map([
			[api, [
				'pub record Node<T> { children: List<Edge<T>> }',
				'pub record Edge<T> { target: Node<T>, value: T }',
			].join('\n')],
			[entry, [
				'import type { Node, Edge } from "./api.virune"',
				'pub fn depth(input: Edge<Int>) -> Int => List.length(input.target.children)',
			].join('\n')],
		]));
		const result = await buildProject(root, { write: false, host });
		assert.deepEqual(result.diagnostics, []);
		assert.ok(result.modules.find(module => module.source.path === entry)?.output);
	});
});

test('incremental checks bind package targets to each import, even when the same files stay reachable', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const pkg = join(root, 'node_modules/rows');
		const row = 'pub record Row { value: Int }\n';
		const files = new Map([
			[join(pkg, 'a.virune'), row],
			[join(pkg, 'b.virune'), row],
			[join(root, 'src/provider.virune'), 'import type { Row } from "rows/original"\ninternal fn get() -> Row => Row { value: 42 }\n'],
			[entry, [
				'import { get } from "./provider.virune"',
				'import type { Row as Left } from "rows/left"',
				'import type { Row as Right } from "rows/right"',
				'fn take(row: Left) -> Int => row.value',
				'pub fn run() -> Int => take(get())',
			].join('\n')],
		]);
		const host = overlayHost(files);
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const a = { virune: './a.virune' };
		const b = { virune: './b.virune' };
		for (const [left, right, checked] of [
			[a, b, 4], [a, b, 0], [b, a, 1], [b, a, 0], [a, b, 1],
			[a, undefined, 1], [undefined, a, 1],
		] as const) {
			files.set(join(pkg, 'package.json'), JSON.stringify({ exports: { './original': a, './left': left, './right': right } }));
			const cold = await buildProject(root, { write: false, host });
			const warm = await builder.build(root, { write: false, host });
			if (left !== undefined && right !== undefined) {
				assert.deepEqual(cold.diagnostics.map(item => item.code), left === a ? [] : ['L2043']);
			}
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.modules.map(module => module.output?.code), cold.modules.map(module => module.output?.code));
			assert.equal(warm.stats.checkedModules, checked);
		}
	});
});

test('public imports distinguish generic parameters from a nominal import alias', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const files = new Map([[join(root, 'src/api.virune'), [
			'pub record Row { code: Int }',
			'pub fn take<T>(row: Row, other: T) -> Int => row.code',
			'pub fn identity<Row>(item: Row) -> Row => item',
		].join('\n')]]);
		const host = overlayHost(files);
		for (const [call, codes] of [
			['take(T { code: 42 }, "other")', []],
			['take("not a row", "other")', ['L2043']],
			['identity(42)', []],
		] as const) {
			files.set(entry, 'import { Row as T, take, identity } from "./api.virune"\npub fn run() -> Int => ' + call + '\n');
			const result = await buildProject(root, { write: false, host });
			assert.deepEqual(result.diagnostics.map(item => item.code), codes, call);
			assert.equal(result.modules.find(module => module.source.path === entry)?.output !== undefined, codes.length === 0);
		}
	});
});

test('public re-exports preserve both field bindings of a generic record under an import alias', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const files = new Map([
			[join(root, 'src/api.virune'), [
				'pub record Row { code: Int }',
				'pub record Box<T> { row: Row, other: T }',
				'pub fn make() -> Box<String> => Box<String> { row: Row { code: 42 }, other: "other" }',
			].join('\n')],
			[join(root, 'src/barrel.virune'), 'pub import { Row as Item, make } from "./api.virune"\n'],
		]);
		const host = overlayHost(files);
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		for (const [body, codes] of [
			['Int => make().row.code', []],
			['String => make().row', ['L2043']],
			['String => make().other', []],
		] as const) {
			files.set(entry, 'import { Item as T, make } from "./barrel.virune"\npub fn run() -> ' + body + '\n');
			const cold = await buildProject(root, { write: false, host });
			assert.deepEqual(cold.diagnostics.map(item => item.code), codes, body);
			for (let repeat = 0; repeat < 2; repeat++) {
				const warm = await builder.build(root, { write: false, host });
				assert.deepEqual(warm.diagnostics, cold.diagnostics);
				assert.deepEqual(warm.modules.map(module => module.output), cold.modules.map(module => module.output));
			}
		}
	});
});

test('public signature reuse ignores expression-body diagnostic ranges', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		const provider = join(root, 'src/value.virune');
		const files = new Map([
			[entry, 'import { value } from "./barrel.virune"\npub fn main() -> Int => value()\n'],
			[join(root, 'src/barrel.virune'), 'pub import { value } from "./value.virune"\n'],
		]);
		const host = overlayHost(files);
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const prefix = 'fn unused() -> Int => 1\n';
		const signature = 'pub fn value() -> Int => ';
		const shifted = prefix.replace('=> 1', '=> 12345') + '// shifted 😀\r\n';
		const base = prefix + signature + '1\n';
		for (const [label, text, checked, errorBody] of [
			['cold', base, 3, null],
			['body length', prefix + signature + '(123)', 1, null],
			['preceding source length', shifted + signature + '(123)', 1, null],
			['bad body', shifted + signature + '(false)', 1, '(false)'],
			['move bad body', prefix + signature + '((false))', 1, '((false))'],
			['repair without signature change', base, 1, null],
			['change signature', prefix + 'pub fn value() -> String => "text"\n', 3, null],
			['restore signature', base, 3, null],
			['unchanged', base, 0, null],
		] as const) {
			files.set(provider, text);
			const options = { write: false, host };
			const warm = await builder.build(root, options);
			const fresh = await buildProject(root, options);
			assert.equal(warm.stats.checkedModules, checked, label);
			assert.equal(warm.stats.reusedCheckedModules, 3 - checked, label);
			assert.deepEqual(warm.diagnostics, fresh.diagnostics, label);
			assert.deepEqual(warm.modules.map(module => [module.source.path, module.diagnostics, module.output]), fresh.modules.map(module => [module.source.path, module.diagnostics, module.output]), label);
			if (errorBody !== null) {
				const diagnostic = warm.diagnostics.find(item => item.code === 'L2043');
				assert.ok(diagnostic, label);
				assert.equal(warm.modules.find(module => module.source.id === diagnostic.span.fileId)?.source.path, provider, label);
				const start = text.indexOf(errorBody);
				assert.deepEqual([diagnostic.span.start.offset, diagnostic.span.end.offset], [start, start + errorBody.length - 1], label);
			} else {
				assert.deepEqual(warm.diagnostics.map(item => item.code), label === 'change signature' ? ['L2043'] : [], label);
			}
		}
	});
});

test('an identical repeated type binding emits one JavaScript import specifier', async () => {
	await withProject(async root => {
		const entry = join(root, 'src/main.virune');
		await writeFile(join(root, 'src/model.virune'), 'pub enum Tag { A, B }\npub record Box { value: Tag }\n');
		for (const binding of ['Tag', 'Tag as Chosen']) {
			await writeFile(entry, `import { Box, ${binding}, ${binding} } from "./model.virune"\npub fn main() -> Int => 42\n`);
			const result = await buildProject(root, { write: false });
			assert.deepEqual(result.diagnostics.filter(value => value.severity === 'error'), []);
			const output = result.modules.find(value => value.source.path === entry)?.output;
			assert.ok(output);
			assert.deepEqual(output.code.split('\n').filter(line => line.includes('from "./model.js"')),
				[`import { Box, ${binding} } from "./model.js";`]);
		}
	});
});

test('accepted repeated imports execute through a public forwarding module', async () => {
	// Generated ESM must resolve the real workspace runtime.
	const parent = resolve('.cache');
	await mkdir(parent, { recursive: true });
	for (const binding of ['Tag', 'Tag as Chosen']) {
		await withProject(async root => {
			await writeFile(join(root, 'src/model.virune'), 'pub enum Tag { A, B }\npub record Box { value: Int }\n');
			await writeFile(join(root, 'src/bridge.virune'), 'pub import { Tag, Box } from "./model.virune"\n');
			await writeFile(join(root, 'src/main.virune'), `import { ${binding}, Box, ${binding} } from "./bridge.virune"\n@jsExport\npub fn run() -> Int => Box { value: 42 }.value\n`);
			const result = await buildProject(root, { write: true });
			assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
			const actual = await import(pathToFileURL(join(root, 'dist/main.js')).href);
			assert.equal(actual.run(), 42);
		}, parent);
	}
});

test('Virune imports of @jsExport functions retain native values through public aliases', async () => {
	const parent = resolve('.cache');
	await mkdir(parent, { recursive: true });
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), [
			'@jsExport',
			'pub fn source() -> Int? => Some(41)',
			'@jsExport',
			'pub fn identity(value: Int?) -> Int? => value',
			'@jsExport',
			'pub async fn later() -> Int? => Some(42)',
			'@jsExport',
			'pub async fn pause(ms: Int) -> Unit uses Task => await Task.sleep(Duration.milliseconds(ms))',
			'pub fn increment(value: Int) -> Int => value + 1',
		].join('\n') + '\n');
		await writeFile(join(root, 'src/bridge.virune'), 'pub import { source as debugValue, identity, increment } from "./model.virune"\n');
		await writeFile(join(root, 'src/api.virune'), 'pub import { debugValue as get, identity as copy, increment as add } from "./bridge.virune"\n');
		await writeFile(join(root, 'src/main.virune'), [
			'import { get, copy, add } from "./api.virune"',
			'import { source as original, later, pause } from "./model.virune"',
			'pub fn run() -> Int => match copy(get()) { Some(value) => add(value), None => 0 }',
			'pub fn direct() -> Int => match original() { Some(value) => value, None => 0 }',
			'pub async fn wait() -> Unit uses Task => await pause(1)',
			'pub async fn delayed() -> Int {',
			'\tlet result = await later()',
			'\treturn match result { Some(value) => value, None => 0 }',
			'}',
		].join('\n') + '\n');

		const result = await buildProject(root, { write: true });
		assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
		const entry = await import(pathToFileURL(join(root, 'dist/main.js')).href);
		const reason = new Error('cancel imported function');
		const cancelled = rootTaskContext(AbortSignal.abort(reason));
		await assert.rejects(entry.wait(cancelled), error => error instanceof TaskCancelledError && error.reason === reason);
		assert.equal(entry.direct(), 41);
		assert.equal(await entry.delayed(), 42);
		assert.equal(entry.run(), 42);
		const api = await import(pathToFileURL(join(root, 'dist/api.js')).href);
		const model = await import(pathToFileURL(join(root, 'dist/model.js')).href);
		assert.equal(api.get, model.source);
		assert.equal(api.copy, model.identity);
		assert.equal(api.get(), 41);
		assert.equal(api.copy(42), 42);
		assert.throws(() => api.copy('invalid'));
		assert.equal(await model.later(), 42);
		assert.equal(api.add(41), 42);
	}, parent);
});

test('imports from independently built @jsExport packages keep their public ESM names', async () => {
	const parent = resolve('.cache');
	await mkdir(parent, { recursive: true });
	await withProject(async root => {
		const library = join(root, 'node_modules/points');
		await mkdir(join(library, 'src'), { recursive: true });
		await writeFile(join(library, 'package.json'), JSON.stringify({
			name: 'points', type: 'module',
			exports: { '.': { virune: './src/main.virune', import: './dist/main.js' } },
		}));
		await writeFile(join(library, 'virune.json'), await readFile(join(root, 'virune.json')));
		await writeFile(join(library, 'src/main.virune'), '@jsExport\npub fn add(n: Int) -> Int => n + 1\n');
		const provider = await buildProject(library, { write: true });
		assert.deepEqual(provider.diagnostics.filter(item => item.severity === 'error'), []);

		await writeFile(join(root, 'src/api.virune'), 'pub import { add as advance } from "points"\n');
		await writeFile(join(root, 'src/main.virune'), [
			'import { add } from "points"',
			'import { advance } from "./api.virune"',
			'pub fn run() -> Int => advance(add(40))',
		].join('\n') + '\n');
		const consumer = await buildProject(root, { write: true });
		assert.deepEqual(consumer.diagnostics.filter(item => item.severity === 'error'), []);
		const entry = await import(pathToFileURL(join(root, 'dist/main.js')).href);
		assert.equal(entry.run(), 42);
		const api = await import(pathToFileURL(join(root, 'dist/api.js')).href);
		const external = await import(pathToFileURL(join(library, 'dist/main.js')).href);
		assert.equal(api.advance, external.add);
	}, parent);
});

test('an @jsExport alias can change its runtime link without changing its declaration', async () => {
	await withProject(async root => {
		const cache = new ProjectBuildCache();
		const main = join(root, 'src/main.virune');
		const files = new Map([
			[join(root, 'virune.json'), JSON.stringify({ sourceDir: '.' })],
			[join(root, 'node_modules/points/package.json'), JSON.stringify({ exports: { virune: './score.virune' } })],
			[join(root, 'node_modules/points/score.virune'), '@jsExport\npub fn score() -> Int => 42\n'],
			[main, 'import { read } from "./api.virune"\npub fn run() -> Int => read()\n'],
		]);
		const host = overlayHost(files);
		for (const source of ['points', '../node_modules/points/score.virune', 'points']) {
			files.set(join(root, 'src/api.virune'), 'pub import { score as read } from "' + source + '"\n');
			const warm = await buildProject(root, { host, write: false, incrementalCache: cache });
			const cold = await buildProject(root, { host, write: false });
			assert.deepEqual(warm.diagnostics, []);
			assert.deepEqual(warm.modules.map(item => item.output), cold.modules.map(item => item.output));
			const code = warm.modules.find(item => item.source.path === main)?.output?.code;
			assert.ok(code);
			assert.equal(code.includes('$virune_native_read'), source !== 'points');
		}
	});
});

test('incremental @jsExport links follow the requested bindings of unchanged providers', async () => {
	await withProject(async root => {
		const cache = new ProjectBuildCache();
		const provider = join(root, 'src/helper.virune');
		const entry = join(root, 'src/main.virune');
		const functions = '@jsExport\npub fn first() -> Int? => Some(1)\n@jsExport\npub fn second() -> Int? => Some(2)\npub fn other() -> Int => 3\n';
		const unwrapped = functions.replaceAll('@jsExport\n', '');
		for (const [name, source] of [
			['other', functions], ['first', functions], ['second', functions], ['second', functions],
			['second', unwrapped], ['second', functions], ['other', functions],
		] as const) {
			await writeFile(provider, source);
			const value = name === 'other' ? 'get()' : 'match get() { Some(n) => n, None => 0 }';
			await writeFile(entry, 'import { ' + name + ' as get } from "./helper.virune"\npub fn run() -> Int => ' + value + '\n');
			const warm = await buildProject(root, { write: false, incrementalCache: cache });
			const cold = await buildProject(root, { write: false });
			assert.deepEqual(warm.diagnostics, cold.diagnostics);
			assert.deepEqual(warm.diagnostics.filter(item => item.severity === 'error'), []);
			assert.deepEqual(warm.modules.map(item => item.output), cold.modules.map(item => item.output));
			const code = warm.modules.find(item => item.source.path === provider)?.output?.code;
			assert.ok(code);
			assert.equal(code.includes('$virune_native_first'), name === 'first');
			assert.equal(code.includes('$virune_native_second'), name === 'second' && source === functions);
		}
	});
});

test('repeated private type imports do not relax alias and public export conflicts', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub enum Tag { A, B }\n');
		for (const [declaration, code] of [
			['import { Tag, Tag as Other }', 'L4012'],
			['pub import { Tag, Tag }', 'L4016'],
		] as const) {
			const entry = join(root, 'src/main.virune');
			await writeFile(entry, `${declaration} from "./model.virune"\npub fn main() -> Int => 42\n`);
			const result = await buildProject(root, { write: false });
			assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error').map(item => item.code), [code]);
		}
	});
});

test('in-place builds preserve an existing JavaScript input and its source map', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'src/.' }));
		await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 7\n');
		const file = join(root, 'src/main.js');
		const original = 'export function main() { return 42 }\n';
		await writeFile(file, original);
		const result = await buildProject(root);
		assert.deepEqual(result.diagnostics.map(d => d.code), ['L4022']);
		assert.equal(await readFile(file, 'utf8'), original);
		await assert.rejects(readFile(file + '.map'), { code: 'ENOENT' });
	});
});

test('in-place builds replace only their own unchanged outputs', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'virune.json'), JSON.stringify({ sourceDir: 'src', outDir: 'src' }));
		const entry = join(root, 'src/main.virune');
		const file = join(root, 'src/main.js');
		const emit = async (value: number) => {
			await writeFile(entry, 'pub fn main() -> Int => ' + value + '\n');
			return buildProject(root);
		};
		for (const value of [1, 1, 2]) {
			const result = await emit(value);
			assert.deepEqual(result.diagnostics, []);
			assert.equal(await readFile(file, 'utf8'), result.modules[0]!.output!.code);
			assert.equal(await readFile(file + '.map', 'utf8'), result.modules[0]!.output!.map);
		}
		const prior = await readFile(file, 'utf8');
		await writeFile(file + '.map', 'edited\n');
		const rejected = await emit(3);
		assert.deepEqual(rejected.diagnostics.map(d => d.code), ['L4022']);
		assert.equal(await readFile(file, 'utf8'), prior);
		assert.equal(await readFile(file + '.map', 'utf8'), 'edited\n');
	});
});

test('in-place output planning preserves files edited between compilation and writing', async () => {
	for (const rebuild of [false, true]) {
		await withProject(async root => {
			await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'src', sourceMap: false }));
			const entry = join(root, 'src/main.virune');
			const output = join(root, 'src/main.js');
			if (rebuild) {
				await writeFile(entry, 'pub fn main() -> Int => 1\n');
				assert.deepEqual((await buildProject(root)).diagnostics, []);
			}
			await writeFile(entry, 'pub fn main() -> Int => 2\n');
			const key = Symbol.for('@virune/compiler/project-output-plan/v1');
			const options = { write: false, [key]: true };
			const result = await buildProject(root, options);
			const plan = await (result as typeof result & { readonly [key]: () => Promise<{ readonly diagnostics: readonly unknown[]; readonly write: () => Promise<void> }> })[key]();
			assert.deepEqual(plan.diagnostics, []);
			await writeFile(output, 'local edit\n');
			await assert.rejects(plan.write(), rebuild ? /Output changed during the build/u : { code: 'EEXIST' });
			assert.equal(await readFile(output, 'utf8'), 'local edit\n');
		});
	}
});

test('in-place builds can recover an invalid receipt without replacing edits', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'src', sourceMap: false }));
		const source = join(root, 'src/main.virune');
		const file = join(root, 'src/main.js');
		const cache = join(root, '.virune-cache/in-place-v1.json');
		await writeFile(source, 'pub fn main() -> Int => 1\n');
		assert.deepEqual((await buildProject(root)).diagnostics, []);
		const first = await readFile(file, 'utf8');
		for (const invalid of ['{', '[]', '{"key":3}']) {
			await writeFile(cache, invalid);
			await writeFile(source, 'pub fn main() -> Int => 2\n');
			assert.deepEqual((await buildProject(root)).diagnostics.map(d => d.code), ['L4022']);
			assert.equal(await readFile(file, 'utf8'), first);
			assert.equal(await readFile(cache, 'utf8'), invalid);
			await writeFile(source, 'pub fn main() -> Int => 1\n');
			assert.deepEqual((await buildProject(root)).diagnostics, []);
		}
		await writeFile(source, 'pub fn main() -> Int => 3\n');
		assert.deepEqual((await buildProject(root)).diagnostics, []);
		assert.notEqual(await readFile(file, 'utf8'), first);
	});
});

test('a parent outDir protects files that fall back inside the source tree through the project API', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: '.' }));
		await mkdir(join(root, 'src/src'));
		const entry = join(root, 'src/main.virune');
		const dependency = join(root, 'src/src/value.virune');
		await writeFile(entry, 'import { value } from "./src/value.virune"\npub fn main() -> Int => value()\n');
		await writeFile(dependency, 'pub fn value() -> Int => 7\n');
		const file = join(root, 'src/value.js');
		const original = 'export function value() { return 42 }\n';
		await writeFile(file, original);
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		for (let i = 0; i < 2; i++) {
			const result = await builder.build(root, { write: true });
			assert.deepEqual(result.diagnostics.map(item => item.code), ['L4022']);
			assert.equal(await readFile(file, 'utf8'), original);
			await assert.rejects(readFile(join(root, 'main.js')), { code: 'ENOENT' });
		}
	});
});

test('experimental project wrapper forwards its private output-plan capability', async () => {
	const key = Symbol.for('@virune/compiler/project-output-plan/v1');
	await withProject(async root => {
		await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 1\n');
		const { buildProject: experimentalBuild } = await import('../src/interop/checked-api.js');
		const key = Symbol.for('@virune/compiler/project-output-plan/v1');
		assert.equal((experimentalBuild as typeof experimentalBuild & { readonly [key]?: boolean })[key], true);
		const result = await experimentalBuild(root, { write: false, [key]: true } as { write: false; [key]: boolean });
		const descriptor = Object.getOwnPropertyDescriptor(result, key);
		assert.ok(descriptor);
		assert.equal(descriptor.enumerable, false);
		const plan = await descriptor.value();
		assert.deepEqual(plan.diagnostics, []);
		await plan.write();
		assert.match(await readFile(join(root, 'dist/main.js'), 'utf8'), /export function main/u);
	});
});
