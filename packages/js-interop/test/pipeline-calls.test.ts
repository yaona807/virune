import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { compileSource } from '@virune/compiler/experimental';
import { TypeScriptInteropProvider } from '../src/index.js';
import { fixtureRoot } from './fixture.js';

test('an explicit piped JavaScript call requires a proven signature and the JavaScript effect', async () => {
	const root = await fixtureRoot();
	const provider = new TypeScriptInteropProvider({ projectRoot: root });
	const run = (value: string, effects: string) => compileSource({
		id: 1,
		path: join(root, 'src/main.virune'),
		text: 'import js { greet } from "./library.js"\nfn read() -> String' + effects + ' => ' + value + ' |> greet()\n',
	}, { jsInteropProvider: provider, platform: 'node' });
	const invalid = run('false', ' uses JavaScript');
	assert.ok(invalid.diagnostics.some(d => d.code === 'L4204' || d.code === 'L4206'));
	assert.equal(invalid.output, undefined);
	const missing = run('"ok"', '');
	assert.deepEqual(missing.diagnostics.map(d => d.code), ['L2076']);
	assert.equal(missing.output, undefined);
	const valid = run('"ok"', ' uses JavaScript');
	assert.deepEqual(valid.diagnostics, []);
	assert.ok(valid.output);
	assert.match(valid.output.code, /checkForeignString\(greet\("ok"\)\)/);
});

test('piped callbacks retain checked projection and argument positions in the emitted call', async () => {
	const root = await fixtureRoot();
	await writeFile(join(root, 'src/library.d.ts'), 'export declare function apply(fn: (text: string) => string, value: string): string;\n');
	const provider = new TypeScriptInteropProvider({ projectRoot: root });
	const result = compileSource({
		id: 1,
		path: join(root, 'src/main.virune'),
		text: 'import js { apply } from "./library.js"\nfn echo(s: String) -> String => s\nfn read() -> String uses JavaScript => echo |> apply("ok")\n',
	}, { jsInteropProvider: provider, platform: 'node' });
	assert.deepEqual(result.diagnostics, []);
	const projection = result.semantic?.interop.callableProjections?.[0];
	assert.ok(projection);
	assert.equal(projection.argumentIndex, 0);
	assert.ok(result.semantic?.interop.usages.some(usage => usage.kind === 'call' && usage.nodeId === projection.callNodeId));
	assert.ok(result.output);
	assert.match(result.output.code, /checkForeignString\(apply\(\$viruneProjectCallable\(echo,/);
});

test('an explicit piped constructor keeps the proven invocation kind and result bridge', async () => {
	const root = await fixtureRoot();
	await writeFile(join(root, 'src/library.d.ts'), 'export declare class Box { constructor(text: string); readonly value: string; }\n');
	const result = compileSource({
		id: 1,
		path: join(root, 'src/main.virune'),
		text: 'import js { Box } from "./library.js"\nfn read() -> String uses JavaScript => ("ok" |> Box()).value\n',
	}, { jsInteropProvider: new TypeScriptInteropProvider({ projectRoot: root }), platform: 'node' });
	assert.deepEqual(result.diagnostics, []);
	assert.ok(result.semantic?.interop.usages.some(usage => usage.kind === 'construct'));
	assert.ok(result.output);
	assert.match(result.output.code, /new \(Box\)\("ok"\)/);
});
