// Opt in only on a trusted checkout and build. No input paths, programs,
// imports or stub implementations are accepted from the command line.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '@virune/compiler/experimental';
import { replacements, sourceFor } from './cases.mjs';

const fixtureDigest = '8ae919876e96ed7641a59dc81686af9f4d281c167948a7a1722eb0283e9fda42';
const stub = "let value;\nexport let quotes = 0;\nexport let sends = 0;\nexport function reset(n){value=n;quotes=0;sends=0;}\nexport function quote(){quotes++;if(value===null)throw Error(\"quote unavailable\");return value;}\nexport function send(){sends++;return 1;}\nexport function backup(){sends++;return 2;}\n";
const probes = [[99, 10], [100, 0], [101, 0], [null, -1]];

export async function probe(id, binary) {
	if (typeof id !== 'string' || typeof binary !== 'boolean' || !Object.hasOwn(replacements, id)
		|| id === 'extra-root' || id === 'rejected') throw new Error('Outside the fixed local probe');
	if (createHash('sha256').update(JSON.stringify(replacements)).digest('hex') !== fixtureDigest) {
		throw new Error('Review fixture changes before local execution');
	}
	const temp = fileURLToPath(new URL('../../.test-tmp', import.meta.url));
	mkdirSync(temp, { recursive: true });
	if (!lstatSync(temp).isDirectory()) throw new Error('Expected a local scratch directory');
	const folder = mkdtempSync(join(temp, 'repair-'));
	try {
		const outputFile = join(folder, 'program.mjs');
		const compiled = compileSource({ id: 1, path: join(folder, 'main.virune'), text: sourceFor(id, binary) },
			{ outputFile, platform: 'neutral', sourceMap: false, sourcesContent: false });
		if (!compiled.output || compiled.diagnostics.some(d => d.severity === 'error')) {
			throw new Error('Cannot emit the selected fixture');
		}
		const stubPath = join(folder, 'meter.js');
		writeFileSync(stubPath, stub, { flag: 'wx' });
		writeFileSync(outputFile, compiled.output.code, { flag: 'wx' });
		const app = await import(pathToFileURL(outputFile));
		const meter = await import(pathToFileURL(stubPath));
		return probes.map(([input, expected]) => {
			meter.reset(input);
			let value = null;
			let threw = false;
			try {
				value = app.read();
			} catch {
				threw = true;
			}
			return { input, value, threw, quotes: meter.quotes, sends: meter.sends, correct: !threw && value === expected };
		});
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}
