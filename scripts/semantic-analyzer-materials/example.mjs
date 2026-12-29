// Offline provisioning illustration only. Start from a separately trusted
// clean build. No execution or implicit installation of any selected input.
import { cpSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inventoryExperimentalAnalyzer } from './inventory.mjs';

// Explicit sample for the current single-file review experiment. Keep the
// full contents of each selected package, including documentation and maps.
// A different build or reporter may need a different set of materials.
export const examplePaths = Object.freeze([
	'package.json', 'package-lock.json',
	'scripts/bind-semantic-evidence.mjs', 'scripts/compare-semantic-evidence.mjs',
	'scripts/demo-semantic-evidence.mjs', 'scripts/semantic-compiled-identity.mjs',
	'packages/compiler/package.json', 'packages/compiler/dist/src',
	'packages/runtime/package.json', 'packages/runtime/dist/src',
	'packages/stdlib/package.json', 'packages/stdlib/dist',
	'node_modules/chevrotain', 'node_modules/@chevrotain/cst-dts-gen',
	'node_modules/@chevrotain/gast', 'node_modules/@chevrotain/regexp-to-ast',
	'node_modules/@chevrotain/types', 'node_modules/@chevrotain/utils',
	'node_modules/@jridgewell/gen-mapping', 'node_modules/@jridgewell/resolve-uri',
	'node_modules/@jridgewell/sourcemap-codec', 'node_modules/@jridgewell/trace-mapping',
]);

export function withTemporaryExample(observe) {
	const base = fileURLToPath(new URL('../../', import.meta.url));
	const temp = join(base, '.test-tmp');
	mkdirSync(temp, { recursive: true });
	if (!lstatSync(temp).isDirectory()) throw new Error('Expected a local scratch directory.');
	const root = mkdtempSync(join(realpathSync.native(temp), 'analyzer-'));
	try {
		for (const path of examplePaths) {
			cpSync(join(base, path), join(root, path), { recursive: true, errorOnExist: true, force: false });
		}
		return observe(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	if (process.argv.length !== 2) throw new Error('This example takes no arguments.');
	process.stdout.write(JSON.stringify(withTemporaryExample(inventoryExperimentalAnalyzer)) + '\n');
}
