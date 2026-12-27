// Run after building the workspace and selfhost/mvp with the Legacy CLI.
// Diagnostic only. Never use instrumented code for timings or promotion gates.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { benchmarkRevisions, benchmarkWorkloads } from './benchmark-selfhost-incremental.mjs';
import { createFrontendParseSession } from '../packages/compiler/dist/src/selfhost/frontend-parse-session.js';
import { createCheckedProjectSession } from '../packages/compiler/dist/src/selfhost/project-compiler-adapter.js';

const prefix = new URL('../selfhost/mvp/dist/', import.meta.url).href;
const reusable = ['parseFrontendContract', 'parseMvpSourceWithAliasesJson', 'checkProjectRecords', 'emitMvp'];
const names = [...reusable, 'projectBodyStatements'];
const found = new Set();
const hook = registerHooks({
	load(url, context, next) {
		const result = next(url, context);
		if (!url.startsWith(prefix) || !url.endsWith('.js')) return result;
		const source = result.source.toString().replace(/^(?:export )?function (\w+)\([^\n]*\) \{$/gm, (header, name) => {
			if (!names.includes(name)) return header;
			assert(!found.has(name), `Ambiguous generated function ${name}`);
			found.add(name);
			return header + `globalThis.__viruneAudit.${name}++;`;
		});
		return { ...result, source };
	},
});
const compiler = await import(prefix + 'main.js');
hook.deregister();
assert.deepEqual(found, new Set(names), 'Generated function layout changed');

function open() {
	return createCheckedProjectSession(
		createFrontendParseSession('audit', compiler.parseFrontendContract, () => {}),
		compiler.compileProjectCheckedV4,
		{ reuseModuleBodies: true, reuseUnchangedResult: false, deltaReply: true },
	);
}

function measure(session, input) {
	const calls = Object.fromEntries(names.map(name => [name, 0]));
	globalThis.__viruneAudit = calls;
	try {
		const { stats, ...product } = session.compile(input);
		assert.equal(calls.parseFrontendContract, stats.parsedModules);
		assert.equal(calls.checkProjectRecords, stats.checkedModules);
		return { calls, product };
	} finally {
		delete globalThis.__viruneAudit;
	}
}

for (const workload of benchmarkWorkloads) {
	let session;
	let entry;
	for (const { name, input, accepted } of benchmarkRevisions(workload)) {
		if (!session || entry !== input.entryPath) session = open();
		entry = input.entryPath;
		const warm = measure(session, input);
		const fresh = measure(open(), input);
		assert.equal(warm.product.accepted, accepted);
		assert.deepEqual(warm.product, fresh.product);
		if (accepted) {
			const size = input.sources.length;
			for (const key of names) assert.equal(fresh.calls[key], size, key);
			// Assembly is still per module, even when every body was reused.
			assert.equal(warm.calls.projectBodyStatements, size);
			if (name.startsWith('unchanged') || name === 'implementation-edit') {
				const changed = name === 'implementation-edit' ? 1 : 0;
				for (const key of reusable) assert.equal(warm.calls[key], changed, key);
			}
		}
		console.log(JSON.stringify({ workload, name, accepted, incremental: warm.calls, fresh: fresh.calls }));
	}
}
