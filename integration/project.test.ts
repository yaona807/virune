import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, open, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { buildProject } from '@virune/compiler/experimental';
import { ResourceCleanupError, TaskCancelledError, rootTaskContext, type TaskContext } from '@virune/runtime';

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const temporaryRoot = join(repositoryRoot, '.test-tmp');

const config = (platform: 'node' | 'browser' | 'neutral' = 'node') => ({
	languageVersion: '1.0', platform, sourceDir: 'src', outDir: 'dist', entry: 'src/main.virune', target: 'es2022', sourceMap: true, sourcesContent: true,
});

async function project(files: Readonly<Record<string, string>>, platform: 'node' | 'browser' | 'neutral' = 'node'): Promise<string> {
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'virune-'));
	await writeFile(join(root, 'virune.json'), JSON.stringify(config(platform)));
	for (const [name, text] of Object.entries(files)) {
		const path = join(root, 'src', name);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, text);
	}
	return root;
}

function errors(result: Awaited<ReturnType<typeof buildProject>>): readonly string[] {
	return result.diagnostics.filter(item => item.severity === 'error').map(item => `${item.code}:${item.message}`);
}

test('buildProject emits an ES module and traceable source map', async () => {
	const root = await project({ 'main.virune': 'pub fn main() -> Unit uses Console {\n\tConsole.print("hello")\n\treturn Unit\n}\n' });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const js = await readFile(join(root, 'dist/main.js'), 'utf8');
	assert.match(js, /export function main/);
	const map = new TraceMap(await readFile(join(root, 'dist/main.js.map'), 'utf8'));
	const generatedLine = js.split('\n').findIndex(line => line.includes('console.log')) + 1;
	const original = originalPositionFor(map, { line: generatedLine, column: 2 });
	assert.equal(original.source?.endsWith('src/main.virune'), true);
	assert.equal(original.line, 2);
});

test('pattern checks cannot capture Array or Number parameters or imports', async () => {
	const root = await project({
		'helper.virune': 'pub fn offset() -> Int => 2\n',
		'main.virune': `import { offset as Array } from "./helper.virune"

pub fn first(values: List<Int>) -> Int {
	return match values {
		[head, ..._] => head + Array()
		[] => 0
	}
}

pub fn inRange(n: Int, Number: Int, globalThis: Int) -> Int {
	return match n {
		1..=3 => Number + globalThis
		_ => 0
	}
}
`,
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href);
	assert.equal(api.first([40, 99]), 42);
	assert.equal(api.first([]), 0);
	assert.equal(api.inRange(3, 40, 2), 42);
	assert.equal(api.inRange(4, 40, 2), 0);
	assert.equal(api.inRange(2.5, 40, 2), 0);
});

test('Int.toFloat uses the number intrinsic for direct calls and function values', async () => {
	const root = await project({
		'helper.virune': 'pub fn other(n: Int) -> Float => -1.0\n',
		'main.virune': `import { other as Number } from "./helper.virune"

pub fn direct(n: Int) -> Float => Int.toFloat(n)

pub fn indirect(n: Int, globalThis: Int) -> Float {
	let convert = Int.toFloat
	return convert(n + globalThis)
}

pub fn user(n: Int) -> Float => Number(n)
`,
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href);
	assert.equal(api.user(42), -1);
	assert.equal(api.direct(42), 42);
	assert.equal(api.indirect(41, 1), 42);
});

test('type-only imports are erased from JavaScript', async () => {
	const root = await project({
		'domain.virune': 'pub record User {\n\tname: String\n}\n',
		'main.virune': 'import type { User } from "./domain.virune"\n\npub fn name(user: User) -> String {\n\treturn user.name\n}\n',
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	assert.doesNotMatch(await readFile(join(root, 'dist/main.js'), 'utf8'), /domain\.js/);
});

test('type-only newtype import cannot be used as a value', async () => {
	const root = await project({
		'domain.virune': 'pub newtype UserId = Int\n',
		'main.virune': 'import type { UserId } from "./domain.virune"\n\nfn create() -> UserId {\n\treturn UserId.create(1)\n}\n',
	});
	const result = await buildProject(root, false);
	assert.ok(errors(result).some(message => message.startsWith('L1012:')));
});

test('module cycles are rejected', async () => {
	const root = await project({
		'main.virune': 'import type { B } from "./b.virune"\n\npub record A {\n\tb: B\n}\n',
		'b.virune': 'import type { A } from "./main.virune"\n\npub record B {\n\ta: A\n}\n',
	});
	const result = await buildProject(root, false);
	assert.ok(errors(result).some(message => message.startsWith('L4002:')));
});

test('platform policy rejects Node.js externs in browser projects', async () => {
	const root = await project({ 'main.virune': 'extern js "node:crypto" {\n\tfn randomUuid() -> Result<String, JsError> = "randomUUID"\n}\n' }, 'browser');
	const result = await buildProject(root, false);
	assert.ok(errors(result).some(message => message.startsWith('L4006:')));
});

test('unsafe extern requires unsafe module under ffi directory', async () => {
	const valid = await project({
		'main.virune': 'import type { NativeValue } from "./ffi/native.virune"\n',
		'ffi/native.virune': 'unsafe module\n\nunsafe extern js "native" {\n\tfn load() -> NativeValue = "load"\n}\n\npub record NativeValue {\n\tvalue: String\n}\n',
	});
	assert.deepEqual(errors(await buildProject(valid, false)), []);

	const invalid = await project({ 'main.virune': 'unsafe module\n\nunsafe extern js "native" {\n\tfn load() -> String = "load"\n}\n' });
	const invalidErrors = errors(await buildProject(invalid, false));
	assert.ok(invalidErrors.some(message => message.startsWith('L4008:')));
	assert.ok(invalidErrors.some(message => message.startsWith('L4009:')));
});

test('safe Node.js FFI is callable from generated JavaScript', async () => {
	const root = await project({ 'main.virune': 'extern js "node:crypto" {\n\tfn randomUuid() -> Result<String, JsError> = "randomUUID"\n}\n\n@jsExport\npub fn createId() -> Result<String, JsError> {\n\treturn randomUuid()\n}\n' });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { createId(): { $tag: string; $values: readonly unknown[] } };
	const value = module.createId();
	assert.equal(value.$tag, 'Ok');
	assert.match(String(value.$values[0]), /^[0-9a-f-]{36}$/u);
});

test('derived JSON decoder and encoder round-trip external data', async () => {
	const root = await project({ 'main.virune': 'pub record User derives Json {\n\tname: String\n\tnickname: String?\n}\n\n@jsExport\npub fn decodeUser(raw: Unknown) -> Result<User, List<JsonError>> {\n\treturn Json.decode<User>(raw)\n}\n\n@jsExport\npub fn encodeUser(user: User) -> Result<String, List<JsonError>> {\n\treturn Json.encode<User>(user)\n}\n' });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as {
		decodeUser(value: unknown): { $tag: string; $values: readonly unknown[] };
		encodeUser(value: unknown): { $tag: string; $values: readonly unknown[] };
	};
	const decoded = module.decodeUser({ name: 'Alice', nickname: null });
	assert.equal(decoded.$tag, 'Ok');
	const encoded = module.encodeUser({ name: 'Alice', nickname: 'Al' });
	assert.deepEqual(encoded, { $tag: 'Ok', $values: ['{"name":"Alice","nickname":"Al"}'] });
});

type JsonResult<T> = import('@virune/runtime').Result<T, readonly import('@virune/runtime').JsonError[]>;

test('compiled JSON keeps signed Set keys and reports invalid array elements', async () => {
	const root = await project({ 'main.virune': `@jsExport
pub fn keyCount() -> Result<Int, List<JsonError>> {
	let keys = Set.from([-0, 0, -1, 42])
	let encoded = Json.encode<Set<Int>>(keys)?
	let raw = Json.parse(encoded)?
	let decoded = Json.decode<Set<Int>>(raw)?
	return Ok(Set.size(decoded))
}

@jsExport
pub fn overflow() -> Result<String, List<JsonError>> => Json.encode<List<Float>>([1.25, 1.0 / 0.0, 0.0 / 0.0])
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(pathToFileURL(join(root, 'dist/main.js')).href) as {
		keyCount(): JsonResult<number>;
		overflow(): JsonResult<string>;
	};
	assert.deepEqual(module.keyCount(), { $tag: 'Ok', $values: [4] });
	const overflow = module.overflow();
	assert.equal(overflow.$tag, 'Err');
	assert.deepEqual(overflow.$values[0].map(error => error.path), ['$[1]', '$[2]']);
});

test('compiled JSON re-encodes nested unknown numbers without losing signs or emitting null', async () => {
	const root = await project({ 'main.virune': `@jsExport
pub fn reprint(text: String) -> Result<String, List<JsonError>> {
	let raw = Json.parse(text)?
	let data = Json.decode<Map<String, Unknown>>(raw)?
	return Json.encode<Map<String, Unknown>>(data)
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(pathToFileURL(join(root, 'dist/main.js')).href) as {
		reprint(text: string): JsonResult<string>;
	};
	const signs = '{"values":[0,-0,{"nested":-0}]}';
	assert.deepEqual(module.reprint(signs), { $tag: 'Ok', $values: [signs] });
	const overflow = module.reprint('{"values":[1e400,{"nested":-1e400}]}');
	assert.equal(overflow.$tag, 'Err');
	assert.deepEqual(overflow.$values[0].map(error => error.path), ['$.values[0]', '$.values[1].nested']);
});

test('build output is deterministic', async () => {
	const root = await project({ 'main.virune': 'pub fn main() -> Unit uses Console {\n\tConsole.print("stable")\n\treturn Unit\n}\n' });
	assert.deepEqual(errors(await buildProject(root, true)), []);
	const first = await readFile(join(root, 'dist/main.js'), 'utf8');
	assert.deepEqual(errors(await buildProject(root, true)), []);
	const second = await readFile(join(root, 'dist/main.js'), 'utf8');
	assert.equal(first, second);
});

test('invalid configuration is reported as a diagnostic', async () => {
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'virune-'));
	await writeFile(join(root, 'virune.json'), '{"languageVersion":"9"}');
	const result = await buildProject(root, false);
	assert.ok(errors(result).some(message => message.startsWith('L5002:')));
});

test('sourceMap false removes map output and sourceMappingURL', async () => {
	const root = await project({ 'main.virune': 'pub fn main() -> Unit {\n\treturn Unit\n}\n' });
	await writeFile(join(root, 'virune.json'), JSON.stringify({ ...config(), sourceMap: false }));
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const js = await readFile(join(root, 'dist/main.js'), 'utf8');
	assert.doesNotMatch(js, /sourceMappingURL/u);
	await assert.rejects(readFile(join(root, 'dist/main.js.map'), 'utf8'));
});

test('module initializers can use later enum values, factories and namespaces', async () => {
	const source = `pub enum First { Initial }
let head: Status = Pending
let second: Status = Status.Failed(7)
let build = Status.Failed
let saved: Envelope = Envelope.Wrap(head)
pub enum Status { Pending, Failed(Int) }
let next: Status = build(9)
pub enum Envelope { Wrap(Status) }
pub fn values() -> (Status, Status, Envelope, Status) => (head, second, saved, next)
`;
	const root = await project({ 'main.virune': source });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href);
	const [head, second, saved, next] = api.values();
	assert.equal(head, api.Status.Pending);
	assert.equal(head.$type, 'project:src/main.virune#Status');
	assert.deepEqual(second, { $tag: 'Failed', $values: [7] });
	assert.equal(saved.$type, 'project:src/main.virune#Envelope');
	assert.equal(saved.$values[0], head);
	assert.deepEqual(next, { $tag: 'Failed', $values: [9] });
	const js = await readFile(join(root, 'dist/main.js'), 'utf8');
	const map = new TraceMap(await readFile(join(root, 'dist/main.js.map'), 'utf8'));
	for (const [marker, declaration] of [['// enum Status', 'pub enum Status'], ['// enum Envelope', 'pub enum Envelope'], ['const head =', 'let head:']] as const) {
		const line = js.split('\n').findIndex(item => item.startsWith(marker)) + 1;
		assert.ok(line > 0);
		const position = originalPositionFor(map, { line, column: 0 });
		assert.equal(position.line, source.split('\n').findIndex(item => item.startsWith(declaration)) + 1, marker);
	}
	const repeat = await buildProject(root, false);
	assert.equal(repeat.modules[0]!.output?.code, js);
	assert.equal(repeat.modules[0]!.output?.map, result.modules[0]!.output?.map);
});

test('a private enum can initialize module values without reordering those values', async () => {
	const root = await project({ 'main.virune': `let initial = Kind.On
let copy = initial
enum Kind { On, Off }
pub fn flag() -> Bool => match copy { On => true, Off => false }
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href);
	assert.equal(api.flag(), true);
	assert.deepEqual(Object.keys(api), ['flag']);
});

test('public enums expose qualified variants across modules', async () => {
	const root = await project({
		'domain.virune': 'pub enum Status {\n\tPending\n\tFailed(String)\n}\n',
		'main.virune': 'import { Status } from "./domain.virune"\n\n@jsExport\npub fn createPending() -> Status {\n\treturn Status.Pending\n}\n\n@jsExport\npub fn createFailure() -> Status {\n\treturn Status.Failed("failure")\n}\n',
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as {
		createPending(): { $tag: string };
		createFailure(): { $tag: string; $values: readonly unknown[] };
	};
	assert.equal(module.createPending().$tag, 'Pending');
	assert.deepEqual(module.createFailure(), { $tag: 'Failed', $values: ['failure'] });
});


test('source maps use project-relative paths and omit absolute build paths', async () => {
	const root = await project({ 'main.virune': 'pub fn main() -> Unit {\n\treturn Unit\n}\n' });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const map = JSON.parse(await readFile(join(root, 'dist/main.js.map'), 'utf8')) as { file: string; sources: readonly string[] };
	assert.equal(map.file, 'main.js');
	assert.deepEqual(map.sources, ['src/main.virune']);
	assert.equal(JSON.stringify(map).includes(root), false);
});

test('JSON field names and defaults are honored by generated decoders and encoders', async () => {
	const root = await project({ 'main.virune': 'pub record User derives Json {\n\t@jsonName("user_name")\n\tname: String\n\t@jsonDefault("unknown")\n\tnickname: String\n}\n\n@jsExport\npub fn decodeUser(raw: Unknown) -> Result<User, List<JsonError>> {\n\treturn Json.decode<User>(raw)\n}\n\n@jsExport\npub fn encodeUser(user: User) -> Result<String, List<JsonError>> {\n\treturn Json.encode<User>(user)\n}\n' });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as {
		decodeUser(value: unknown): { $tag: string; $values: readonly unknown[] };
		encodeUser(value: unknown): { $tag: string; $values: readonly unknown[] };
	};
	const decoded = module.decodeUser({ user_name: 'Alice' });
	assert.equal(decoded.$tag, 'Ok');
	assert.deepEqual(decoded.$values[0], { name: 'Alice', nickname: 'unknown' });
	assert.deepEqual(module.encodeUser({ name: 'Alice', nickname: 'Al' }), { $tag: 'Ok', $values: ['{"user_name":"Alice","nickname":"Al"}'] });
});

test('defer executes in LIFO order on early return', async () => {
	const root = await project({ 'main.virune': 'fn add(value: String) -> Unit uses Console {\n\tConsole.print(value)\n\treturn Unit\n}\n\n@jsExport\npub fn run() -> Unit uses Console {\n\tdefer add("first")\n\tdefer add("second")\n\treturn Unit\n}\n' });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { run(): void };
	const events: string[] = [];
	const original = console.log;
	console.log = value => { events.push(String(value)); };
	try { module.run(); } finally { console.log = original; }
	assert.deepEqual(events, ['second', 'first']);
});

test('nested defer registrations survive loop exits and stay in their enclosing callable', async () => {
	const root = await project({ 'main.virune': `
pub fn loop() -> Unit uses Console {
	for word in ["one", "two", "three"] {
		defer Console.print(word)
		if word == "one" {
			continue
		}
		break
	}
	Console.print("after")
}

pub fn branches() -> Unit uses Console {
	let mut n = 0
	while n < 2 {
		if n < 0 {
			defer Console.print("never")
		} else if n == 0 {
			defer Console.print("first")
		} else {
			defer Console.print("second")
		}
		n = n + 1
	}
	Console.print("after")
}

pub fn nested() -> Unit uses Console {
	defer Console.print("outside")
	let act = fn() -> Unit uses Console {
		defer Console.print("first")
		for word in ["one", "two"] {
			if word == "one" {
				defer Console.print(word)
			} else {
				defer Console.print(word)
				Console.print("inside")
				return Unit
			}
		}
	}
	act()
	Console.print("returned")
}

async fn close(word: String) -> Unit uses Console {
	Console.print(word)
}

pub async fn asynchronous() -> Unit uses Console, Task {
	let act = async fn() -> Unit uses Console, Task {
		for word in ["one", "two"] {
			defer await close(word)
		}
		Console.print("inside")
	}
	await act()
	Console.print("returned")
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(pathToFileURL(join(root, 'dist/main.js')).href) as Record<string, () => void | Promise<void>>;
	for (const [name, expected] of [
		['loop', ['after', 'two', 'one']],
		['branches', ['after', 'second', 'first']],
		['nested', ['inside', 'two', 'one', 'first', 'returned', 'outside']],
		['asynchronous', ['inside', 'two', 'one', 'returned']],
	] as const) {
		const events: string[] = [];
		const original = console.log;
		console.log = value => { events.push(String(value)); };
		try { await module[name]!(); } finally { console.log = original; }
		assert.deepEqual(events, expected, name);
	}
});

test('defer keeps match literals safe for script embedding without changing their values', async () => {
	const value = '</script>"\\path';
	const literal = JSON.stringify(value);
	const root = await project({ 'main.virune': `
pub fn run(word: String) -> Unit uses Console {
	if true {
		defer match word {
			${literal} => Console.print(${literal})
			_ => Console.print("other")
		}
	}
	Console.print("body")
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const path = join(root, 'dist/main.js');
	assert.doesNotMatch(await readFile(path, 'utf8'), /<\/script>/iu);
	const module = await import(pathToFileURL(path).href) as { run(word: string): void };
	const events: string[] = [];
	const original = console.log;
	console.log = event => { events.push(String(event)); };
	try { module.run(value); module.run('other'); } finally { console.log = original; }
	assert.deepEqual(events, ['body', value, 'body', 'other']);
});

test('defer unwinds all reached registrations when propagation leaves a loop', async () => {
	const root = await project({ 'main.virune': `
pub fn run() -> Int? uses Console {
	defer Console.print("first")
	for word in ["one", "two", "three"] {
		defer Console.print(word)
		if word == "two" {
			let missing: Int? = None
			let n = missing?
			Console.print("unreachable")
		}
		Console.print("body")
	}
	return Some(42)
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(pathToFileURL(join(root, 'dist/main.js')).href) as { run(): unknown };
	const events: string[] = [];
	const original = console.log;
	console.log = value => { events.push(String(value)); };
	try { assert.deepEqual(module.run(), { $tag: 'None', $values: [] }); } finally { console.log = original; }
	assert.deepEqual(events, ['body', 'two', 'one', 'first']);
});

test('defer preserves the primary panic and the full cleanup order across nested blocks', async () => {
	const root = await project({ 'main.virune': `
pub fn fail() -> Unit {
	defer panic("outer")
	if true {
		defer panic("inner")
	}
	panic("primary")
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(pathToFileURL(join(root, 'dist/main.js')).href) as { fail(): void };
	assert.throws(module.fail, (error: unknown) => {
		assert.ok(error instanceof ResourceCleanupError);
		assert.match(String(error.primary), /primary/);
		assert.deepEqual(error.cleanupErrors.map(value => (value as Error).message), ['inner', 'outer']);
		return true;
	});
});

test('Node standard library builtins compile, import selectively, and execute', async () => {
	const root = await project({ 'main.virune': '@jsExport\npub fn joinPath(parts: List<String>) -> String {\n\treturn Path.join(parts)\n}\n\n@jsExport\npub async fn read(path: String) -> Result<String, JsError> uses File {\n\treturn await File.readText(path)\n}\n' });
	const input = join(root, 'sample.txt');
	await writeFile(input, 'Virune');
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const js = await readFile(join(root, 'dist/main.js'), 'utf8');
	assert.match(js, /@virune\/stdlib\/node\/path/u);
	assert.match(js, /@virune\/stdlib\/node\/fs/u);
	assert.doesNotMatch(js, /browser\/storage/u);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { joinPath(parts: readonly string[]): string; read(path: string): Promise<{ $tag: string; $values: readonly unknown[] }> };
	assert.equal(module.joinPath(['a', 'b']), join('a', 'b'));
	assert.deepEqual(await module.read(input), { $tag: 'Ok', $values: ['Virune'] });
});

test('platform-aware standard APIs are rejected outside their target', async () => {
	const browserUsingFile = await project({ 'main.virune': 'async fn read(path: String) -> Result<String, JsError> uses File {\n\treturn await File.readText(path)\n}\n' }, 'browser');
	assert.ok(errors(await buildProject(browserUsingFile, false)).some(message => message.startsWith('L4010:')));
	const nodeUsingStorage = await project({ 'main.virune': 'fn read(key: String) -> String? uses Storage {\n\treturn Storage.get(key)\n}\n' }, 'node');
	assert.ok(errors(await buildProject(nodeUsingStorage, false)).some(message => message.startsWith('L4011:')));
});

test('npm package subpaths use virune declarations for checking and JavaScript exports at runtime', async () => {
	const root = await project({
		'main.virune': 'import { double } from "example-package/tools"\n\n@jsExport\npub fn calculate(value: Int) -> Int {\n\treturn double(value)\n}\n',
	});
	const packageRoot = join(root, 'node_modules/example-package');
	await mkdir(join(packageRoot, 'src'), { recursive: true });
	await mkdir(join(packageRoot, 'dist'), { recursive: true });
	await writeFile(join(packageRoot, 'package.json'), JSON.stringify({
		name: 'example-package', type: 'module', exports: { './tools': { virune: './src/tools.virune', import: './dist/tools.js' } },
	}));
	await writeFile(join(packageRoot, 'src/tools.virune'), 'pub fn double(value: Int) -> Int {\n\treturn value * 2\n}\n');
	await writeFile(join(packageRoot, 'dist/tools.js'), 'export const double = value => value * 2;\n');
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	assert.equal(result.modules.find(module => module.source.path.endsWith('example-package/src/tools.virune'))?.outputPath, undefined);
	const js = await readFile(join(root, 'dist/main.js'), 'utf8');
	assert.match(js, /from "example-package\/tools"/u);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { calculate(value: number): number };
	assert.equal(module.calculate(4), 8);
});

test('File handles can be released with async defer', async () => {
	const root = await project({ 'main.virune': 'async fn close(handle: FileHandle) -> Unit uses File {\n\tlet result = await File.close(handle)\n\tmatch result {\n\t\tOk(_) => Unit\n\t\tErr(error) => panic(error.message)\n\t}\n\treturn Unit\n}\n\n@jsExport\npub async fn read(path: String) -> Result<String, JsError> uses File {\n\tlet handle = (await File.open(path, "r"))?\n\tdefer await close(handle)\n\treturn await File.read(handle)\n}\n' });
	const input = join(root, 'handle.txt');
	await writeFile(input, 'closed');
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { read(path: string): Promise<{ $tag: string; $values: readonly unknown[] }> };
	assert.deepEqual(await module.read(input), { $tag: 'Ok', $values: ['closed'] });
});

test('async defer closes the file handle on a cancelled read', async () => {
	const root = await project({ 'main.virune': `
async fn close(handle: FileHandle) -> Unit uses File {
	let result = await File.close(handle)
	match result {
		Ok(_) => Unit
		Err(error) => panic(error.message)
	}
}

pub async fn read(handle: FileHandle) -> Result<String, JsError> uses File {
	defer await close(handle)
	return await File.read(handle)
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(pathToFileURL(join(root, 'dist/main.js')).href);
	const handle = await open(join(root, 'src/main.virune'), 'r');
	try {
		const signal = AbortSignal.abort(new Error('cancelled read'));
		const value = await module.read(handle, { signal });
		assert.equal(value.$tag, 'Err');
		assert.equal(value.$values[0].message, 'cancelled read');
		assert.equal(handle.fd, -1);
	} finally {
		await handle.close();
	}
});

test('browser standard library builtins compile with browser-only imports', async () => {
	const root = await project({
		'main.virune': '@jsExport\npub fn elementText(selector: String) -> Result<String, JsError> uses Dom {\n\treturn Dom.getText(selector)\n}\n\n@jsExport\npub fn savedValue(key: String) -> String? uses Storage {\n\treturn Storage.get(key)\n}\n\nasync fn request(url: String) -> Result<HttpResponse, JsError> uses Network {\n\treturn await Fetch.get(url)\n}\n',
	}, 'browser');
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const js = await readFile(join(root, 'dist/main.js'), 'utf8');
	assert.match(js, /@virune\/stdlib\/browser\/dom/u);
	assert.match(js, /@virune\/stdlib\/browser\/storage/u);
	assert.match(js, /@virune\/stdlib\/browser\/fetch/u);
	assert.doesNotMatch(js, /@virune\/stdlib\/node\/fs/u);
});

test('indirect calls to synchronous Future factories receive the caller cancellation signal', async () => {
	const root = await project({ 'main.virune': `
fn pause(ms: Int) uses Task {
	return Task.sleep(Duration.milliseconds(ms))
}

pub async fn run() -> Unit uses Task {
	let waitFor = pause
	return await waitFor(1)
}

fn again(ms: Int) uses Task {
	return pause(ms + 1)
}

pub async fn choose(flag: Bool) -> Unit uses Task {
	let start = if flag then pause else again
	return await start(1)
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href) as {
		run(context: TaskContext): Promise<void>;
		choose(flag: boolean, context: TaskContext): Promise<void>;
	};
	for (const start of [api.run, (context: TaskContext) => api.choose(true, context), (context: TaskContext) => api.choose(false, context)]) {
		await start(rootTaskContext());
		for (const early of [true, false]) {
			const controller = new AbortController();
			const reason = new Error('cancel Future factory');
			if (early) controller.abort(reason);
			const pending = start(rootTaskContext(controller.signal));
			if (!early) controller.abort(reason);
			await assert.rejects(pending, error => error instanceof TaskCancelledError && error.reason === reason);
		}
	}
});

test('a returned closure observes the cancellation context in which its Future was started', async () => {
	const root = await project({ 'main.virune': `
async fn make(n: Int) -> Int => n
async fn read(n: Int) -> Int {
	let result = await parallel {
		value: make(n),
	}
	return result.value
}

fn stage(n: Int) {
	let pending = read(n)
	return fn() => pending
}

fn nested(n: Int) {
	let pending = read(n)
	return fn() => async fn() => await pending
}

record Handle {
	next: Option<Job>
	resume: async fn() -> Int
}

enum Job { Waiting(Handle) }

fn handle(n: Int) {
	let pending = read(n)
	return Handle { next: None, resume: async fn() => await pending }
}

fn packageJob(n: Int) => Waiting(handle(n))

fn apply<T>(f: fn(Int) -> T) -> T => f(42)

pub async fn direct() -> Int {
	let get = stage(42)
	return await get()
}

pub async fn indirect() -> Int {
	let start = stage
	let get = start(42)
	return await get()
}

pub async fn mapped() -> Int {
	let get = match List.first(List.map([42], stage)) {
		Some(value) => value
		None => stage(0)
	}
	return await get()
}

pub async fn packaged() -> Int {
	let start = packageJob
	let job = start(42)
	let value = match job {
		Waiting(item) => item.resume()
	}
	return await value
}

pub async fn forwarded() -> Int {
	let get = apply(nested)
	return await get()()
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	type Run = (context: TaskContext) => Promise<number>;
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href) as Record<'direct' | 'indirect' | 'mapped' | 'forwarded' | 'packaged', Run>;
	for (const run of [api.direct, api.mapped, api.indirect, api.forwarded, api.packaged]) {
		assert.equal(await run(rootTaskContext()), 42);
		const controller = new AbortController();
		const reason = new Error('cancel before creating the closure');
		controller.abort(reason);
		await assert.rejects(run(rootTaskContext(controller.signal)),
			error => error instanceof TaskCancelledError && error.reason === reason);
	}
});

test('cancelled indirect File calls leave the file unchanged', async () => {
	const root = await project({ 'main.virune': `
fn save(path: String) uses File {
	return File.writeText(path, "updated")
}

fn stage(path: String) uses File {
	return [save(path)]
}

fn apply<T>(path: String, action: fn(String) -> T uses *) -> T uses * => action(path)

let later = fn(path: String) uses File => save(path)

pub async fn alias(path: String) -> Result<Unit, JsError> uses File {
	let action = save
	return await action(path)
}

pub async fn indirect(path: String) -> Result<Unit, JsError> uses File {
	let writes = apply(path, stage)
	let first = match List.first(writes) {
		Some(write) => write
		None => save(path)
	}
	return await first
}

pub async fn deferred(path: String) -> Result<Unit, JsError> uses File {
	return await later(path)
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	type Write = (path: string, context: TaskContext) => Promise<{ $tag: string }>;
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href) as Record<'alias' | 'indirect' | 'deferred', Write>;
	for (const name of ['alias', 'indirect', 'deferred'] as const) {
		const path = join(root, name + '.txt');
		await writeFile(path, 'original', { flag: 'wx' });
		const cancelled = rootTaskContext(AbortSignal.abort(new Error('write cancelled')));
		assert.equal((await api[name](path, cancelled)).$tag, 'Err', name);
		assert.equal(await readFile(path, 'utf8'), 'original', name);
		assert.equal((await api[name](path, rootTaskContext())).$tag, 'Ok', name);
		assert.equal(await readFile(path, 'utf8'), 'updated', name);
	}
});

test('a sibling error cancels an aliased operation before its next effect', async () => {
	const root = await project({ 'main.virune': `
fn pause(ms: Int) uses Task {
	return Task.sleep(Duration.milliseconds(ms))
}

async fn failed() -> Result<Int, String> => Err("sibling failed")

async fn slow(report: fn(Int) -> Unit) -> Result<Int, String> uses Task {
	let waitFor = pause
	await waitFor(1)
	report(99)
	return Ok(99)
}

pub async fn run(report: fn(Int) -> Unit) -> Result<Int, String> uses Task {
	let pair = await parallel try {
		left: failed(),
		right: slow(report),
	}
	return match pair {
		Ok(result) => Ok(result.right)
		Err(message) => Err(message)
	}
}
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href) as {
		run(report: (n: number) => void): Promise<unknown>;
	};
	const calls: number[] = [];
	assert.deepEqual(await api.run(n => { calls.push(n); }), { $tag: 'Err', $values: ['sibling failed'] });
	assert.deepEqual(calls, []);
});

test('Future factories passed to higher-order functions keep cancellation and evaluate once', async () => {
	const root = await project({
		'lists.virune': `
let map = List.map
pub fn collect<T>(values: List<Int>, callback: fn(Int) -> T) -> List<T> => map(values, callback)
`,
		'calls.virune': `
pub import { collect as transform } from "./lists.virune"

pub fn unpack<T>(pair: (fn(Int) -> T, Int)) -> T {
	return match pair { (action, value) => action(value) }
}
`,
		'main.virune': `
import { unpack, transform as throughAlias } from "./calls.virune"

fn undefined() -> Int => 1

async fn identity(n: Int) -> Int => n

async fn load(n: Int) -> Int {
	let result = await parallel {
		value: identity(n),
	}
	return result.value
}

fn work(n: Int) {
	return load(n)
}

fn select(report: fn(Int) -> Unit) {
	report(1)
	return work
}

fn apply<T>(action: fn(Int) -> T) -> T => action(42)

pub async fn mapped(values: List<Int>, report: fn(Int) -> Unit) -> Int {
	let lift = List.map
	let jobs = lift(values, select(report))
	let first = match List.first(jobs) {
		Some(job) => job
		None => load(0)
	}
	return await first
}

pub async fn imported(useLambda: Bool) -> Int {
	let callback = fn(n: Int) => work(n)
	let jobs = if useLambda then throughAlias([42], callback) else throughAlias([42], work)
	let first = match List.first(jobs) {
		Some(job) => job
		None => load(0)
	}
	return await first
}

pub async fn applied() -> Int => await apply(work)

pub async fn forwarded() -> Int => await unpack((work, 42))

pub fn notify(report: fn(Int) -> Unit uses *) -> Unit uses * => report(42)

fn keep<T>(action: fn(Int) -> T) -> fn(Int) -> T => action

fn wrap(n: Int) {
	return Some(work(n))
}

let stored = keep(wrap)

pub async fn delayed() -> Int {
	let first = match stored(42) {
		Some(job) => job
		None => load(0)
	}
	return await first
}
`,
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href) as {
		mapped(values: number[], report: (n: number) => void, context: TaskContext): Promise<number>;
		imported(useLambda: boolean, context: TaskContext): Promise<number>;
		applied(context: TaskContext): Promise<number>;
		forwarded(context: TaskContext): Promise<number>;
		delayed(context: TaskContext): Promise<number>;
		notify(report: (n: number) => void, context: TaskContext): void;
	};
	const calls: number[][] = [];
	const report = (...args: number[]) => { calls.push(args); };
	// The callee expression runs once, even if the mapper is not invoked.
	assert.equal(await api.mapped([], report, rootTaskContext()), 0);
	assert.equal(await api.mapped([42, 43], report, rootTaskContext()), 42);
	const mapped = (context: TaskContext) => api.mapped([42], report, context);
	// Array.map also passes an index. It must not become either callback's context.
	const imported = (useLambda: boolean) => (context: TaskContext) => api.imported(useLambda, context);
	for (const start of [mapped, imported(false), imported(true), api.applied, api.forwarded, api.delayed]) {
		assert.equal(await start(rootTaskContext()), 42);
		const controller = new AbortController();
		const reason = new Error('cancelled by caller');
		controller.abort(reason);
		await assert.rejects(start(rootTaskContext(controller.signal)), error => error instanceof TaskCancelledError && error.reason === reason);
	}
	// Even an open effect parameter can receive a host callback.
	api.notify(report, rootTaskContext());
	assert.deepEqual(calls, [[1], [1], [1], [1], [42]]);
});

test('sync functions propagate the caller task context to futures they create', async () => {
	const root = await project({
		'main.virune': 'async fn load() -> Int {\n\treturn 1\n}\n\nfn create() {\n\treturn load()\n}\n',
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const js = await readFile(join(root, 'dist/main.js'), 'utf8');
	assert.match(js, /function create\(\$ctx = rootTaskContext\(\)\)/u);
	assert.match(js, /load\(\$ctx\)/u);
});

test('a List.map callback can create a Future without the array index becoming its task context', async () => {
	const root = await project({
		'main.virune': `
async fn identity(n: Int) -> Int => n

async fn load(n: Int) -> Int {
	let result = await parallel {
		value: identity(n),
	}
	return result.value
}

fn work(n: Int) {
	return load(n)
}

pub async fn run() -> Int {
	let jobs = List.map([42], work)
	let first = match List.first(jobs) {
		Some(job) => job
		None => load(0)
	}
	return await first
}
`,
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href) as { run(): Promise<number> };
	assert.equal(await api.run(), 42);
});

test('public function signatures retain transitive nominal types without explicit imports', async () => {
	const root = await project({
		'domain.virune': 'pub record User {\n\tname: String\n}\n\npub fn userName(user: User) -> String {\n\treturn user.name\n}\n',
		'main.virune': 'import { userName } from "./domain.virune"\n\nfn consume(user: Unknown) -> Unit {\n\treturn Unit\n}\n',
	});
	const result = await buildProject(root, false);
	assert.deepEqual(errors(result), []);
});

test('same-named records from different modules remain nominally distinct', async () => {
	const root = await project({
		'a.virune': 'pub record User {\n\tname: String\n}\n\npub fn createA() -> User {\n\treturn User { name: "A", }\n}\n',
		'b.virune': 'pub record User {\n\tname: String\n}\n\npub fn acceptB(user: User) -> String {\n\treturn user.name\n}\n',
		'main.virune': 'import { createA } from "./a.virune"\nimport { acceptB } from "./b.virune"\n\nfn invalid() -> String {\n\treturn acceptB(createA())\n}\n',
	});
	const result = await buildProject(root, false);
	assert.ok(errors(result).some(message => message.startsWith('L2043:')));
});

test('public API cannot expose a private nominal type', async () => {
	const root = await project({
		'main.virune': 'record Internal {\n\tvalue: String\n}\n\npub fn leak(value: Internal) -> String {\n\treturn value.value\n}\n',
	});
	const result = await buildProject(root, false);
	assert.ok(errors(result).some(message => message.startsWith('L4010:')));
});

test('const declarations are compile-time restricted and public constants are exported', async () => {
	const root = await project({
		'main.virune': 'pub const API_VERSION: String = "1.0"\nconst RETRIES: Int = 3\n\n@jsExport\npub fn version() -> String {\n\treturn API_VERSION\n}\n',
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { API_VERSION: string; version(): string };
	assert.equal(module.API_VERSION, '1.0');
	assert.equal(module.version(), '1.0');
});

test('module initializers can call imported and local functions before main', async () => {
	const root = await project({
		'math.virune': 'pub fn twice(value: Int) -> Int => value * 2\n',
		'main.virune': 'import { twice } from "./math.virune"\n'
			+ 'let answer: Int = twice(rootTaskContext(20))\n'
			+ 'fn rootTaskContext(n: Int) -> Int => n + 1\n'
			+ 'pub fn main() -> Int => answer\n',
	});
	assert.deepEqual(errors(await buildProject(root, true)), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href);
	assert.equal(api.main(), 42);
});

test('module initializers provide context to calls inside a deferred synchronous lambda', async () => {
	const root = await project({
		'main.virune': 'fn increase(n: Int) -> Int => n + 1\n'
			+ 'let bump = fn(n: Int) -> Int {\n\treturn increase(n)\n}\n'
			+ 'pub fn main() -> Int => bump(41)\n',
	});
	assert.deepEqual(errors(await buildProject(root, true)), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href);
	assert.equal(api.main(), 42);
});

test('module initializers can start a pure future and await it inside an async function', async () => {
	const root = await project({
		'main.virune': 'async fn increase(n: Int) -> Int => n + 1\n'
			+ 'let pending = increase(41)\n'
			+ 'pub async fn main() -> Int => await pending\n',
	});
	assert.deepEqual(errors(await buildProject(root, true)), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href);
	assert.equal(await api.main(), 42);
});

test('user capabilities are validated and flow through higher-order functions', async () => {
	const root = await project({
		'main.virune': 'fn auditLog(message: String) -> Unit uses Console {\n\tConsole.print(message)\n\treturn Unit\n}\n\nfn invoke(action: fn(String) -> Unit uses Console) -> Unit uses Console {\n\taction("event")\n\treturn Unit\n}\n\npub fn run() -> Unit uses Console {\n\tinvoke(auditLog)\n\treturn Unit\n}\n',
	});
	assert.deepEqual(errors(await buildProject(root, false)), []);
});

test('async block lambdas compile and execute', async () => {
	const root = await project({
		'main.virune': '@jsExport\npub async fn run() -> Result<Int, String> uses Task {\n\tlet action = async fn(value: Int) -> Result<Int, String> uses Task {\n\t\tlet next = value + 1\n\t\treturn Ok(next)\n\t}\n\treturn await action(1)\n}\n',
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { run(): Promise<{ $tag: string; $values: readonly unknown[] }> };
	assert.deepEqual(await module.run(), { $tag: 'Ok', $values: [2] });
});

test('public imports re-export values and preserve original type identity', async () => {
	const root = await project({
		'domain.virune': 'pub record User {\n\tname: String\n}\n\npub fn createUser(name: String) -> User {\n\treturn User { name: name, }\n}\n',
		'facade.virune': 'pub import { User, createUser } from "./domain.virune"\n',
		'main.virune': 'import { User, createUser } from "./facade.virune"\n\n@jsExport\npub fn name() -> String {\n\tlet user: User = createUser("Virune")\n\treturn user.name\n}\n',
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const facade = await readFile(join(root, 'dist/facade.js'), 'utf8');
	assert.match(facade, /export \{ User, createUser \}/u);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { name(): string };
	assert.equal(module.name(), 'Virune');
});


test('generated defer aggregates the primary panic and every cleanup panic', async () => {
	const root = await project({
		'main.virune': '@jsExport\npub fn fail() -> Unit {\n\tdefer panic("first cleanup")\n\tdefer panic("second cleanup")\n\tpanic("primary")\n}\n',
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { fail(): void };
	assert.throws(
		() => module.fail(),
		(error: unknown) => error instanceof ResourceCleanupError
			&& String(error.primary).includes('primary')
			&& error.cleanupErrors.length === 2
			&& String(error.cleanupErrors[0]).includes('second cleanup')
			&& String(error.cleanupErrors[1]).includes('first cleanup'),
	);
});

test('strategy records and structural collections compose in generated JavaScript', async () => {
	const root = await project({
		'main.virune': 'record Key derives Eq, Hash {\n\tvalue: String,\n}\n\nrecord Display<T> {\n\tdisplay: fn(T) -> String,\n}\n\nfn displayKey(value: Key) -> String {\n\treturn value.value\n}\n\n@jsExport\npub fn inspect() -> String {\n\tlet key = Key { value: "a", }\n\tlet same = Key { value: "a", }\n\tlet values = Set.from([key])\n\tlet display = Display<Key> { display: displayKey, }\n\tif Set.has(values, same) {\n\t\treturn display.display(same)\n\t}\n\treturn "missing"\n}\n',
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { inspect(): string };
	assert.equal(module.inspect(), 'a');
});

test('must-use values require handling or explicit discard', async () => {
	const invalid = await project({
		'main.virune': 'fn load() -> Result<Int, String> {\n\treturn Ok(1)\n}\n\nfn main() -> Unit {\n\tload()\n\treturn Unit\n}\n',
	});
	assert.ok(errors(await buildProject(invalid, false)).some(message => message.startsWith('L2097:')));
	const valid = await project({
		'main.virune': 'fn load() -> Result<Int, String> {\n\treturn Ok(1)\n}\n\nfn main() -> Unit {\n\tdiscard load()\n\treturn Unit\n}\n',
	});
	assert.deepEqual(errors(await buildProject(valid, false)), []);
});

test('break and continue lower correctly through generated loops', async () => {
	const root = await project({
		'main.virune': '@jsExport\npub fn count(values: List<Int>) -> Int {\n\tlet mut total = 0\n\tfor value in values {\n\t\tif 0 > value {\n\t\t\tcontinue\n\t\t}\n\t\ttotal = total + value\n\t\tif total >= 3 {\n\t\t\tbreak\n\t\t}\n\t}\n\treturn total\n}\n',
	});
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { count(values: readonly number[]): number };
	assert.equal(module.count([-1, 1, 2, 100]), 3);
});

test('binary file APIs round-trip Bytes through paths and handles', async () => {
	const root = await project({
		'main.virune': 'async fn close(handle: FileHandle) -> Unit uses File {\n\tlet result = await File.close(handle)\n\tmatch result {\n\t\tOk(_) => Unit\n\t\tErr(error) => panic(error.message)\n\t}\n\treturn Unit\n}\n\n@jsExport\npub async fn roundTrip(path: String) -> Result<String, JsError> uses File {\n\tlet bytes = Bytes.fromUtf8("Virune")\n\tlet written = (await File.writeBytes(path, bytes))?\n\tlet handle = (await File.open(path, "r"))?\n\tdefer await close(handle)\n\tlet loaded = (await File.readHandleBytes(handle))?\n\treturn Ok(Bytes.toHex(loaded))\n}\n',
	});
	const output = join(root, 'binary.dat');
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const module = await import(`${pathToFileURL(join(root, 'dist/main.js')).href}?test=${Date.now()}`) as { roundTrip(path: string): Promise<{ $tag: string; $values: readonly unknown[] }> };
	assert.deepEqual(await module.roundTrip(output), { $tag: 'Ok', $values: ['566972756e65'] });
});

test('hoisting enums does not read a later Object source binding', async () => {
	const root = await project({ 'main.virune': `record Mock { freeze: fn(Unknown) -> Unknown }
let Object = Mock { freeze: fn(x: Unknown) -> Unknown => x }
pub enum Kind { On, Off }
pub fn flag() -> Bool => match Kind.On { On => true, Off => false }
pub fn fromObject() -> Unknown => Object.freeze("kept")
` });
	const result = await buildProject(root, true);
	assert.deepEqual(errors(result), []);
	const api = await import(pathToFileURL(join(root, 'dist/main.js')).href);
	assert.equal(api.flag(), true);
	assert.equal(api.fromObject(), 'kept');
	assert.equal(Object.isFrozen(api.Kind), true);
	assert.equal(Object.isFrozen(api.Kind.On), true);
});
