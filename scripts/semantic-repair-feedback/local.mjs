// Only the opt-in controller may execute the closed set of local tests.
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '@virune/compiler/experimental';
import { sha } from './programs.mjs';
import { domain, smoke } from './trials.mjs';
import { subjects } from './subjects.mjs';

const stub = [
	'let input;',
	'export let calls;',
	'export function reset(values) { input = values; calls = []; }',
	'function get(i) { if (input[i] === null) throw Error("test failure"); return input[i]; }',
	'export function request() { calls.push(["request"]); return get(0); }',
	'export function stock() { calls.push(["stock"]); return get(1); }',
	'export function book(n) { calls.push(["book", n]); return get(2); }',
	'export function preview(n) { calls.push(["preview", n]); return get(2); }',
	'export function notify(n) { calls.push(["notify", n]); return 1; }',
	'',
].join('\n');
export const stubSha256 = sha(stub);

function trace(app, adapter, inputs) {
	// Dictionary encoding keeps every event, argument, returned value and throw.
	const outcomes = [];
	const seen = new Map();
	const index = inputs.map(values => {
		adapter.reset(values);
		let value = null, threw = false;
		try { value = app.read(); } catch { threw = true; }
		assert(threw || Number.isSafeInteger(value));
		const result = { value, calls: adapter.calls, threw };
		const key = JSON.stringify(result);
		if (!seen.has(key)) {
			seen.set(key, outcomes.length);
			outcomes.push(result);
		}
		return seen.get(key);
	});
	return { outcomes, index };
}

export async function exercise(group, id, side, mode) {
	assert(process.argv[2] === '--probe-local' && ['smoke', 'full'].includes(mode));
	assert(side === 'base' || side === 'head');
	const text = subjects(group).rows.find(item => item.id === id)?.[side];
	assert(typeof text === 'string');
	const temp = fileURLToPath(new URL('../../.test-tmp', import.meta.url));
	mkdirSync(temp, { recursive: true, mode: 0o700 });
	assert(lstatSync(temp).isDirectory());
	const folder = mkdtempSync(join(temp, 'feedback-'));
	try {
		const file = join(folder, 'program.mjs');
		const result = compileSource({ id: 1, path: join(folder, 'example.virune'), text },
			{ outputFile: file, platform: 'neutral', sourceMap: false, sourcesContent: false });
		const errors = result.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
		if (errors.length || !result.output) return { errors, emittedSha256: null };
		const adapter = join(folder, 'adapter.js');
		writeFileSync(adapter, stub, { flag: 'wx', mode: 0o600 });
		writeFileSync(file, result.output.code, { flag: 'wx', mode: 0o600 });
		const app = await import(pathToFileURL(file));
		const meter = await import(pathToFileURL(adapter));
		return {
			errors, emittedSha256: sha(result.output.code),
			...trace(app, meter, mode === 'full' ? domain : smoke),
		};
	} finally {
		rmSync(folder, { recursive: true });
	}
}
