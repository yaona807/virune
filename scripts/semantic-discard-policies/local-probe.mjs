// Only imported on explicit opt-in. No program text, file name, function,
// requirement or external resource can be supplied to this local probe.
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '@virune/compiler';
import { digest, inputs, programs } from './subjects.mjs';

const stub = "let x;\nexport let calls=0;\nexport function reset(value){calls=0;x=value;}\nexport function recordStep(){calls++;if(x===null)throw Error('cannot record');return x;}\n";
export const stubSha256 = digest(stub);

export async function observeTrials(id) {
	const program = programs.find(row => row.id === id);
	assert.ok(program, 'Unknown local fixture');
	const area = fileURLToPath(new URL('../../.test-tmp', import.meta.url));
	mkdirSync(area, { recursive: true });
	assert.ok(lstatSync(area).isDirectory(), 'Use a trusted local scratch directory');
	const directory = mkdtempSync(join(area, 'discard-'));
	try {
		const outputFile = join(directory, 'app.mjs');
		const emitted = compileSource({ id: 1, path: join(directory, 'main.virune'), text: program.text },
			{ platform: 'neutral', outputFile, sourceMap: false, sourcesContent: false });
		const errors = emitted.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
		if (errors.length || !emitted.output) return { unavailable: 'emit', emitErrors: errors };
		const meterPath = join(directory, 'meter.js');
		writeFileSync(meterPath, stub, { flag: 'wx' });
		writeFileSync(outputFile, emitted.output.code, { flag: 'wx' });
		const app = await import(pathToFileURL(outputFile));
		const meter = await import(pathToFileURL(meterPath));
		const trials = inputs.map(input => {
			meter.reset(input);
			let result = null;
			let threw = false;
			try {
				result = app.finish();
			} catch {
				threw = true;
			}
			return { input, result, threw, calls: meter.calls };
		});
		return { trials };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
