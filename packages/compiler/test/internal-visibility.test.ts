import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { JsInteropProvider } from '../src/interop/types.js';
import { buildProject } from '../src/project/project.js';

const config = JSON.stringify({
	languageVersion: '1.0',
	platform: 'node',
	sourceDir: 'src',
	outDir: 'dist',
	entry: 'src/main.virune',
	target: 'es2022',
	sourceMap: true,
	sourcesContent: true,
});

const jsxValidationProvider: JsInteropProvider = {
	id: 'frontend-test',
	version: '1',
	generation: 1,
	resolveImport: () => { throw new Error('unexpected import'); },
	getProperty: () => undefined,
	resolveCall: () => undefined,
	resolveConstruct: () => undefined,
	getAwaitedType: () => undefined,
	display: () => '<unused>',
	resolveJsxUsage: () => ({ accepted: true }),
};

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
	await mkdir(resolve('.cache'), { recursive: true });
	const root = await mkdtemp(join(resolve('.cache'), 'internal-visibility-'));
	try {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'virune.json'), config, 'utf8');
		await run(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function errorCodes(result: Awaited<ReturnType<typeof buildProject>>): readonly string[] {
	return result.diagnostics.filter(item => item.severity === 'error').map(item => item.code);
}

test('same-project modules can import and execute an internal runtime binding', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/helper.virune'), 'internal fn add(value: Int) -> Int => value + 1\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'import { add } from "./helper.virune"\n\n@jsExport\npub fn run() -> Int {\n\treturn add(41)\n}\n', 'utf8');
		const result = await buildProject(root, { write: true });
		assert.deepEqual(errorCodes(result), []);
		const helper = result.modules.find(module => module.source.path === resolve(root, 'src/helper.virune'));
		assert.match(helper?.output?.code ?? '', /export function add\(/u);
		const loaded = await import(pathToFileURL(join(root, 'dist/main.js')).href) as { run(): number };
		assert.equal(loaded.run(), 42);
	});
});

test('same-project modules can import an internal component runtime binding', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/card.virune'), 'internal component Card(title: String) uses JavaScript {\n\treturn view {\n\t\tdiv() {\n\t\t\t{ title }\n\t\t}\n\t}\n}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'import { Card } from "./card.virune"\n\npub fn run() -> Unit {\n\treturn Unit\n}\n', 'utf8');
		const result = await buildProject(root, { write: false, jsInteropProvider: jsxValidationProvider });
		assert.deepEqual(errorCodes(result), []);
		const card = result.modules.find(module => module.source.path === resolve(root, 'src/card.virune'));
		const main = result.modules.find(module => module.source.path === resolve(root, 'src/main.virune'));
		assert.equal(card?.outputPath, resolve(root, 'dist/card.jsx'));
		assert.ok(main?.output?.code.includes('from "./card.jsx";'));
	});
});

test('private declarations remain unavailable to sibling modules', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/helper.virune'), 'fn secret() -> Int => 7\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'import { secret } from "./helper.virune"\n\npub fn run() -> Int {\n\treturn secret()\n}\n', 'utf8');
		const result = await buildProject(root, { write: false });
		assert.ok(errorCodes(result).includes('L4004'));
	});
});

test('pub import cannot promote an internal declaration', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/helper.virune'), 'internal fn secret() -> Int => 7\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'pub import { secret } from "./helper.virune"\n', 'utf8');
		const result = await buildProject(root, { write: false });
		assert.ok(errorCodes(result).includes('L4018'));
	});
});

test('signature visibility rejects lower-visibility nominal types', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/main.virune'), [
			'record Private {}',
			'internal record Internal {}',
			'pub record Public {}',
			'',
			'pub fn publicLeak(value: Internal) -> Unit {',
			'\treturn Unit',
			'}',
			'',
			'internal fn internalLeak(value: Private) -> Unit {',
			'\treturn Unit',
			'}',
			'',
			'internal fn valid(first: Internal, second: Public) -> Unit {',
			'\treturn Unit',
			'}',
			'',
		].join('\n'), 'utf8');
		const result = await buildProject(root, { write: false });
		const visibilityErrors = result.diagnostics.filter(item => item.code === 'L4010');
		assert.deepEqual(visibilityErrors.map(item => item.message).sort(), [
			'Internal declaration internalLeak exposes private type Private',
			'Public declaration publicLeak exposes internal type Internal',
		]);
	});
});

test('public signatures reject imported internal types without rejecting imported public types', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/types.virune'), 'internal record Internal {}\n\npub record Public {}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), [
			'import { Internal as SharedInternal, Public as SharedPublic } from "./types.virune"',
			'',
			'pub fn leak(value: SharedInternal) -> Unit {',
			'\treturn Unit',
			'}',
			'',
			'pub fn valid(value: SharedPublic) -> Unit {',
			'\treturn Unit',
			'}',
			'',
		].join('\n'), 'utf8');
		const result = await buildProject(root, { write: false });
		const visibilityErrors = result.diagnostics.filter(item => item.code === 'L4010');
		assert.deepEqual(visibilityErrors.map(item => item.message), [
			'Public declaration leak exposes internal type SharedInternal',
		]);
	});
});

test('dependency internal declarations stay hidden from the package consumer', async () => {
	await withProject(async root => {
		const packageRoot = join(root, 'node_modules/example-internal');
		await mkdir(join(packageRoot, 'src'), { recursive: true });
		await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'example-internal', virune: 'src/index.virune' }), 'utf8');
		await writeFile(join(packageRoot, 'src/index.virune'), 'internal fn secret() -> Int => 7\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'import { secret } from "example-internal"\n\npub fn run() -> Int {\n\treturn secret()\n}\n', 'utf8');
		const result = await buildProject(root, { write: false });
		assert.ok(errorCodes(result).includes('L4004'));
	});
});

test('dependency internal components stay hidden from the package consumer', async () => {
	await withProject(async root => {
		const packageRoot = join(root, 'node_modules/example-internal-component');
		await mkdir(join(packageRoot, 'src'), { recursive: true });
		await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'example-internal-component', virune: 'src/index.virune' }), 'utf8');
		await writeFile(join(packageRoot, 'src/index.virune'), 'internal component Card() uses JavaScript {\n\treturn view {\n\t\tdiv()\n\t}\n}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'import { Card } from "example-internal-component"\n\npub fn run() -> Unit {\n\treturn Unit\n}\n', 'utf8');
		const result = await buildProject(root, { write: false });
		assert.ok(errorCodes(result).includes('L4004'));
	});
});

test('installed package modules can use their own internal declarations', async () => {
	await withProject(async root => {
		const packageRoot = join(root, 'node_modules/example-internal');
		await mkdir(join(packageRoot, 'src'), { recursive: true });
		await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'example-internal', virune: 'src/index.virune' }), 'utf8');
		await writeFile(join(packageRoot, 'src/helper.virune'), 'internal fn increment(value: Int) -> Int => value + 1\n', 'utf8');
		await writeFile(join(packageRoot, 'src/index.virune'), 'import { increment } from "./helper.virune"\n\npub fn answer() -> Int {\n\treturn increment(41)\n}\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'import { answer } from "example-internal"\n\npub fn run() -> Int {\n\treturn answer()\n}\n', 'utf8');
		const result = await buildProject(root, { write: false });
		assert.deepEqual(errorCodes(result), []);
	});
});

test('internal import syntax is rejected instead of becoming a normal import', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/helper.virune'), 'pub fn value() -> Int => 1\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'internal import { value } from "./helper.virune"\n', 'utf8');
		const result = await buildProject(root, { write: false });
		assert.ok(errorCodes(result).includes('L4019'));
	});
});

test('@jsExport remains restricted to published public functions', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/main.virune'), '@jsExport\ninternal fn exposed() -> Int => 1\n', 'utf8');
		const result = await buildProject(root, { write: false });
		assert.ok(errorCodes(result).includes('L2053'));
	});
});

test('internal signatures keep the origin of types imported through different paths', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub record Token { value: Int }\n', 'utf8');
		await writeFile(join(root, 'src/other.virune'), 'pub record Token { value: Int }\n', 'utf8');
		await writeFile(join(root, 'src/reexport.virune'), 'pub import type { Token as Shared } from "./model.virune"\n', 'utf8');
		await writeFile(join(root, 'src/producer.virune'), 'import { Token } from "./model.virune"\ninternal fn read() -> Token => Token { value: 42 }\n', 'utf8');
		await writeFile(join(root, 'src/consumer.virune'), 'import type { Shared as Input } from "./reexport.virune"\ninternal fn use(token: Input) -> Int => token.value\n', 'utf8');

		const entry = join(root, 'src/main.virune');
		const imports = 'import { read } from "./producer.virune"\nimport { use } from "./consumer.virune"\n';
		await writeFile(entry, imports + '@jsExport\npub fn run() -> Int => use(read())\n', 'utf8');
		const accepted = await buildProject(root, { write: true });
		assert.deepEqual(errorCodes(accepted), []);
		const loaded = await import(pathToFileURL(join(root, 'dist/main.js')).href) as { run(): number };
		assert.equal(loaded.run(), 42);

		await writeFile(entry, imports + 'pub fn run() -> Int {\n let value: Token = read()\n return use(value)\n}\n', 'utf8');
		assert.ok(errorCodes(await buildProject(root, { write: false })).includes('L2040'));

		await writeFile(entry, imports + 'import { Token } from "./other.virune"\npub fn run() -> Int => use(Token { value: 42 })\n', 'utf8');
		const mismatch = await buildProject(root, { write: false });
		assert.deepEqual(errorCodes(mismatch), ['L2043']);
		assert.equal(mismatch.diagnostics.find(item => item.code === 'L2043')?.message, 'Token cannot be used as Token');

		await writeFile(entry, imports + 'import type { Token } from "./model.virune"\npub fn run() -> Int {\n let value: Token = read()\n return use(value)\n}\n', 'utf8');
		assert.deepEqual(errorCodes(await buildProject(root, { write: false })), []);
	});
});

test('internal signatures follow transitive generic fields and invalidate their consumers on edits', async () => {
	await withProject(async root => {
		const model = join(root, 'src/model.virune');
		await writeFile(model, 'pub record Token { value: Int }\n', 'utf8');
		await writeFile(join(root, 'src/box.virune'), 'pub record Box<T> { item: T }\n', 'utf8');
		await writeFile(join(root, 'src/producer.virune'), [
			'import { Token } from "./model.virune"',
			'import { Box } from "./box.virune"',
			'internal type Wrapped = Box<Token>',
			'internal fn read() -> Wrapped => Box { item: Token { value: 42 } }',
			'',
		].join('\n'), 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'import { read } from "./producer.virune"\npub fn run() -> Int => read().item.value\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		assert.deepEqual(errorCodes(await builder.build(root, { write: false })), []);
		assert.equal((await builder.build(root, { write: false })).stats.reusedCheckedModules, 4);
		await writeFile(model, 'pub record Token { value: String }\n', 'utf8');
		const changed = await builder.build(root, { write: false });
		const fresh = await buildProject(root, { write: false });
		assert.ok(errorCodes(changed).includes('L2043'));
		assert.deepEqual(errorCodes(changed), errorCodes(fresh));
		assert.ok(changed.diagnostics.some(item => item.code === 'L2043' && item.span.fileId === changed.modules.find(m => m.source.path === resolve(root, 'src/main.virune'))?.source.id));
	});
});

test('internal signatures resolve a record through a shared enum payload', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/value.virune'), 'pub record Value { count: Int }\n', 'utf8');
		await writeFile(join(root, 'src/producer.virune'), [
			'import { Value } from "./value.virune"',
			'internal enum Packet { Data(Value), Empty }',
			'internal fn read() -> Packet => Packet.Data(Value { count: 42 })',
			'',
		].join('\n'), 'utf8');
		await writeFile(join(root, 'src/main.virune'), [
			'import { read } from "./producer.virune"',
			'@jsExport',
			'pub fn run() -> Int => match read() { Data(value) => value.count, Empty => 0 }',
			'',
		].join('\n'), 'utf8');
		const result = await buildProject(root, { write: true });
		assert.deepEqual(errorCodes(result), []);
		const loaded = await import(pathToFileURL(join(root, 'dist/main.js')).href) as { run(): number };
		assert.equal(loaded.run(), 42);
	});
});

test('an explicit enum import shares its declaration with an internal function signature', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/producer.virune'), 'pub enum Packet { Data(Int) }\ninternal fn read() -> Packet => Packet.Data(42)\n', 'utf8');
		for (const bindings of ['Packet, read', 'read, Packet']) {
			await writeFile(join(root, 'src/main.virune'), `import { ${bindings} } from "./producer.virune"\npub fn run() -> Int => match read() { Data(n) => n }\n`, 'utf8');
			assert.deepEqual(errorCodes(await buildProject(root, { write: false })), []);
		}
	});
});

test('internal newtype signatures retain the private representation without exposing its name', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/producer.virune'), 'record Hidden { value: Int }\ninternal newtype Handle = Hidden\ninternal fn pass(value: Handle) -> Handle => value\n', 'utf8');
		const main = join(root, 'src/main.virune');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		for (const local of ['', 'record Hidden { value: String }\n']) {
			await writeFile(main, 'import { pass } from "./producer.virune"\n' + local + 'pub fn run() -> Int => 42\n', 'utf8');
			assert.deepEqual(errorCodes(await buildProject(root, { write: false })), []);
			assert.deepEqual(errorCodes(await builder.build(root, { write: false })), []);
			const warm = await builder.build(root, { write: false });
			assert.deepEqual(errorCodes(warm), []);
			assert.equal(warm.stats.reusedCheckedModules, 2);
		}
		await writeFile(main, 'import { pass } from "./producer.virune"\npub fn run(value: Hidden) -> Int => 42\n', 'utf8');
		assert.ok(errorCodes(await buildProject(root, { write: false })).includes('L2040'));
	});
});

test('incremental reuse preserves diagnostics from import binding', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/producer.virune'), 'fn unavailable() -> Int => 42\n', 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'import { unavailable } from "./producer.virune"\npub fn run() -> Int => 42\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const fresh = await builder.build(root, { write: false });
		assert.ok(errorCodes(fresh).includes('L4004'));
		const reused = await builder.build(root, { write: false });
		assert.equal(reused.stats.reusedCheckedModules, 2);
		assert.deepEqual(reused.diagnostics, fresh.diagnostics);
	});
});

test('internal signatures do not capture a caller type alias as a type parameter', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub record Token { value: Int }\n', 'utf8');
		await writeFile(join(root, 'src/helper.virune'), 'import type { Token } from "./model.virune"\ninternal fn take<T>(token: Token, other: T) -> Int => token.value\n', 'utf8');
		const main = join(root, 'src/main.virune');
		const imports = 'import type { Token as T } from "./model.virune"\nimport { take } from "./helper.virune"\n';
		await writeFile(main, imports + 'pub fn run() -> Int => take(T { value: 42 }, "text")\n', 'utf8');
		assert.deepEqual(errorCodes(await buildProject(root, { write: false })), []);
		await writeFile(main, imports + 'pub fn run() -> Int => take("not a token", "text")\n', 'utf8');
		assert.deepEqual(errorCodes(await buildProject(root, { write: false })), ['L2043']);
	});
});

test('internal signature dependencies preserve bindings inside a generic record', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub record Token { value: Int }\n', 'utf8');
		await writeFile(join(root, 'src/helper.virune'), [
			'import type { Token } from "./model.virune"',
			'internal record Envelope<T> { token: Token, other: T }',
			'internal fn wrap(token: Token, other: String) -> Envelope<String> => Envelope<String> { token: token, other: other }',
			'',
		].join('\n'), 'utf8');
		const main = join(root, 'src/main.virune');
		const imports = 'import type { Token as T } from "./model.virune"\nimport { wrap } from "./helper.virune"\n';
		await writeFile(main, imports + 'pub fn run() -> Int => wrap(T { value: 42 }, "text").token.value\n', 'utf8');
		assert.deepEqual(errorCodes(await buildProject(root, { write: false })), []);
		await writeFile(main, imports + 'pub fn run() -> String => wrap(T { value: 42 }, "text").token\n', 'utf8');
		assert.deepEqual(errorCodes(await buildProject(root, { write: false })), ['L2043']);
	});
});

test('implicit enum dependencies do not bind constructors in the caller', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub enum Packet<T> { Data(T), Empty }\npub fn make() -> Packet<Int> => Data(42)\n', 'utf8');
		await writeFile(join(root, 'src/helper.virune'), [
			'import { Packet, make } from "./model.virune"',
			'internal record Envelope { packet: Packet<Int> }',
			'internal fn read() -> Envelope => Envelope { packet: make() }',
			'',
		].join('\n'), 'utf8');
		const main = join(root, 'src/main.virune');
		const imports = 'import { read } from "./helper.virune"\n';
		for (const local of ['', 'fn Data(message: String) -> String => message\n', 'enum Other { Data(String) }\n']) {
			await writeFile(main, imports + local + '@jsExport\npub fn run() -> Int => match read().packet { Data(n) => n, Empty => 0 }\n', 'utf8');
			assert.deepEqual(errorCodes(await buildProject(root, { write: true })), []);
		}
		const loaded = await import(pathToFileURL(join(root, 'dist/main.js')).href) as { run(): number };
		assert.equal(loaded.run(), 42);
		await writeFile(main, imports + 'pub fn run() -> Int {\n\tlet value = Data(42)\n\treturn 0\n}\n', 'utf8');
		assert.ok(errorCodes(await buildProject(root, { write: false })).includes('L1010'));
		await writeFile(main, imports + 'pub fn run() -> Int => match read().packet { Data(n) => n }\n', 'utf8');
		assert.deepEqual(errorCodes(await buildProject(root, { write: false })), ['L3004']);
	});
});

test('coverage combines record fields across import aliases of the same declaration', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), [
			'pub record Box { b: Bool }',
			'pub fn make() -> Box => Box { b: false }',
			'',
		].join('\n'));
		const caller = [
			'import { Box as Left, make } from "./model.virune"',
			'import { Box as Right } from "./model.virune"',
			'fn read(x: Left) -> Int => match x { Left { b: true } => 0, Right { b: false } => 20 }',
			'fn nested(x: Right?) -> Int => match x { Some(Right { b: true }) => 0, Some(Left { b: false }) => 22, None => 0 }',
			'pub fn run() -> Int => read(make()) + nested(Some(make()))',
			'',
		].join('\n');
		await writeFile(join(root, 'src/main.virune'), caller);
		const complete = await buildProject(root, { write: true });
		assert.deepEqual(errorCodes(complete), []);
		const loaded = await import(pathToFileURL(join(root, 'dist/main.js')).href) as { run(): number };
		assert.equal(loaded.run(), 42);

		await writeFile(join(root, 'src/main.virune'), caller.replaceAll('b: false', 'b: true'));
		const partial = await buildProject(root, { write: false });
		assert.deepEqual(errorCodes(partial), ['L3004', 'L3004']);
	});
});

test('nested constructor coverage follows imported signature changes during incremental checking', async () => {
	await withProject(async root => {
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		await writeFile(join(root, 'src/bridge.virune'), [
			'import { make, Packet, Status } from "./model.virune"',
			'internal fn read() -> Packet<Status> => make()',
			'',
		].join('\n'));
		await writeFile(join(root, 'src/main.virune'), [
			'import { read } from "./bridge.virune"',
			'enum Other { Open, Closed }',
			'pub fn main() -> Int => match read() { Data(Open) => 0, Data(Closed) => 42, Empty => 3 }',
			'',
		].join('\n'));
		for (const extra of ['', ', Later', '']) {
			await writeFile(join(root, 'src/model.virune'), [
				`pub enum Status { Open, Closed${extra} }`,
				'pub enum Packet<T> { Data(T), Empty }',
				'pub fn make() -> Packet<Status> => Data(Closed)',
				'',
			].join('\n'));
			const fresh = await buildProject(root, { write: false });
			const warm = await builder.build(root, { write: false });
			assert.deepEqual(errorCodes(fresh), extra ? ['L3004'] : []);
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			assert.deepEqual(warm.modules.map(item => item.output?.code), fresh.modules.map(item => item.output?.code));
		}
	});
});

test('explicit enum imports retain their constructor visibility', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub enum Packet { Data(Int) }\n', 'utf8');
		await writeFile(join(root, 'src/helper.virune'), 'import { Packet } from "./model.virune"\ninternal fn read() -> Packet => Packet.Data(42)\n', 'utf8');
		const main = join(root, 'src/main.virune');
		const imports = 'import { read } from "./helper.virune"\n';
		await writeFile(main, imports + 'import { Packet } from "./model.virune"\npub fn run() -> Int => match Packet.Data(42) { Data(n) => n }\n', 'utf8');
		assert.deepEqual(errorCodes(await buildProject(root, { write: false })), []);
		await writeFile(main, imports + 'import type { Packet } from "./model.virune"\npub fn run() -> Int => match read() { Data(n) => n }\n', 'utf8');
		assert.deepEqual(errorCodes(await buildProject(root, { write: false })), []);
		await writeFile(main, imports + 'import type { Packet } from "./model.virune"\npub fn run() -> Int => match Packet.Data(42) { Data(n) => n }\n', 'utf8');
		assert.deepEqual(errorCodes(await buildProject(root, { write: false })), ['L1012']);
	});
});

test('imported public return annotations cannot bind to a consumer record of the same name', async () => {
	await withProject(async root => {
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		await writeFile(join(root, 'src/model.virune'), 'pub record Token { value: Int }\n');
		const lexer = join(root, 'src/lexer.virune');
		const source = 'import { Token as Lexeme } from "./model.virune"\n'
			+ 'pub fn scan() -> Lexeme => Lexeme { value: 42 }\n';
		const binding = 'import { scan } from "./lexer.virune"';
		for (const local of ['', 'record Lexeme { value: Bool }\n']) {
			await writeFile(join(root, 'src/main.virune'), binding + '\n' + local + 'pub fn main() -> Int => scan().value\n');
			for (const visible of [true, false, true]) {
				await writeFile(lexer, visible ? source : source.replace('pub fn', 'internal fn'));
				const fresh = await buildProject(root, { write: false });
				const warm = await builder.build(root, { write: false });
				assert.deepEqual(warm.diagnostics, fresh.diagnostics);
				assert.deepEqual(warm.modules.map(item => item.output?.code), fresh.modules.map(item => item.output?.code));
				assert.deepEqual([...errorCodes(fresh)].sort(), visible ? ['L2014', 'L4011'] : []);
				if (visible) {
					const item = fresh.diagnostics.find(d => d.code === 'L4011')!;
					assert.match(item.message, /Lexeme/);
					assert.equal(item.span.start.offset, binding.indexOf('scan'));
					assert.equal(binding.slice(item.span.start.offset, item.span.end.offset + 1), 'scan');
				}
			}
		}
	});
});

test('unavailable alias targets stay in the declaring module across imports and repair', async () => {
	await withProject(async root => {
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const compare = async () => {
			const fresh = await buildProject(root, { write: false });
			const warm = await builder.build(root, { write: false });
			assert.deepEqual(warm.diagnostics, fresh.diagnostics);
			assert.deepEqual(warm.modules.map(item => item.output?.code), fresh.modules.map(item => item.output?.code));
			return fresh;
		};
		const model = join(root, 'src/model.virune');
		const source = 'pub type ResultId = Base\npub type Base = Missing\n';
		for (const local of ['', 'record Missing { value: Bool }\n']) {
			await writeFile(join(root, 'src/main.virune'), 'import type { ResultId as Id } from "./model.virune"\n'
				+ local + 'fn value() -> Id => 42\npub fn main() -> Int => 42\n');
			await writeFile(model, source);
			const rejected = await compare();
			assert.deepEqual([...errorCodes(rejected)].sort(), ['L2040', 'L4011']);
			const unknown = rejected.diagnostics.find(item => item.code === 'L2040')!;
			assert.equal(unknown.span.start.offset, source.indexOf('Missing'));
			await writeFile(model, source.replace('Missing', 'Int'));
			const repaired = await compare();
			assert.deepEqual(errorCodes(repaired), []);
		}
	});
});

test('rejected imports diagnose each unavailable function annotation once', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'record Ticket { value: Int }\n');
		for (const keyword of ['import', 'import type']) {
			const text = keyword + ' { Ticket as Pass } from "./model.virune"\n'
				+ 'fn get(t: Pass) -> Int => t.value\n'
				+ 'fn echo(t: Pass) -> Pass => t\n'
				+ 'pub fn main() -> Int => 42\n';
			await writeFile(join(root, 'src/main.virune'), text);
			const result = await buildProject(root, { write: false });
			const unknown = result.diagnostics.filter(item => item.code === 'L2040');
			assert.deepEqual(unknown.map(item => item.span.start.offset).sort((a, b) => a - b),
				[...text.matchAll(/Pass/gu)].slice(1).map(item => item.index));
			assert.deepEqual([...errorCodes(result)].sort(), ['L2014', 'L2040', 'L2040', 'L2040', 'L4004']);
		}
	});
});

test('tuple signatures resolve their elements in the declaring module', async () => {
	for (const visibility of ['pub', 'internal']) {
		await withProject(async root => {
			await writeFile(join(root, 'src/helper.virune'), [
				visibility + ' record Item { value: Int }',
				visibility + ' fn pair(n: Int) -> (String, (Item, Int)) => ("x", (Item { value: n }, 1))',
				visibility + ' fn read(p: (String, (Item, Int))) -> Int {\n return match p { (_, (item, n)) => item.value + n }\n}',
			].join('\n') + '\n');
			await writeFile(join(root, 'src/main.virune'), [
				'import { pair, read } from "./helper.virune"',
				'record Item { value: String }',
				'@jsExport',
				'pub fn run() -> Int => read(pair(41))',
			].join('\n') + '\n');
			const result = await buildProject(root, { write: true });
			assert.deepEqual(errorCodes(result), [], JSON.stringify(result.diagnostics));
			const loaded = await import(pathToFileURL(join(root, 'dist/main.js')).href) as { run(): number };
			assert.equal(loaded.run(), 42);
		});
	}
});

test('tuple signatures still reject an unavailable element and exposure of a private type', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/helper.virune'), [
			'record Secret { value: Int }',
			'pub fn read(p: (String, (Secret, Int))) -> Int => 0',
			'internal fn hidden(p: (String, Missing)) -> Int => 0',
		].join('\n') + '\n');
		await writeFile(join(root, 'src/main.virune'), 'import { read, hidden } from "./helper.virune"\n');
		const result = await buildProject(root, { write: false });
		assert.ok(result.diagnostics.some(d => d.code === 'L4010' && d.message.includes('Secret')));
		assert.ok(result.diagnostics.some(d => d.code === 'L4011' && d.message.includes('Missing')));
		assert.equal(result.diagnostics.some(d => d.message.includes('$Tuple')), false);
	});
});

test('type-only re-exports preserve record identity without inventing runtime bindings', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub record Token { value: Int }\npub enum Kind { Ready }\n');
		await writeFile(join(root, 'src/bridge.virune'), 'pub import type { Token as Shared, Kind } from "./model.virune"\npub fn answer() -> Int => 42\n');
		await writeFile(join(root, 'src/public.virune'), 'pub import { Shared as Input, Kind, answer } from "./bridge.virune"\n');
		const entry = join(root, 'src/main.virune');
		await writeFile(entry, 'import { Input, answer } from "./public.virune"\n@jsExport\npub fn run() -> Int => Input { value: answer() }.value\n');
		const build = await buildProject(root, { write: true });
		assert.deepEqual(build.diagnostics.filter(item => item.severity === 'error'), []);
		const loaded = await import(pathToFileURL(join(root, 'dist/main.js')).href);
		assert.equal(loaded.run(), 42);
		await writeFile(entry, 'import { Kind } from "./public.virune"\npub fn run() -> Kind => Kind.Ready\n');
		const invalid = await buildProject(root, { write: false });
		assert.ok(invalid.diagnostics.some(item => item.code === 'L1012'), JSON.stringify(invalid.diagnostics));
	});
});

test('incremental re-export checks invalidate downstream enum uses when only type visibility changes', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub enum Kind { Ready }\n');
		await writeFile(join(root, 'src/public.virune'), 'pub import { Kind } from "./bridge.virune"\n');
		await writeFile(join(root, 'src/main.virune'), 'import { Kind } from "./public.virune"\npub fn run() -> Kind => Kind.Ready\n');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		for (const typeOnly of [false, true, true, false, false]) {
			await writeFile(join(root, 'src/bridge.virune'), `pub import ${typeOnly ? 'type ' : ''}{ Kind } from "./model.virune"\n`);
			const fresh = await buildProject(root, { write: false });
			const checked = await builder.build(root, { write: false });
			assert.deepEqual(errorCodes(fresh), typeOnly ? ['L1012'] : []);
			assert.deepEqual(checked.diagnostics, fresh.diagnostics);
			assert.deepEqual(checked.modules.map(m => [m.outputPath, m.output]), fresh.modules.map(m => [m.outputPath, m.output]));
		}
	});
});

test('Virune named imports use the emitted name at each forwarding edge', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub fn value() -> Int => 42\npub record Token { value: Int }\n');
		await writeFile(join(root, 'src/bridge.virune'), 'pub import { value as class, Token as default } from "./model.virune"\n');
		await writeFile(join(root, 'src/public.virune'), 'pub import { class, default as Item } from "./bridge.virune"\n');
		await writeFile(join(root, 'src/main.virune'), 'import { class as answer, Item } from "./public.virune"\n@jsExport\npub fn run() -> Int => Item { value: answer() }.value\n');
		const result = await buildProject(root, { write: true });
		assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
		const loaded = await import(pathToFileURL(join(root, 'dist/main.js')).href);
		assert.equal(loaded.run(), 42);
	});
});

test('internal signature diagnostics render declared names inside wrappers and preserve explicit aliases', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub record Token { value: Int }\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		for (const [annotation, display] of [['List<Token>', 'List<Token>'], ['Token?', 'Option<Token>'], ['List<Token>?', 'Option<List<Token>>']] as const) {
			await writeFile(join(root, 'src/consumer.virune'), `import { Token } from "./model.virune"\ninternal fn consume(value: ${annotation}) -> Int => 42\n`, 'utf8');
			for (const alias of ['', 'Input']) {
				const prefix = alias ? 'import type { Token as Input } from "./model.virune"\n' : '';
				await writeFile(join(root, 'src/main.virune'), prefix + 'import { consume } from "./consumer.virune"\npub fn run() -> Int => consume(42)\n', 'utf8');
				const fresh = await buildProject(root, { write: false });
				assert.deepEqual(errorCodes(fresh), ['L2043']);
				assert.equal(fresh.diagnostics.find(item => item.code === 'L2043')?.message, 'Int cannot be used as ' + display.replace('Token', alias || 'Token'));
				for (let attempt = 0; attempt < 2; attempt++) {
					const warm = await builder.build(root, { write: false });
					assert.deepEqual(warm.diagnostics, fresh.diagnostics);
				}
			}
		}
	});
});

test('hidden nominal types with the same declared name remain distinct in nested L2043 diagnostics', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub record Token { value: Int }\n', 'utf8');
		await writeFile(join(root, 'src/other.virune'), 'pub record Token { value: Int }\n', 'utf8');
		await writeFile(join(root, 'src/consumer.virune'), 'import { Token } from "./model.virune"\ninternal fn consume(value: List<Token>) -> Int => 42\n', 'utf8');
		const producer = join(root, 'src/producer.virune');
		const source = (path: string) => `import { Token } from "${path}"\ninternal fn produce() -> List<Token> => [Token { value: 7 }]\n`;
		await writeFile(producer, source('./other.virune'), 'utf8');
		await writeFile(join(root, 'src/main.virune'), 'import { consume } from "./consumer.virune"\nimport { produce } from "./producer.virune"\npub fn run() -> Int => consume(produce())\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const rejected = await buildProject(root, { write: false });
		assert.deepEqual(errorCodes(rejected), ['L2043']);
		// The source spellings coincide, but distinct declarations still reject.
		assert.equal(rejected.diagnostics.find(item => item.code === 'L2043')?.message, 'List<Token> cannot be used as List<Token>');
		for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual((await builder.build(root, { write: false })).diagnostics, rejected.diagnostics);
		await writeFile(producer, source('./model.virune'), 'utf8');
		const repaired = await buildProject(root, { write: false });
		assert.deepEqual(errorCodes(repaired), []);
		for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual((await builder.build(root, { write: false })).diagnostics, repaired.diagnostics);
	});
});

test('field and variant diagnostics use the declared spelling through hidden internal return types', async () => {
	await withProject(async root => {
		await writeFile(join(root, 'src/model.virune'), 'pub enum Kind { Active, Idle(Int) }\npub record Item { kind: Kind, kinds: List<Kind> }\n', 'utf8');
		await writeFile(join(root, 'src/provider.virune'), 'import { Item, Kind } from "./model.virune"\ninternal fn read() -> Item => Item { kind: Kind.Active, kinds: [Kind.Active] }\n', 'utf8');
		const { IncrementalProjectBuilder } = await import('../src/project/incremental.js');
		const builder = new IncrementalProjectBuilder();
		const main = join(root, 'src/main.virune');
		for (const alias of ['', 'Input', '']) {
			const name = alias || 'Kind';
			const prefix = alias ? 'import type { Kind as Input } from "./model.virune"\n' : '';
			const source = (expression: string) => prefix + 'import { read } from "./provider.virune"\npub fn run() -> Int => ' + expression + '\n';
			for (const [expression, code, message] of [
				['match read().kind { Unknown(n) => 0, _ => 0 }', 'L2031', `Variant Unknown does not belong to ${name}`],
				['read().kind.missing', 'L2014', `Type ${name} has no field missing`],
				['read().kinds.missing', 'L2014', `Type List<${name}> has no field missing`],
			] as const) {
				await writeFile(main, source(expression), 'utf8');
				const fresh = await buildProject(root, { write: false });
				assert.deepEqual(errorCodes(fresh), [code]);
				assert.equal(fresh.diagnostics.find(item => item.code === code)?.message, message);
				for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual((await builder.build(root, { write: false })).diagnostics, fresh.diagnostics);
			}
			await writeFile(main, source('match read().kind { Active => 42, Idle(n) => n }'), 'utf8');
			const accepted = await buildProject(root, { write: false });
			assert.deepEqual(errorCodes(accepted), []);
			for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual((await builder.build(root, { write: false })).diagnostics, accepted.diagnostics);
		}
	});
});
