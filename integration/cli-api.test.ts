import assert from 'node:assert/strict';
import { link, open, readdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { makeCliProject, runCli } from './cli-test-helpers.js';

test('CLI api writes a deterministic public API snapshot and detects drift', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	await writeFile(join(root, 'src/main.virune'), 'pub record User {\n\tname: String\n}\n\npub fn greet(user: User) -> String {\n\treturn user.name\n}\n');
	assert.match((await runCli(['api', root])).stdout, /Wrote public API snapshot/u);
	const snapshot = JSON.parse(await readFile(join(root, 'virune.api.json'), 'utf8')) as { modules: readonly { declarations: readonly { name: string }[] }[] };
	assert.deepEqual(snapshot.modules[0]?.declarations.map(item => item.name), ['greet', 'User']);
	assert.match((await runCli(['api', root, '--check'])).stdout, /Checked public API snapshot/u);
	await writeFile(join(root, 'src/main.virune'), 'pub fn greet(name: String) -> String {\n\treturn name\n}\n');
	await assert.rejects(runCli(['api', root, '--check']));
});

test('CLI api records nested callback signatures and detects effect-only changes', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const path = join(root, 'src/main.virune');
	const signature = 'type Visit = fn(async fn(Int) -> String uses Console) -> Unit';
	const source = `pub ${signature}\n`;
	await writeFile(path, source);
	await runCli(['api', root]);
	const output = join(root, 'virune.api.json');
	const first = await readFile(output, 'utf8');
	assert.equal(JSON.parse(first).modules[0].declarations[0].signature, signature);
	await writeFile(path, source.replace('uses Console', 'uses JavaScript'));
	await assert.rejects(runCli(['api', root, '--check']), /snapshot is out of date/u);
	assert.equal(await readFile(output, 'utf8'), first);
});

test('CLI api tracks public imports by exported name and target independent of grouping', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const path = join(root, 'src/main.virune');
	await writeFile(join(root, 'src/lib.virune'), 'pub type Id = Int\npub fn inc(n: Int) -> Int => n + 1\npub fn dec(n: Int) -> Int => n - 1\npub fn other(n: Int) -> Int => n\n');
	const type = 'pub import type { Id as Key } from "./lib.virune"\n';
	const values = 'pub import { inc as next, dec } from "./lib.virune"\n';
	await writeFile(path, type + values);
	await runCli(['api', root]);
	const snapshot = JSON.parse(await readFile(join(root, 'virune.api.json'), 'utf8')) as {
		modules: { path: string; declarations: { kind: string; name: string; signature: string }[] }[];
	};
	const entry = snapshot.modules.find(item => item.path === 'main.virune');
	assert.ok(entry);
	assert.deepEqual(entry.declarations.map(item => item.name), ['dec', 'Key', 'next']);
	assert.equal(entry.declarations[1]?.signature, 'import type { Id as Key } from "./lib.virune"');
	assert.equal(entry.declarations[2]?.signature, 'import { inc as next } from "./lib.virune"');
	const check = () => runCli(['api', root, '--check']);
	await writeFile(path, 'pub import { dec } from "./lib.virune"\npub import { inc as next } from "./lib.virune"\n' + type);
	await check();
	await writeFile(path, type + 'pub import { other as next, dec } from "./lib.virune"\n');
	await assert.rejects(check(), /snapshot is out of date/u);
	await writeFile(path, type.replace('as Key', 'as Label') + values);
	await assert.rejects(check(), /snapshot is out of date/u);
});

test('CLI api records the type binding used in a public signature, independent of its local spelling', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const source = join(root, 'src/main.virune');
	const output = join(root, 'virune.api.json');
	await writeFile(join(root, 'src/a.virune'), 'pub type First = Int\npub type Second = String\npub fn helper() -> Int => 1\n');
	await writeFile(join(root, 'src/b.virune'), 'pub type First = String\npub type Second = String\npub fn helper() -> Int => 2\n');
	const facade = (file: string, type: string, alias: string, helper: string) => [
		'import { ' + type + ' as ' + alias + ' } from "./' + file + '.virune"',
		'import { helper } from "./' + helper + '.virune"',
		'pub record Box { x: ' + alias + ' }',
		'@jsExport',
		'pub fn echo(x: Box) -> Box => x',
		'fn local() -> Int => helper()',
		'',
	].join('\n');
	await writeFile(source, facade('a', 'First', 'Token', 'a'));
	await runCli(['api', root]);
	const before = await readFile(output, 'utf8');
	const snapshot = JSON.parse(before);
	const entry = snapshot.modules.find((item: { path: string }) => item.path === 'main.virune');
	assert.deepEqual(entry.declarations.map((item: { name: string }) => item.name), ['Box', 'echo']);
	assert.equal(entry.declarations[0].signature, 'record Box { x: import("./a.virune").First }');
	const check = () => runCli(['api', root, '--check']);
	await writeFile(source, facade('a', 'First', 'Id', 'b'));
	await check();
	for (const [file, type] of [['a', 'Second'], ['b', 'First'], ['b', 'Second']] as const) {
		await writeFile(source, facade(file, type, 'Token', 'a'));
		await assert.rejects(check(), /snapshot is out of date/u);
		assert.equal(await readFile(output, 'utf8'), before);
	}
});

test('CLI api follows type-only imports in nested types and respects generic parameters', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const source = join(root, 'src/main.virune');
	for (const file of ['a', 'b']) await writeFile(join(root, 'src/' + file + '.virune'), 'pub record Item { x: Int }\n');
	const moduleText = (file: string) => 'import type { Item as Token } from "./' + file + '.virune"\n'
		+ 'pub record Local<Token> { stored: Token? }\n'
		+ 'pub type Handler = fn(List<Token?>) -> (Token, Int)\n';
	await writeFile(source, moduleText('a'));
	await runCli(['api', root]);
	const snapshot = JSON.parse(await readFile(join(root, 'virune.api.json'), 'utf8'));
	const entry = snapshot.modules.find((item: { path: string }) => item.path === 'main.virune');
	assert.deepEqual(entry.declarations.map((item: { signature: string }) => item.signature), [
		'type Handler = fn(List<import("./a.virune").Item?>) -> (import("./a.virune").Item, Int)',
		'record Local<Token> { stored: Token? }',
	]);
	await writeFile(source, moduleText('b'));
	await assert.rejects(runCli(['api', root, '--check']), /snapshot is out of date/u);
});

test('CLI api ignores a private import rename inside a nested JSON default', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const path = join(root, 'src/main.virune');
	await writeFile(join(root, 'src/model.virune'), 'pub record Point derives Json { x: Int }\n');
	const source = 'import { Point as Origin } from "./model.virune"\n'
		+ 'pub record Viewport derives Json {\n @jsonDefault(Some(Origin { x: 1 }))\n origin: Origin?\n}\n';
	await writeFile(path, source);
	await runCli(['api', root]);
	await writeFile(path, source.replaceAll('Origin', 'Start'));
	await runCli(['api', root, '--check']);
	await writeFile(path, source.replace('x: 1', 'x: 2'));
	await assert.rejects(runCli(['api', root, '--check']), /snapshot is out of date/u);
});

test('CLI api checks record field names, JS optionality and nested JSON defaults', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const path = join(root, 'src/main.virune');
	const source = [
		'pub record Point derives Json { x: Int }',
		'pub record Viewport derives Json {',
		'\t@jsonName("start")',
		'\t@jsonDefault(Point { x: 1 })',
		'\torigin: Point',
		'\t@jsOptional',
		'\tlabel: String?',
		'\t@jsonDefault(Some([1, 2]))',
		'\tsteps: List<Int>?',
		'}',
		'',
	].join('\n');
	await writeFile(path, source);
	await runCli(['api', root]);
	const snapshot = await readFile(join(root, 'virune.api.json'), 'utf8');
	const signature = JSON.parse(snapshot).modules[0].declarations[1].signature;
	assert.match(signature, /@jsonDefault\(Point \{ x: 1 \}\) @jsonName\("start"\) origin: Point/u);
	assert.match(signature, /@jsOptional label: String\?/u);
	assert.match(signature, /@jsonDefault\(Some\(\[1, 2\]\)\) steps: List<Int>\?/u);
	const check = () => runCli(['api', root, '--check']);
	for (const edit of [source.replace('start', 'from'), source.replace('x: 1', 'x: 2'), source.replace('@jsOptional', ''), source.replace('[1, 2]', '[1, 3]')]) {
		await writeFile(path, edit);
		await assert.rejects(check(), /snapshot is out of date/u);
	}
	await writeFile(path, source.replace('\t@jsonName("start")\n', '').replace('\torigin:', '\t@jsonName("start")\n\torigin:'));
	await check();
	assert.equal(await readFile(join(root, 'virune.api.json'), 'utf8'), snapshot);
});

test('CLI api keeps module and declaration order across host locales', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	await writeFile(join(root, 'src/main.virune'), 'pub fn idea() -> Int => 1\npub record Item { value: Int }\n');
	await writeFile(join(root, 'src/Ändra.virune'), 'pub fn change() -> Int => 2\n');
	await writeFile(join(root, 'src/zoo.virune'), 'pub fn visit() -> Int => 3\n');
	const env = (locale: string) => ({ ...process.env, LANG: locale, LC_ALL: locale });
	await runCli(['api'], root, env('en_US.UTF-8'));
	await runCli(['api', '--check'], root, env('tr_TR.UTF-8'));
	await runCli(['api', '--check'], root, env('sv_SE.UTF-8'));
});

test('CLI api rejects ambiguous output options before writing a snapshot', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const before = await readdir(root);
	for (const args of [['--out'], ['--out', '--check'], ['--out', 'a.json', '--out', 'b.json']]) {
		await assert.rejects(runCli(['api', ...args], root), /Usage: virune api/u);
	}
	assert.deepEqual(await readdir(root), before);
});

test('CLI api refuses to update a snapshot shared through a hard link', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const snapshot = join(root, 'virune.api.json');
	const archived = join(root, 'original.json');
	await runCli(['api', root]);
	await link(snapshot, archived);
	const prior = await readFile(archived);
	await writeFile(join(root, 'src/main.virune'), 'pub fn next() -> Int => 2\n');
	await assert.rejects(runCli(['api', root]), /Cannot overwrite/u);
	assert.deepEqual(await readFile(archived), prior);
});

test('CLI api checks a linked snapshot without overwriting it or creating missing output', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const source = join(root, 'reference.json');
	const target = join(root, 'virune.api.json');
	await runCli(['api', root, '--out', source]);
	await assert.rejects(runCli(['api', root, '--check']), /snapshot is out of date/u);
	assert.ok(!(await readdir(root)).includes('virune.api.json'));
	const prior = await readFile(source);
	// A file symlink requires special privileges on some Windows runners.
	if (process.platform === 'win32') await link(source, target);
	else await symlink(source, target);
	await runCli(['api', root, '--check']);
	await writeFile(join(root, 'src/main.virune'), 'pub fn next() -> Int => 2\n');
	await assert.rejects(runCli(['api', root]), /Cannot overwrite/u);
	assert.deepEqual(await readFile(source), prior);
	assert.deepEqual(await readFile(target), prior);
});

test('CLI api leaves project inputs and unrelated JSON untouched', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	await writeFile(join(root, 'virune.api.json'), JSON.stringify({ schemaVersion: 1, languageVersion: '1.0', modules: [], notes: ['keep'] }));
	for (const file of ['src/main.virune', 'virune.json', 'package.json', 'virune.api.json']) {
		const path = join(root, file);
		const before = await readFile(path);
		const args = file === 'virune.api.json' ? ['api'] : ['api', '--out', file];
		await assert.rejects(runCli(args, root), /Cannot overwrite/u);
		assert.deepEqual(await readFile(path), before);
	}
});

test('CLI api updates a snapshot copied from another checkout without rewriting unchanged output', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const output = join(root, 'exported.json');
	await writeFile(output, JSON.stringify({ schemaVersion: 1, languageVersion: '1.0', modules: [] }, null, 2) + '\r\n');
	const args = ['api', '--out', output];
	await assert.rejects(runCli([...args, '--check'], root), /snapshot is out of date/u);
	await runCli(args, root);
	const generated = await readFile(output, 'utf8');
	assert.match(generated, /main\.virune/u);
	await utimes(output, 1, 1);
	const read = async () => {
		const file = await open(output, 'r');
		try {
			const { mtimeMs, dev, ino } = await file.stat();
			return { mtimeMs, dev, ino, text: await file.readFile('utf8') };
		} finally {
			await file.close();
		}
	};
	const before = await read();
	await runCli(args, root);
	assert.deepEqual(await read(), before);
	await writeFile(join(root, 'src/main.virune'), 'pub fn answer() -> Int => 42\n');
	await runCli(args, root);
	assert.match(await readFile(output, 'utf8'), /fn answer/u);
});

test('CLI api replaces a longer snapshot using UTF-8 byte lengths', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const source = join(root, 'src/main.virune');
	const record = (name: string) => 'pub record Label derives Json {\n @jsonName("' + name + '")\n value: String\n}\n';
	await writeFile(source, record('旧ラベル'.repeat(32)));
	await runCli(['api', root]);
	await writeFile(source, record('新しい名前'));
	await runCli(['api', root]);
	const snapshot = await readFile(join(root, 'virune.api.json'), 'utf8');
	assert.match(snapshot, /新しい名前/u);
	assert.doesNotMatch(snapshot, /旧ラベル/u);
	assert.equal(JSON.parse(snapshot).schemaVersion, 1);
	await runCli(['api', root, '--check']);
});

test('CLI api accepts --out without mistaking its value for the project root', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const output = join(root, 'snapshots/public-api.json');
	assert.match((await runCli(['api', '--out', output], root)).stdout, /Wrote public API snapshot/u);
	const snapshot = JSON.parse(await readFile(output, 'utf8')) as { languageVersion: string };
	assert.equal(snapshot.languageVersion, '1.0');
});

test('CLI run creates a task context for async main without user arguments', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	await writeFile(join(root, 'src/main.virune'), 'pub async fn main() -> Result<Unit, String> uses Console, Task {\n\tawait Task.sleep(Duration.milliseconds(1))\n\tConsole.print("async main")\n\treturn Ok(Unit)\n}\n');
	assert.match((await runCli(['run', root])).stdout, /async main/u);
});

test('CLI check validates unimported source modules and API snapshots include them', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	await writeFile(join(root, 'src/domain.virune'), 'pub record DomainValue {\n\tvalue: String\n}\n');
	assert.match((await runCli(['check', root])).stdout, /Checked 2 module/u);
	await runCli(['api', root]);
	const snapshot = JSON.parse(await readFile(join(root, 'virune.api.json'), 'utf8')) as { modules: readonly { path: string }[] };
	assert.deepEqual(snapshot.modules.map(module => module.path), ['domain.virune', 'main.virune']);
	await writeFile(join(root, 'src/broken.virune'), 'fn broken() -> String {\n\treturn 1\n}\n');
	await assert.rejects(runCli(['check', root]));
});
