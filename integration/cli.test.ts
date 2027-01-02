import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { realpathSync } from 'node:fs';
import { chmod, link, mkdir, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { compileSource } from '@virune/compiler';
import { makeCliProject, repositoryRoot, runCli } from './cli-test-helpers.js';

test('temporary CLI projects expire with their test without removing other projects', async context => {
	const other = await makeCliProject();
	const marker = join(other, 'marker');
	await writeFile(marker, 'keep');
	await context.test('create an initialized project', async child => {
		const root = await makeCliProject();
		assert.notEqual(root, '');
		// Node 24.0.0 returns void from context.test(). Register these
		// checks after the project's cleanup, while the parent is alive.
		child.after(async () => {
			await assert.rejects(stat(root), { code: 'ENOENT' });
			assert.equal(await readFile(marker, 'utf8'), 'keep');
		});
		await runCli(['init', root]);
		assert.ok((await readFile(join(root, 'package.json'), 'utf8')).length > 0);
	});
});


test('CLI init, check, build and run form a complete workflow', async () => {
	const root = await makeCliProject();
	const init = await runCli(['init', root]);
	assert.match(init.stdout, /Initialized Virune project/u);
	assert.match(init.stdout, /Next steps:/u);
	assert.match(init.stdout, /npm install/u);
	assert.match(init.stdout, /npm run check/u);
	assert.match(init.stdout, /npm run start/u);
	assert.match(init.stdout, /README\.md#quick-start/u);
	const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
		dependencies: Record<string, string>;
		devDependencies: Record<string, string>;
	};
	const repositoryManifest = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8')) as { version: string };
	const version = repositoryManifest.version;
	assert.equal(manifest.dependencies['@virune/runtime'], version);
	assert.equal(manifest.dependencies['@virune/stdlib'], version);
	assert.equal(manifest.devDependencies['@virune/cli'], version);
	const projectReadme = await readFile(join(root, 'README.md'), 'utf8');
	assert.match(projectReadme, new RegExp(`Generated with Virune ${version.replaceAll('.', '\\.')}`, 'u'));
	assert.match(projectReadme, /npm run check/u);
	assert.match(projectReadme, /npm test/u);
	assert.match(projectReadme, /npm run start/u);
	assert.doesNotMatch(projectReadme, /\/docs\//u);
	assert.match(projectReadme, new RegExp(`blob/v${version.replaceAll('.', '\\.')}/spec/README\\.md`, 'u'));
	assert.match(projectReadme, new RegExp(`blob/v${version.replaceAll('.', '\\.')}/spec/standard-library\\.md`, 'u'));
	assert.match(projectReadme, new RegExp(`blob/v${version.replaceAll('.', '\\.')}/spec/js-interop\\.md`, 'u'));
	assert.match((await runCli(['check', root])).stdout, /Checked 1 module/u);
	assert.match((await runCli(['build', root])).stdout, /Built 1 module/u);
	assert.match(await readFile(join(root, 'dist/main.js'), 'utf8'), /export function main/u);
	assert.match((await runCli(['run', root])).stdout, /Hello from Virune/u);
});

test('CLI init preserves existing project files', async () => {
	const root = await makeCliProject();
	await mkdir(root, { recursive: true });
	await writeFile(join(root, 'README.md'), '# Existing project\n');
	await mkdir(join(root, 'src'), { recursive: true });
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Unit {\n\treturn Unit\n}\n');
	await runCli(['init', root]);
	assert.equal(await readFile(join(root, 'README.md'), 'utf8'), '# Existing project\n');
	assert.equal(await readFile(join(root, 'src/main.virune'), 'utf8'), 'pub fn main() -> Unit {\n\treturn Unit\n}\n');
});


test('official sample compiles, runs, and strips the argument separator', async () => {
	const root = join(repositoryRoot, 'examples/user-directory');
	assert.match((await runCli(['check', root])).stdout, /Checked 1 module/u);
	const result = await runCli(['run', root, '--', 'Alice', 'Bob']);
	assert.match(result.stdout, /Alice <alice@example.com>/u);
	assert.match(result.stdout, /Bob <未登録>/u);
	assert.match(result.stdout, /選択されたユーザー: Bob/u);
	assert.match(result.stdout, /引数の数: 2/u);
});

test('CLI discovers unimported test modules from test.include', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src'), { recursive: true });
	await writeFile(join(root, 'virune.json'), JSON.stringify({
		languageVersion: '1.0', platform: 'node', sourceDir: 'src', outDir: 'dist', entry: 'src/main.virune', target: 'es2022', sourceMap: true, sourcesContent: true,
		test: { include: ['**/*.spec.virune'] },
	}));
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Unit {\n\treturn Unit\n}\n');
	await writeFile(join(root, 'src/math.spec.virune'), 'test "addition" {\n\texpect(1 + 1 == 2)\n}\n');
	const result = await runCli(['test', root]);
	const output = `${result.stdout}\n${result.stderr}`;
	assert.match(output, /addition/u);
	assert.match(output, /pass 1/u);
});

test('CLI formatter check detects and then fixes formatting', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src'), { recursive: true });
	const file = join(root, 'src/main.virune');
	await writeFile(file, 'pub fn main()->Unit {\nreturn Unit\n}\n');
	await assert.rejects(runCli(['fmt', '--check', root]));
	assert.match((await runCli(['fmt', root])).stdout, /Formatted/u);
	assert.match((await runCli(['fmt', '--check', root])).stdout, /Checked 1 file/u);
});

test('CLI bind checks output options before writing any bindings', async () => {
	const root = await makeCliProject();
	const declaration = join(root, 'lib.d.ts');
	await writeFile(declaration, 'export function parse(value: string): string;\n');
	for (const options of [['--out'], ['--out', '--module', 'lib'], ['--out', 'x', '--out', 'y']]) {
		await assert.rejects(runCli(['bind', declaration, ...options], root), /Usage: virune bind/u);
	}
	assert.deepEqual(await readdir(root), ['lib.d.ts']);
	await runCli(['bind', '--out', 'codec.virune', declaration, '--module', 'lib'], root);
	assert.match(await readFile(join(root, 'codec.virune'), 'utf8'), /pub fn parse/u);
});

test('CLI bind rejects linked output files and reserves its generation record', async () => {
	const root = await makeCliProject();
	const declaration = join(root, 'lib.d.ts');
	await writeFile(declaration, 'export function parse(value: string): string;\n');
	const output = join(root, 'lib.virune');
	const command = ['bind', declaration, '--out', output];
	const record = join(root, '.virune-cache/in-place-v1.json');
	await assert.rejects(runCli(['bind', declaration, '--out', record], root), /Cannot overwrite/u);
	await runCli(command, root);
	const first = await readFile(output, 'utf8');
	await link(output, join(root, 'backup.virune'));
	await writeFile(declaration, 'export function convert(value: string): string;\n');
	await assert.rejects(runCli(command, root), /Cannot overwrite/u);
	assert.equal(await readFile(output, 'utf8'), first);
	assert.equal(await readFile(join(root, 'backup.virune'), 'utf8'), first);
});

test('CLI bind keeps the generation record separate from output through directory aliases', async () => {
	const root = await makeCliProject();
	const cache = join(root, '.virune-cache');
	const alias = join(root, 'generated');
	await mkdir(cache);
	await symlink(cache, alias, process.platform === 'win32' ? 'junction' : 'dir');
	await writeFile(join(root, 'lib.d.ts'), 'export function parse(value: string): string;\n');
	for (const output of ['in-place-v1.json', 'in-place-v1.json/output.virune']) {
		await assert.rejects(runCli(['bind', 'lib.d.ts', '--out', join(alias, output)], root), /Cannot overwrite/u);
		assert.deepEqual(await readdir(cache), []);
	}
});

test('CLI bind can recover matching generated files without a local cache', async () => {
	const root = await makeCliProject();
	const original = await makeCliProject();
	const input = 'export function parse(value: string): string;\n';
	const changed = 'export function convert(value: string): string;\n';
	const command = ['bind', 'lib.d.ts', '--out', 'lib.virune'];
	await writeFile(join(original, 'lib.d.ts'), input);
	await runCli(command, original);
	const output = join(root, 'lib.virune');
	const declaration = join(root, 'lib.d.ts');
	const generated = await readFile(join(original, 'lib.virune'), 'utf8');
	await writeFile(output, generated);
	await writeFile(declaration, changed);
	await assert.rejects(runCli(command, root), /Cannot overwrite/u);
	assert.equal(await readFile(output, 'utf8'), generated);
	await writeFile(declaration, input);
	await runCli(command, root);
	await writeFile(declaration, changed);
	await runCli(command, root);
	assert.match(await readFile(output, 'utf8'), /pub fn convert/u);
});

test('CLI bind preserves hand-written sources and its declaration input', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src/ffi'), { recursive: true });
	const declaration = join(root, 'lib.d.ts');
	const input = 'export function parse(value: string): string;\n';
	const output = join(root, 'src/ffi/lib.virune');
	const source = 'pub fn main() -> Int => 42\n';
	await writeFile(declaration, input);
	await writeFile(output, source);
	await assert.rejects(runCli(['bind', declaration, '--module', 'lib'], root), /Cannot overwrite/u);
	await assert.rejects(runCli(['bind', declaration, '--out', declaration], root), /Cannot overwrite/u);
	assert.equal(await readFile(output, 'utf8'), source);
	assert.equal(await readFile(declaration, 'utf8'), input);
});

test('CLI bind updates its own output until a developer edits it', async () => {
	const root = await makeCliProject();
	const declaration = join(root, 'lib.d.ts');
	const output = join(root, 'src/ffi/lib.virune');
	const command = ['bind', declaration, '--module', 'lib'];
	await writeFile(declaration, 'export function parse(value: string): string;\n');
	await runCli(command, root);
	const first = await readFile(output, 'utf8');
	assert.match(first, /pub fn parse/u);
	await runCli(command, root);
	assert.equal(await readFile(output, 'utf8'), first);
	await writeFile(declaration, 'export function convert(value: string): string;\n');
	await runCli(command, root);
	const next = await readFile(output, 'utf8');
	assert.match(next, /pub fn convert/u);
	const edited = next + '\n// Keep this manual mapping.\n';
	await writeFile(output, edited);
	await assert.rejects(runCli(command, root), /Cannot overwrite/u);
	assert.equal(await readFile(output, 'utf8'), edited);
});

test('CLI bind keeps distinct scoped packages with the same basename separate', async () => {
	const root = await makeCliProject();
	for (const scope of ['a', 'b']) {
		const directory = join(root, 'node_modules', '@' + scope, 'codec');
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, 'package.json'), JSON.stringify({ name: '@' + scope + '/codec', types: 'index.d.ts' }));
		await writeFile(join(directory, 'index.d.ts'), `export function ${scope}(value: string): string;\n`);
	}
	const output = join(root, 'src/ffi/codec.virune');
	await runCli(['bind', '@a/codec'], root);
	const first = await readFile(output, 'utf8');
	assert.match(first, /@a\/codec/u);
	await assert.rejects(runCli(['bind', '@b/codec'], root), /Cannot overwrite/u);
	assert.equal(await readFile(output, 'utf8'), first);
	const other = join(root, 'src/ffi/b-codec.virune');
	await runCli(['bind', '@b/codec', '--out', other], root);
	assert.match(await readFile(other, 'utf8'), /@b\/codec/u);
});

test('CLI bind distinguishes packages that share a declaration file', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'shared'));
	await writeFile(join(root, 'shared/index.d.ts'), 'export function parse(value: string): string;\n');
	for (const scope of ['a', 'b']) {
		const directory = join(root, 'node_modules', '@' + scope, 'codec');
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, 'package.json'), JSON.stringify({ name: '@' + scope + '/codec', types: '../../../shared/index.d.ts' }));
	}
	const output = join(root, 'src/ffi/codec.virune');
	await runCli(['bind', '@a/codec'], root);
	const first = await readFile(output, 'utf8');
	await assert.rejects(runCli(['bind', '@b/codec'], root), /Cannot overwrite/u);
	assert.equal(await readFile(output, 'utf8'), first);
	await writeFile(join(root, 'shared/index.d.ts'), 'export function convert(value: string): string;\n');
	await runCli(['bind', '@a/codec'], root);
	assert.match(await readFile(output, 'utf8'), /pub fn convert/u);
});

test('CLI bind reserves metadata paths regardless of case', async () => {
	const root = await makeCliProject();
	await writeFile(join(root, 'lib.d.ts'), 'export function parse(value: string): string;\n');
	for (const output of ['.VIRUNE-CACHE/in-place-v1.json', '.Virune-Cache/IN-PLACE-V1.JSON/child.virune']) {
		await assert.rejects(runCli(['bind', 'lib.d.ts', '--out', output], root), /Cannot overwrite/u);
		assert.deepEqual(await readdir(root), ['lib.d.ts']);
	}
});

test('CLI bind does not publish when its receipt cannot be staged', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
	const root = await makeCliProject();
	const destination = await makeCliProject();
	await writeFile(join(root, 'lib.d.ts'), 'export function parse(value: string): string;\n');
	await chmod(root, 0o555);
	try {
		await assert.rejects(runCli(['bind', 'lib.d.ts', '--out', join(destination, 'lib.virune')], root), /EACCES|permission denied/ui);
		assert.deepEqual(await readdir(destination), []);
	} finally {
		await chmod(root, 0o755);
	}
});

test('CLI bind generates type-checkable Virune FFI declarations from TypeScript declarations', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src/ffi'), { recursive: true });
	const declaration = join(root, 'example.d.ts');
	await writeFile(declaration, 'export interface User { readonly name: string; readonly nickname?: string }\nexport function parse(value: string): User;\nexport function load(id: number): Promise<User>;\n');
	const output = join(root, 'src/ffi/example.virune');
	assert.match((await runCli(['bind', declaration, '--out', output, '--module', 'example-lib'], root)).stdout, /Generated 2 function binding/u);
	const text = await readFile(output, 'utf8');
	assert.match(text, /pub record User/u);
	assert.match(text, /pub async fn load/u);
	const compiled = compileSource({ id: 1, path: output, text }, { emit: false });
	assert.deepEqual(compiled.diagnostics.filter(item => item.severity === 'error'), []);
	assert.match((await runCli(['fmt', '--check', output], root)).stdout, /Checked 1 file/u);
});


test('CLI bind preserves generic data types and reports unsupported TypeScript constructs', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src/ffi'), { recursive: true });
	const declaration = join(root, 'complex.d.ts');
	await writeFile(declaration, `export interface Box<T> {
	readonly value: T;
	readonly next?: Box<T>;
	readonly tags: readonly string[];
}
export type Mapper = (value: string) => Promise<number>;
export type Pair = readonly [string, number];
export function transform<T>(value: T, callback: (value: T) => Promise<string>, ...rest: readonly number[]): Promise<string>;
export function choose(value: string | number): string;
export function optional(value?: string | null): Promise<string | undefined>;
`);
	const output = join(root, 'src/ffi/complex.virune');
	const result = await runCli(['bind', declaration, '--out', output, '--module', 'complex-lib'], root);
	assert.match(result.stdout, /Generated 3 function binding/u);
	assert.match(result.stdout, /Unknown fallback/u);
	assert.match(result.stderr, /Tuple/u);
	assert.match(result.stderr, /Union string \| number/u);
	const text = await readFile(output, 'utf8');
	assert.match(text, /pub record Box<T>/u);
	assert.doesNotMatch(text, /Box<T> derives/u);
	assert.match(text, /Callback type/u);
	assert.match(text, /rest: List<Float>/u);
	assert.doesNotMatch(text, /rest: List<List<Float>>/u);
	assert.match(text, /Nullable union string \| null requires explicit null semantics and was mapped to Unknown/u);
	assert.match(text, /async fn nativeOptional\(value\?: Unknown\?\)/u);
	assert.match(text, /pub async fn optional\(value: Unknown\?\)/u);
	const compiled = compileSource({ id: 1, path: output, text }, { emit: false });
	assert.deepEqual(compiled.diagnostics.filter(item => item.severity === 'error'), []);
});

test('CLI interop detects a conflicting runtime asset before writing an adapter or its ABI', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src/lib'), { recursive: true });
	await writeFile(join(root, 'virune.json'), '{}');
	await writeFile(join(root, 'src/lib/text.interop.ts'), 'export function format(value: string): string { return value.trim() }\n');
	await writeFile(join(root, 'src/lib/text.interop.mjs'), 'export function format(value) { return value.toUpperCase() }\n');
	for (const command of ['check', 'build']) {
		await assert.rejects(runCli(['interop', command, root]), error => {
			const { stderr } = error as { stderr: string };
			assert.match(stderr, /error\[INTEROP_ADAPTER\]/u);
			assert.ok(stderr.includes(join('src', 'lib', 'text.interop.mjs')));
			assert.ok(stderr.includes(join('dist', 'lib', 'text.interop.mjs')));
			return true;
		});
	}
	await assert.rejects(stat(join(root, 'dist')), { code: 'ENOENT' });
});

test('a JavaScript asset and a Virune module cannot share the same output', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src/lib'), { recursive: true });
	await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'build' }));
	await writeFile(join(root, 'src/main.virune'), `extern js "./lib/value.js" {
	fn ext() -> Result<Int, JsError> = "value"
}
pub fn read() -> Result<Int, JsError> => ext()
`);
	const asset = join(root, 'src/lib/value.js');
	const provider = join(root, 'src/lib/value.virune');
	const output = join(root, 'build/lib/value.js');
	const original = 'export function value() { return 42 }\n';
	await writeFile(asset, original);
	await runCli(['build', root]);
	assert.equal(await readFile(output, 'utf8'), original);

	await writeFile(asset, 'export function value() { return 43 }\n');
	await writeFile(provider, 'pub fn value() -> Int => 7\n');
	await assert.rejects(runCli(['check', root, '--diagnostic-format=json']), error => {
		const { diagnostics } = JSON.parse((error as { stdout: string }).stdout);
		assert.equal(diagnostics.length, 1);
		assert.equal(diagnostics[0].code, 'L4021');
		assert.equal(diagnostics[0].severity, 'error');
		assert.equal(diagnostics[0].file, provider);
		assert.ok(diagnostics[0].message.includes(join('build', 'lib', 'value.js')));
		assert.ok(diagnostics[0].message.includes(join('src', 'lib', 'value.js')));
		return true;
	});
	await assert.rejects(runCli(['build', root]), error => {
		assert.match((error as { stderr: string }).stderr, /error\[L4021\]/u);
		return true;
	});
	assert.equal(await readFile(output, 'utf8'), original);
	await assert.rejects(stat(output + '.map'), { code: 'ENOENT' });

	// A failed type check removes the module's output path. It must not
	// let the copy replace the last successful file in that case either.
	await writeFile(provider, 'pub fn value() -> Int => "wrong"\n');
	await assert.rejects(runCli(['build', root]), error => {
		assert.match((error as { stderr: string }).stderr, /error\[L2\d{3}\]/u);
		return true;
	});
	assert.equal(await readFile(output, 'utf8'), original);
});

test('an ancestor outDir cannot turn a generated module into a JavaScript input', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src/src'), { recursive: true });
	await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: '.' }));
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 0\n');
	await writeFile(join(root, 'src/src/value.virune'), 'pub fn value() -> Int => 7\n');
	const asset = join(root, 'src/value.js');
	const original = 'export function value() { return 42 }\n';
	for (const command of ['check', 'build']) {
		// Also reject the first build when no asset exists yet. Its output
		// would otherwise become a runtime input on the next build.
		if (command === 'build') await writeFile(asset, original);
		await assert.rejects(runCli([command, root]), error => {
			const { stderr } = error as { stderr: string };
			assert.match(stderr, /error\[L4021\]/u);
			assert.ok(stderr.includes(join('src', 'value.js')));
			return true;
		});
	}
	assert.equal(await readFile(asset, 'utf8'), original);
	await assert.rejects(stat(join(root, 'value.js')), { code: 'ENOENT' });
	await assert.rejects(stat(join(root, 'main.js')), { code: 'ENOENT' });
});

test('a reference to a generated JavaScript module does not itself claim its output', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src'));
	await writeFile(join(root, 'virune.json'), '{}');
	await writeFile(join(root, 'src/main.virune'), 'extern js "../dist/value.js" {}\npub fn read() -> Int => 1\n');
	await writeFile(join(root, 'src/value.virune'), 'pub fn value() -> Int => 7\n');
	const asset = 'export function value() { return 42 }\n';
	await writeFile(join(root, 'src/value.mjs'), asset);
	await runCli(['build', root]);
	assert.equal(await readFile(join(root, 'dist/value.mjs'), 'utf8'), asset);
	assert.match(await readFile(join(root, 'dist/value.js'), 'utf8'), /function value\(/u);
});

test('CLI interop check validates project adapters and fails closed on invalid ABI', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const interopDirectory = join(root, 'src/interop');
	await mkdir(interopDirectory, { recursive: true });
	const adapter = join(interopDirectory, 'example.interop.ts');
	await writeFile(adapter, 'export function normalize(value: string): string {\n\treturn value.trim()\n}\n', 'utf8');

	assert.match((await runCli(['interop', 'check', root])).stdout, /Checked 1 TypeScript interop adapter\(s\)\./u);

	await writeFile(adapter, 'export function generic<T>(value: T): T {\n\treturn value\n}\n', 'utf8');
	await assert.rejects(
		runCli(['interop', 'check', root]),
		error => {
			const stderr = (error as Error & { stderr?: string }).stderr ?? '';
			assert.match(stderr, /error\[INTEROP_ADAPTER\]/u);
			assert.match(stderr, /must not be generic/u);
			return true;
		},
	);
});

test('explain reports canonical actionable guidance for safety diagnostics', async () => {
	const result = await runCli(['explain', 'L2097']);
	assert.match(result.stdout, /L2097: A must-use value was ignored/u);
	assert.match(result.stdout, /help: .*discard <expression>/u);
	await assert.rejects(runCli(['explain', 'L9999']), { code: 2 });
});

test('CLI check JSON presents the same must-use fix as the API, without adding platform advice to signature failures', async () => {
	const root = await makeCliProject();
	await runCli(['init', root]);
	const source = 'fn getValue() -> Result<Int, String> => Ok(1)\npub fn main() -> Unit {\n (getValue())\n return Unit\n}\n';
	await writeFile(join(root, 'src/main.virune'), source);
	const api = compileSource({ id: 1, path: 'src/main.virune', text: source }, { emit: false }).diagnostics.find(item => item.code === 'L2097');
	assert.ok(api?.help);
	async function checkJson() {
		try {
			await runCli(['check', root, '--diagnostic-format=json']);
		} catch (error) {
			const failure = error as Error & { code: number; stdout: string };
			assert.equal(failure.code, 1);
			return (JSON.parse(failure.stdout) as { diagnostics: { code: string; message: string; help: string | null; fixIds: string[] }[] }).diagnostics;
		}
		assert.fail('Expected CLI check to reject the project');
	}
	const diagnostics = await checkJson();
	assert.deepEqual(diagnostics.map(item => item.code), ['L2097']);
	assert.equal(diagnostics[0]?.help, api.help);
	assert.deepEqual(diagnostics[0]?.fixIds, api.fixes?.map(fix => fix.id));
	await assert.rejects(runCli(['check', root]), error => (error as { stderr: string }).stderr.includes('help: ' + api.help));
	await writeFile(join(root, 'src/helper.virune'), 'record Secret { value: Int }\npub fn read(p: (String, (Secret, Int))) -> Int => 0\ninternal fn hidden(p: (String, Missing)) -> Int => 0\n');
	await writeFile(join(root, 'src/main.virune'), 'import { read, hidden } from "./helper.virune"\n');
	const visibility = (await checkJson()).filter(item => item.code === 'L4010' || item.code === 'L4011');
	assert.deepEqual([...new Set(visibility.map(item => item.code))].sort(), ['L4010', 'L4011']);
	assert.ok(visibility.every(item => item.help === null && item.fixIds.length === 0));
});

async function adapterProject(outDir: string) {
	const root = await makeCliProject();
	await mkdir(join(root, 'src'));
	await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir, platform: 'node', sourceMap: true }));
	await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
	const adapter = join(root, 'src/worker.interop.ts');
	await writeFile(adapter, 'export function invoke(): number { return 17 }\n');
	await writeFile(join(root, 'src/main.virune'), [
		'import js { invoke } from "../' + outDir + '/worker.interop.mjs"',
		'pub fn main() -> Unit uses JavaScript {',
		'	discard invoke()',
		'	return Unit',
		'}',
		'',
	].join('\n'));
	return { root, adapter };
}

test('CLI check resolves an adapter on a clean tree without writing it', async () => {
	const { root } = await adapterProject('dist');
	await runCli(['check', root]);
	assert.ok(!(await readdir(root)).includes('dist'));
});

test('CLI stages adapters through directory aliases on cold and warm builds', async () => {
	for (const alias of [false, true]) {
		const { root, adapter } = await adapterProject('dist');
		const dist = join(root, 'dist');
		await mkdir(dist);
		if (alias) {
			await symlink(dist, join(root, 'out-link'), process.platform === 'win32' ? 'junction' : 'dir');
			const main = join(root, 'src/main.virune');
			await writeFile(main, (await readFile(main, 'utf8')).replace('../dist/', '../out-link/'));
		}
		await runCli(['check', root]);
		assert.deepEqual(await readdir(dist), []);
		await runCli(['build', root]);
		const files = ['worker.interop.mjs', 'worker.interop.mjs.map', 'worker.interop.virune-abi.json', 'main.js', 'main.js.map'];
		const readOutputs = () => Promise.all(files.map(file => readFile(join(dist, file))));
		const before = await readOutputs();
		assert.match(before[0]!.toString(), /return 17/u);
		await promisify(execFile)(process.execPath, [join(dist, 'main.js')], { cwd: root });
		await writeFile(adapter, 'export function replacement(): number { return 42 }\n');
		for (const command of ['check', 'build']) {
			await assert.rejects(runCli([command, root]), /L4201/u);
			assert.deepEqual(await readOutputs(), before);
		}
		await promisify(execFile)(process.execPath, [join(dist, 'main.js')], { cwd: root });
	}
});

test('CLI stages adapters through dangling links to planned outputs', { skip: process.platform === 'win32' }, async () => {
	for (const kind of ['file', 'dir'] as const) {
		const { root } = await adapterProject('dist');
		const main = join(root, 'src/main.virune');
		const current = await readFile(main, 'utf8');
		const alias = kind === 'file' ? 'worker-link.mjs' : 'out-link';
		const target = kind === 'file' ? 'dist/worker.interop.mjs' : 'dist';
		await symlink(target, join(root, alias), kind);
		await writeFile(main, current.replace('../dist/worker.interop.mjs', '../' + (kind === 'file' ? alias : alias + '/worker.interop.mjs')));
		await runCli(['check', root]);
		assert.ok(!(await readdir(root)).includes('dist'));
		await runCli(['build', root]);
		await promisify(execFile)(process.execPath, [join(root, 'dist/main.js')], { cwd: root });
	}
	const { root } = await adapterProject('dist');
	const main = join(root, 'src/main.virune');
	await symlink('unplanned', join(root, 'out-link'), 'dir');
	await writeFile(main, (await readFile(main, 'utf8')).replace('../dist/', '../out-link/'));
	await assert.rejects(runCli(['check', root]), /L4201/u);
	assert.ok(!(await readdir(root)).includes('dist'));
});

for (const secondLink of [false, true]) {
	test('CLI stages complex aliases only when the Node loader resolves them' + (secondLink ? ' through a second link' : ''), { skip: process.platform === 'win32' }, async () => {
		const root = await makeCliProject();
		for (const directory of ['src/nested', 'dist/nested/deep', 'paths']) await mkdir(join(root, directory), { recursive: true });
		await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'dist', platform: 'node' }));
		await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
		await writeFile(join(root, 'src/nested/worker.interop.ts'), 'export function invoke(): number { return 17 }\n');
		await symlink('../dist/nested/deep', join(root, 'paths/jump'), 'dir');
		if (secondLink) await symlink(join(root, 'dist/nested/worker.interop.mjs'), join(root, 'dist/nested/workerAlias.mjs'), 'file');
		await symlink('paths/jump/../' + (secondLink ? 'workerAlias.mjs' : 'worker.interop.mjs'), join(root, 'view.mjs'), 'file');
		const main = join(root, 'src/main.virune');
		const source = 'import js { invoke } from "../view.mjs"\npub fn main() -> Unit uses JavaScript {\n discard invoke()\n return Unit\n}\n';
		await writeFile(main, source);
		// Probe the actual loader using the same link, before removing the
		// temporary output. Node's realpath changed across supported versions.
		const output = join(root, 'dist/nested/worker.interop.mjs');
		await writeFile(output, 'export function invoke() { return 17; }\n');
		const probe = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', 'import { invoke } from "./view.mjs"; console.log(invoke())'], { cwd: root });
		let loadable = true;
		try {
			assert.equal((await probe()).stdout.trim(), '17');
		} catch (error) {
			assert.match((error as { stderr: string }).stderr, /ENOENT|ERR_MODULE_NOT_FOUND/u);
			loadable = false;
		}
		await unlink(output);
		if (loadable) {
			await runCli(['check', root]);
			assert.ok(!(await readdir(join(root, 'dist/nested'))).includes('worker.interop.mjs'));
			await runCli(['build', root]);
			await promisify(execFile)(process.execPath, [join(root, 'dist/main.js')], { cwd: root });
			assert.equal((await probe()).stdout.trim(), '17');
			const before = await readFile(output);
			await writeFile(join(root, 'src/nested/worker.interop.ts'), 'export function replacement(): number { return 42 }\n');
			for (const command of ['check', 'build']) await assert.rejects(runCli([command, root]), /L4201/u);
			assert.deepEqual(await readFile(output), before);
			assert.equal((await probe()).stdout.trim(), '17');
		} else {
			for (const command of ['check', 'build']) await assert.rejects(runCli([command, root]), /L4201/u);
			assert.ok(!(await readdir(join(root, 'dist/nested'))).includes('worker.interop.mjs'));
			await writeFile(main, source.replace('../view.mjs', '../dist/nested/worker.interop.mjs'));
			await runCli(['build', root]);
			await promisify(execFile)(process.execPath, [join(root, 'dist/main.js')], { cwd: root });
			await writeFile(main, source);
			for (const command of ['check', 'build']) await assert.rejects(runCli([command, root]), /L4201/u);
			await assert.rejects(probe(), /ENOENT|ERR_MODULE_NOT_FOUND/u);
		}
	});
}

test('CLI checks staged symlinked adapters from their Node module location', { skip: process.platform === 'win32' }, async () => {
	const root = await makeCliProject();
	for (const directory of ['src/nested', 'view']) await mkdir(join(root, directory), { recursive: true });
	await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'dist', platform: 'node' }));
	await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
	await writeFile(join(root, 'src/nested/helper.mjs'), 'export function helper() { return "physical"; }\n');
	await writeFile(join(root, 'src/nested/helper.d.mts'), 'export function helper(): string;\n');
	await writeFile(join(root, 'view/helper.mjs'), 'export function helper() { return 42; }\n');
	await writeFile(join(root, 'src/nested/worker.interop.ts'), 'import { helper } from "./helper.mjs"; export function invoke(): string { return helper(); }\n');
	await symlink('../dist/nested/worker.interop.mjs', join(root, 'view/alias.mjs'), 'file');
	const main = join(root, 'src/main.virune');
	const source = 'import js { invoke } from "../view/alias.mjs"\npub fn answer() -> String uses JavaScript => invoke()\npub fn main() -> Unit uses JavaScript {\n discard answer()\n return Unit\n}\n';
	await writeFile(main, source);
	await runCli(['check', root]);
	await runCli(['build', root]);
	await promisify(execFile)(process.execPath, [join(root, 'dist/main.js')], { cwd: root });
	const before = await readFile(join(root, 'dist/main.js'));
	await writeFile(main, source.replace('answer() -> String', 'answer() -> Float'));
	for (const command of ['check', 'build']) await assert.rejects(runCli([command, root]), /L2043/u);
	assert.deepEqual(await readFile(join(root, 'dist/main.js')), before);
});

test('CLI staged runtime format follows a file symlink rather than its alias extension', { skip: process.platform === 'win32' }, async () => {
	const { root } = await adapterProject('dist');
	const main = join(root, 'src/main.virune');
	await symlink('dist/worker.interop.mjs', join(root, 'view.cjs'), 'file');
	await writeFile(main, (await readFile(main, 'utf8')).replace('../dist/worker.interop.mjs', '../view.cjs'));
	await runCli(['check', root]);
	await runCli(['build', root]);
	await promisify(execFile)(process.execPath, [join(root, 'dist/main.js')], { cwd: root });
});

test('CLI refuses a named CommonJS import hidden by a staged ESM-suffix alias', { skip: process.platform === 'win32' }, async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src'));
	await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'dist', platform: 'node' }));
	await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
	await writeFile(join(root, 'src/worker.cjs'), 'module.exports = { invoke: () => 17 };\n');
	await symlink('dist/worker.cjs', join(root, 'view.mjs'), 'file');
	await writeFile(join(root, 'src/main.virune'), 'import js { invoke } from "../view.mjs"\npub fn main() -> Unit uses JavaScript {\n discard invoke()\n return Unit\n}\n');
	for (const command of ['check', 'build']) await assert.rejects(runCli([command, root]), /L4211/u);
	assert.ok(!(await readdir(root)).includes('dist'));
});

test('CLI writes an aliased output only when native and Node paths agree', { skip: process.platform === 'win32' }, async () => {
	const { root } = await adapterProject('dist');
	for (const directory of ['dist', 'aliases', 'real/deep']) await mkdir(join(root, directory), { recursive: true });
	const logical = join(root, 'aliases/materialized.mjs');
	const native = join(root, 'real/materialized.mjs');
	await writeFile(logical, 'export function invoke() { return "keep logical"; }\n');
	await writeFile(native, 'export function invoke() { return "keep native"; }\n');
	await symlink('../real/deep', join(root, 'aliases/jump'), 'dir');
	await symlink('../aliases/jump/../materialized.mjs', join(root, 'dist/worker.interop.mjs'), 'file');
	const before = [await readFile(logical), await readFile(native)];
	const output = join(root, 'dist/worker.interop.mjs');
	let pathsAgree = false;
	try {
		pathsAgree = realpathSync(output) === realpathSync.native(output);
	} catch (error) {
		assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
	}
	if (pathsAgree) {
		await runCli(['check', root]);
		assert.deepEqual([await readFile(logical), await readFile(native)], before);
		await runCli(['build', root]);
		assert.deepEqual(await readFile(logical), before[0]);
		assert.match(await readFile(native, 'utf8'), /return 17/u);
		await promisify(execFile)(process.execPath, [join(root, 'dist/main.js')], { cwd: root });
		const actual = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', 'import { invoke } from "./dist/worker.interop.mjs"; console.log(invoke())'], { cwd: root });
		assert.equal(actual.stdout.trim(), '17');
	} else {
		for (const command of ['check', 'build']) await assert.rejects(runCli([command, root]), /Ambiguous planned runtime output path/u);
		assert.deepEqual([await readFile(logical), await readFile(native)], before);
	}
});

test('CLI stages updates through hard links to an existing adapter output', async () => {
	const { root, adapter } = await adapterProject('dist');
	const dist = join(root, 'dist');
	await runCli(['build', root]);
	const original = join(dist, 'worker.interop.mjs');
	const alias = join(dist, 'linked.mjs');
	await link(original, alias);
	const main = join(root, 'src/main.virune');
	await writeFile(main, (await readFile(main, 'utf8')).replace('worker.interop.mjs', 'linked.mjs'));
	await runCli(['build', root]);
	const before = await readFile(original);
	const mainBefore = await readFile(join(dist, 'main.js'));
	await writeFile(adapter, 'export function replacement(): number { return 42 }\n');
	for (const command of ['check', 'build']) {
		await assert.rejects(runCli([command, root]), /L4201/u);
		assert.deepEqual(await readFile(original), before);
		assert.deepEqual(await readFile(alias), before);
		assert.deepEqual(await readFile(join(dist, 'main.js')), mainBefore);
	}
	await promisify(execFile)(process.execPath, [join(dist, 'main.js')], { cwd: root });
});

test('CLI refuses two planned adapter outputs that share one inode', async () => {
	const { root } = await adapterProject('dist');
	await writeFile(join(root, 'src/other.interop.ts'), 'export function other(): number { return 42 }\n');
	await runCli(['build', root]);
	const original = join(root, 'dist/worker.interop.mjs');
	const other = join(root, 'dist/other.interop.mjs');
	await unlink(other);
	await link(original, other);
	const before = await readFile(original);
	await assert.rejects(runCli(['build', root]), /Conflicting linked runtime output paths/u);
	assert.deepEqual(await readFile(original), before);
	assert.deepEqual(await readFile(other), before);
});

test('a rejected CLI build preserves the previous adapter, map and ABI together', async () => {
	const { root, adapter } = await adapterProject('src');
	const readOutputs = () => Promise.all(['worker.interop.mjs', 'worker.interop.mjs.map', 'worker.interop.virune-abi.json', 'main.js', 'main.js.map']
		.map(file => readFile(join(root, 'src', file), 'utf8')));
	await runCli(['build', root]);
	const before = await readOutputs();
	assert.match(before[0]!, /return 17/u);
	await writeFile(adapter, 'export function invoke(): number { return 42 }\n');
	const other = join(root, 'src/other.virune');
	await writeFile(other, 'pub fn bad() -> Int => "wrong"\n');
	await assert.rejects(runCli(['build', root]), error => {
		assert.match((error as { stderr: string }).stderr, /error\[L2043\]/u);
		return true;
	});
	assert.deepEqual(await readOutputs(), before);
	await writeFile(other, 'pub fn fixed() -> Int => 1\n');
	// Both producers update the same in-place ownership record.
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 42\n');
	await runCli(['build', root]);
	const after = await readOutputs();
	assert.match(after[0]!, /return 42/u);
	assert.notEqual(after[1], before[1]);
	assert.notEqual(after[2], before[2]);
	assert.notEqual(after[3], before[3]);
});

async function plannedImportProject() {
	const root = await makeCliProject();
	await runCli(['init', root]);
	await mkdir(join(root, 'src/lib'));
	await writeFile(join(root, 'src/main.virune'), [
		'import js { load } from "../dist/lib/library.js"',
		'pub fn main() -> Unit uses JavaScript {',
		'	discard load()',
		'	return Unit',
		'}',
		'',
	].join('\n'));
	await writeFile(join(root, 'src/lib/library.js'), 'export { load } from "./value.mjs"\n');
	await writeFile(join(root, 'src/lib/value.mjs'), 'export function load() { console.log("planned value") }\n');
	return root;
}

test('CLI build resolves a planned JavaScript import on a clean output tree', async () => {
	const root = await plannedImportProject();
	await runCli(['build', root]);
	assert.equal(await readFile(join(root, 'dist/lib/library.js'), 'utf8'), 'export { load } from "./value.mjs"\n');
});

test('CLI check leaves planned imports unwritten and run resolves them on its first build', async () => {
	const root = await plannedImportProject();
	await runCli(['check', root]);
	assert.ok(!(await readdir(root)).includes('dist'));
	assert.match((await runCli(['run', root])).stdout, /planned value/u);
});

test('CLI checks source assets in preference to stale copies and preserves the last good output on failure', async () => {
	const root = await plannedImportProject();
	const output = join(root, 'dist/lib/value.mjs');
	await mkdir(join(root, 'dist/lib'), { recursive: true });
	await writeFile(join(root, 'dist/lib/library.js'), 'export { load } from "./value.mjs"\n');
	const prior = 'export function load() { console.log("old value") }\n';
	await writeFile(output, prior);
	await writeFile(join(root, 'src/lib/value.mjs'), 'export const load = 42\n');
	for (const command of ['check', 'build']) {
		await assert.rejects(runCli([command, root]), error => {
			assert.match((error as { stderr: string }).stderr, /error\[L4204\].*\b42\b/u);
			return true;
		});
		assert.equal(await readFile(output, 'utf8'), prior);
	}
});

test('in-place CLI check and build preserve edited JavaScript without source maps', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src'));
	await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'src', sourceMap: false }));
	const entry = join(root, 'src/main.virune');
	const file = join(root, 'src/main.js');
	await writeFile(entry, 'pub fn main() -> Int => 1\n');
	await runCli(['check', root]);
	assert.deepEqual(await readdir(join(root, 'src')), ['main.virune']);
	await assert.rejects(stat(join(root, '.virune-cache')), { code: 'ENOENT' });
	await runCli(['build', root]);
	const first = await readFile(file, 'utf8');
	await writeFile(entry, 'pub fn main() -> Int => 2\n');
	await runCli(['build', root]);
	assert.notEqual(await readFile(file, 'utf8'), first);
	const original = 'export const original = 3\n';
	await writeFile(file, original);
	for (const command of ['check', 'build']) {
		await assert.rejects(runCli([command, root]), error => {
			assert.match((error as { stderr: string }).stderr, /error\[L4022\]/u);
			return true;
		});
		assert.equal(await readFile(file, 'utf8'), original);
	}
});

test('a failed CLI build preserves the previous module together with its runtime assets', async () => {
	const root = await plannedImportProject();
	await runCli(['build', root]);
	const mainOutput = join(root, 'dist/main.js');
	const before = await readFile(mainOutput, 'utf8');
	await writeFile(join(root, 'src/lib/new.js'), 'export function load() { console.log("new") }\n');
	await writeFile(join(root, 'src/main.virune'), [
		'import js { load } from "../dist/lib/new.js"',
		'pub fn main() -> Unit uses JavaScript {',
		' discard load()',
		' return Unit',
		'}',
		'',
	].join('\n'));
	await writeFile(join(root, 'src/bad.virune'), 'pub fn invalid() -> Int => "not an Int"\n');
	await assert.rejects(runCli(['build', root]), error => {
		assert.match((error as { stderr: string }).stderr, /error\[L2043\]/u);
		return true;
	});
	assert.equal(await readFile(mainOutput, 'utf8'), before);
	await assert.rejects(stat(join(root, 'dist/lib/new.js')), { code: 'ENOENT' });
});

test('a mixed CLI pair refuses shared output writes before running an adapter', async () => {
	const main = join(repositoryRoot, 'packages/cli/dist/src/main.js');
	for (const [specifier, implementation, exportName] of [
		['@virune/compiler/experimental', 'packages/compiler/dist/src/experimental-api.js', 'buildProject'],
		['@virune/js-interop', 'packages/js-interop/dist/src/index.js', 'buildInteropAdapters'],
	]) {
		const root = await makeCliProject();
		await mkdir(join(root, 'src'));
		await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'src', sourceMap: false }));
		await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 42\n');
		await writeFile(join(root, 'src/main.js'), 'handwritten\n');
		await writeFile(join(root, 'src/extra.interop.ts'), 'export function invoke(): number { return 1 }\n');
		const url = pathToFileURL(join(repositoryRoot, implementation!)).href;
		const wrapper = `export * from ${JSON.stringify(url)}; import { ${exportName} as original } from ${JSON.stringify(url)}; export const ${exportName} = (...args) => original(...args);`;
		const wrapperUrl = 'data:text/javascript;base64,' + Buffer.from(wrapper).toString('base64');
		const hook = `import { registerHooks } from 'node:module'; registerHooks({ resolve(s, c, next) { return s === ${JSON.stringify(specifier)} ? { url: ${JSON.stringify(wrapperUrl)}, shortCircuit: true } : next(s,c); } });`;
		const hookUrl = 'data:text/javascript;base64,' + Buffer.from(hook).toString('base64');
		await assert.rejects(promisify(execFile)(process.execPath, ['--import', hookUrl, main, 'build', root]), error => {
			assert.match((error as { stderr: string }).stderr, /requires matching compiler and JS-interop build protection/u);
			return true;
		});
		assert.equal(await readFile(join(root, 'src/main.js'), 'utf8'), 'handwritten\n');
		await assert.rejects(stat(join(root, 'src/extra.interop.mjs')), { code: 'ENOENT' });
	}
});

test('clean refuses source, ancestor and outside-project output directories before deleting anything', async () => {
	const sandbox = await makeCliProject();
	const root = join(sandbox, 'project');
	await mkdir(join(root, 'src', 'nested'), { recursive: true });
	await mkdir(join(sandbox, 'outside'));
	await mkdir(join(root, '.virune-cache'));
	const source = join(root, 'src/nested/main.virune');
	const outside = join(sandbox, 'outside/keep');
	const cache = join(root, '.virune-cache/keep');
	await writeFile(source, 'pub fn main() -> Int => 1\n');
	await writeFile(outside, 'outside');
	await writeFile(cache, 'cache');
	await writeFile(join(root, 'handwritten.txt'), 'keep');
	for (const outDir of ['src/nested', 'src', '.', '../outside', 'handwritten.txt']) {
		await writeFile(join(root, 'virune.json'), JSON.stringify({ sourceDir: 'src/nested', entry: 'src/nested/main.virune', outDir }));
		await assert.rejects(runCli(['clean', root]), /Cannot clean unsafe output directory/u);
		assert.equal(await readFile(source, 'utf8'), 'pub fn main() -> Int => 1\n');
		assert.equal(await readFile(outside, 'utf8'), 'outside');
		assert.equal(await readFile(cache, 'utf8'), 'cache');
		assert.equal(await readFile(join(root, 'handwritten.txt'), 'utf8'), 'keep');
	}
	// A path with a different spelling must not hide the actual source.
	await symlink(join(root, 'src/nested'), join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
	await writeFile(join(root, 'virune.json'), JSON.stringify({ sourceDir: 'src/nested', entry: 'src/nested/main.virune', outDir: 'linked' }));
	await assert.rejects(runCli(['clean', root]), /Cannot clean unsafe output directory/u);
	assert.equal(await readFile(source, 'utf8'), 'pub fn main() -> Int => 1\n');
	assert.equal(await readFile(cache, 'utf8'), 'cache');
	// A broken alias is not a genuinely absent output directory.
	if (process.platform !== 'win32') {
		await symlink(join(root, 'missing'), join(root, 'broken'), 'dir');
		await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'broken' }));
		await assert.rejects(runCli(['clean', root]), /Cannot clean unsafe output directory/u);
		assert.equal(await readFile(cache, 'utf8'), 'cache');
	}
});

test('clean needs a project even when the default output and cache already exist', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'dist'));
	await mkdir(join(root, '.virune-cache'));
	const file = join(root, 'dist/keep.js');
	const cache = join(root, '.virune-cache/keep');
	await writeFile(file, 'keep');
	await writeFile(cache, 'cache');
	await assert.rejects(runCli(['clean', root]), /Cannot clean without virune\.json/u);
	assert.equal(await readFile(file, 'utf8'), 'keep');
	assert.equal(await readFile(cache, 'utf8'), 'cache');

	await mkdir(join(root, 'src'));
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 1\n');
	await runCli(['clean', root]);
	assert.deepEqual(await readdir(root), ['src']);
});

test('clean preserves configured paths below existing directory aliases', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'dist'));
	const file = join(root, 'dist/keep.js');
	await writeFile(file, 'keep');
	await symlink(join(root, 'dist'), join(root, 'input'), process.platform === 'win32' ? 'junction' : 'dir');
	for (const config of [{ entry: 'input/future/main.virune' }, { sourceDir: 'input/future' }]) {
		await writeFile(join(root, 'virune.json'), JSON.stringify(config));
		await assert.rejects(runCli(['clean', root]), /Cannot clean unsafe output directory/u);
		assert.equal(await readFile(file, 'utf8'), 'keep');
	}
});

test('clean protects the settings file behind a symlink before removing either directory', async () => {
	for (const directory of ['dist', '.virune-cache']) {
		const root = await makeCliProject();
		await mkdir(join(root, 'dist'));
		await mkdir(join(root, '.virune-cache'));
		const file = join(root, directory, 'project.json');
		await writeFile(file, '{}');
		await symlink(file, join(root, 'virune.json'), 'file');
		await assert.rejects(runCli(['clean', root]), /Cannot clean unsafe output directory/u);
		assert.equal(await readFile(join(root, 'virune.json'), 'utf8'), '{}');
		assert.deepEqual((await readdir(root)).sort(), ['.virune-cache', 'dist', 'virune.json']);
	}
});

test('clean preserves every link required to read project settings', async () => {
	for (const directory of ['dist', '.virune-cache', 'config']) {
		const root = await makeCliProject();
		for (const name of ['dist', '.virune-cache', 'config', 'src']) await mkdir(join(root, name));
		const settings = join(root, 'virune.json');
		const contents = JSON.stringify({ outDir: 'dist' });
		await writeFile(join(root, 'settings.json'), contents);
		await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 1\n');
		await writeFile(join(root, 'dist/main.js'), 'generated');
		await writeFile(join(root, '.virune-cache/keep'), 'cache');
		await symlink(join('..', 'settings.json'), join(root, directory, 'settings-link'), 'file');
		await symlink(join(directory, 'settings-link'), settings, 'file');
		assert.equal(await readFile(settings, 'utf8'), contents);
		if (directory === 'config') {
			await runCli(['clean', root]);
			await assert.rejects(stat(join(root, 'dist')), { code: 'ENOENT' });
			await assert.rejects(stat(join(root, '.virune-cache')), { code: 'ENOENT' });
		} else {
			await assert.rejects(runCli(['clean', root]), /Cannot clean unsafe output directory/u);
			assert.equal(await readFile(join(root, 'dist/main.js'), 'utf8'), 'generated');
			assert.equal(await readFile(join(root, '.virune-cache/keep'), 'utf8'), 'cache');
		}
		assert.equal(await readFile(settings, 'utf8'), contents);
	}
});

test('clean preserves directory links needed by existing and future source paths', async () => {
	const root = await makeCliProject();
	for (const name of ['dist', 'src', '.virune-cache']) await mkdir(join(root, name));
	const type = process.platform === 'win32' ? 'junction' : 'dir';
	await symlink(join(root, 'src'), join(root, '.virune-cache/to-source'), type);
	await symlink(join(root, '.virune-cache/to-source'), join(root, 'input'), type);
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 1\n');
	await writeFile(join(root, 'dist/main.js'), 'generated');
	for (const config of [{ entry: 'input/main.virune' }, { sourceDir: 'input/future' }]) {
		await writeFile(join(root, 'virune.json'), JSON.stringify(config));
		await assert.rejects(runCli(['clean', root]), /Cannot clean unsafe output directory/u);
		assert.equal(await readFile(join(root, 'dist/main.js'), 'utf8'), 'generated');
		assert.equal(await readFile(join(root, 'input/main.virune'), 'utf8'), 'pub fn main() -> Int => 1\n');
	}
});

test('clean validates config and still removes dedicated generated directories', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src'));
	await mkdir(join(root, 'dist'));
	await mkdir(join(root, '.virune-cache'));
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 1\n');
	await writeFile(join(root, 'dist/main.js'), 'generated');
	await writeFile(join(root, '.virune-cache/keep'), 'cache');
	await writeFile(join(root, 'virune.json'), '{ bad');
	await assert.rejects(runCli(['clean', root]), /Invalid virune.json/u);
	assert.equal(await readFile(join(root, 'dist/main.js'), 'utf8'), 'generated');
	assert.equal(await readFile(join(root, '.virune-cache/keep'), 'utf8'), 'cache');
	await writeFile(join(root, 'virune.json'), '{}');
	await runCli(['clean', root]);
	await assert.rejects(stat(join(root, 'dist')), { code: 'ENOENT' });
	await assert.rejects(stat(join(root, '.virune-cache')), { code: 'ENOENT' });
	assert.equal(await readFile(join(root, 'src/main.virune'), 'utf8'), 'pub fn main() -> Int => 1\n');
});


test('clean protects secondary source files, adapter inputs and nested project metadata', async () => {
	const root = await makeCliProject();
	await mkdir(join(root, 'src/output/nested'), { recursive: true });
	await mkdir(join(root, '.virune-cache'));
	await writeFile(join(root, 'src/main.virune'), 'pub fn main() -> Int => 1\n');
	await writeFile(join(root, '.virune-cache/keep'), 'cache');
	await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'src/output' }));
	for (const name of ['helper.virune', 'helper.interop.ts', 'virune.json', '.git']) {
		const path = join(root, 'src/output/nested', name);
		await writeFile(path, 'input');
		await assert.rejects(runCli(['clean', root]), /Cannot clean unsafe output directory/u);
		assert.equal(await readFile(path, 'utf8'), 'input');
		assert.equal(await readFile(join(root, '.virune-cache/keep'), 'utf8'), 'cache');
		await rm(path);
	}
	await mkdir(join(root, '.git/objects'), { recursive: true });
	await writeFile(join(root, '.git/objects/keep'), 'metadata');
	await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: '.git/objects' }));
	await assert.rejects(runCli(['clean', root]), /Cannot clean unsafe output directory/u);
	assert.equal(await readFile(join(root, '.git/objects/keep'), 'utf8'), 'metadata');
	await writeFile(join(root, 'virune.json'), JSON.stringify({ outDir: 'src/output' }));
	await writeFile(join(root, 'src/output/nested/helper.js'), 'generated');
	await runCli(['clean', root]);
	await assert.rejects(stat(join(root, 'src/output')), { code: 'ENOENT' });
	assert.equal(await readFile(join(root, 'src/main.virune'), 'utf8'), 'pub fn main() -> Int => 1\n');
});
