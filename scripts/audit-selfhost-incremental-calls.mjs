// Run after building the workspace and selfhost/mvp with the Legacy CLI.
// Diagnostic only. Never use instrumented code for timings or promotion gates.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { benchmarkRevisions, benchmarkWorkloads } from './benchmark-selfhost-incremental.mjs';
import { createFrontendParseSession } from '../packages/compiler/dist/src/selfhost/frontend-parse-session.js';
import { createCheckedProjectSession, projectKernelDiagnostics } from '../packages/compiler/dist/src/selfhost/project-compiler-adapter.js';

const prefix = new URL('../selfhost/mvp/dist/', import.meta.url).href;
const reusable = ['parseFrontendContract', 'parseMvpSourceWithAliasesJson', 'checkMvpEncoded', 'emitMvp'];
const names = [...reusable, 'recordCheckKey', 'projectBodyStatements'];
const tracked = [...names, 'checkDiagnosticsOnly', 'parseMvpSourceForDiagnosticsJson'];
const found = new Set();
const hook = registerHooks({
	load(url, context, next) {
		const result = next(url, context);
		if (!url.startsWith(prefix) || !url.endsWith('.js')) return result;
		const source = result.source.toString().replace(/^(?:export )?function (\w+)\([^\n]*\) \{$/gm, (header, name) => {
			if (!tracked.includes(name)) return header;
			assert(!found.has(name), `Ambiguous generated function ${name}`);
			found.add(name);
			return header + `globalThis.__viruneAudit.${name}++;`;
		});
		return { ...result, source };
	},
});
const compiler = await import(prefix + 'main.js');
hook.deregister();
assert.deepEqual(found, new Set(tracked), 'Generated function layout changed');

function open() {
	return createCheckedProjectSession(
		createFrontendParseSession('audit', compiler.parseFrontendContract, () => {}),
		compiler.compileProjectCheckedV4,
		{ reuseModuleBodies: true, reuseUnchangedResult: false, deltaReply: true },
	);
}

function assertCheckerWork(calls, stats, product) {
	assert.equal(calls.checkMvpEncoded, stats.checkedModules);
	// A broken provider has no signature or valid cache key. Every check
	// in this revision must instead have exactly one diagnostic projection.
	if (calls.checkDiagnosticsOnly !== 0) {
		assert.equal(product.accepted, false);
		assert.deepEqual(product.emittedModules, []);
		assert.equal(calls.checkDiagnosticsOnly, calls.checkMvpEncoded);
		assert.equal(calls.recordCheckKey, 0);
		assert.equal(calls.emitMvp, 0);
		assert.equal(calls.projectBodyStatements, 0);
		assert.equal(stats.reusedCheckedModules, 0);
		assert.equal(stats.reusedEmittedModules, 0);
		return;
	}
	assert.equal(calls.recordCheckKey, calls.checkMvpEncoded + stats.reusedCheckedModules);
}

function measure(session, input) {
	const calls = Object.fromEntries(tracked.map(name => [name, 0]));
	globalThis.__viruneAudit = calls;
	try {
		const { stats, ...product } = session.compile(input);
		assert.equal(calls.parseFrontendContract, stats.parsedModules);
		assertCheckerWork(calls, stats, product);
		return { calls, product, stats };
	} finally {
		delete globalThis.__viruneAudit;
	}
}

function recordRevisions() {
	const base = benchmarkRevisions()[0].input;
	function revision(name, file, type, literal, accepted = true, field = 'value') {
		const sources = [
			{ path: 'src/base.virune', text: 'pub fn base() -> Int => 1\n' },
			{ path: 'src/' + file + '.virune', text: `pub record Box { ${field}: ${type} }\n` },
			{ path: base.entryPath, text: `import { Box } from "./${file}.virune"
import { base } from "./base.virune"
pub fn main() -> Int {
	let box = Box { value: ${literal} }
	return base()
}
` },
		];
		return { name, input: { ...base, sources }, accepted };
	}
	return [
		revision('cold', 'data', 'Int', '42'),
		revision('rename-provider', 'items', 'Int', '42'),
		revision('undo-rename', 'data', 'Int', '42'),
		revision('field-type-break', 'data', 'String', '42', false),
		revision('repair-constructor', 'data', 'String', '"42"'),
		revision('undo-both', 'data', 'Int', '42'),
		revision('unchanged-after-undo', 'data', 'Int', '42'),
		revision('rename-field', 'data', 'Int', '42', false, 'renamed'),
		revision('restore-field', 'data', 'Int', '42'),
	];
}

function assertFieldRename(warm, fresh) {
	// This fixture never reads the missing field. Before recovery only the
	// two providers reach assembly. With recovery the consumer does too.
	// Either way the unrelated base provider is the only reusable check.
	const assembled = fresh.calls.projectBodyStatements;
	assert.ok(assembled === 2 || assembled === 3);
	assert.equal(warm.calls.projectBodyStatements, assembled);
	assert.equal(fresh.calls.checkMvpEncoded, assembled);
	assert.equal(warm.calls.checkMvpEncoded, assembled - 1);
	assert.equal(fresh.stats.reusedCheckedModules, 0);
	assert.equal(warm.stats.reusedCheckedModules, 1);
	assert.deepEqual(warm.product.diagnostics.map(item => item.code), ['L2027', 'L2026']);
	assert.deepEqual(warm.product.emittedModules, []);
}

function audit(workload, revisions) {
	let session;
	let entry;
	for (const { name, input, accepted } of revisions) {
		if (!session || entry !== input.entryPath) session = open();
		entry = input.entryPath;
		const warm = measure(session, input);
		const fresh = measure(open(), input);
		assert.equal(warm.product.accepted, accepted);
		assert.deepEqual(warm.product, fresh.product);
		const recoveryChecks = workload === 'recovery' && name === 'malformed-leaf' ? 1 : 0;
		for (const result of [warm, fresh]) assert.equal(result.calls.checkDiagnosticsOnly, recoveryChecks);
		if (recoveryChecks > 0) {
			assert.deepEqual(projectKernelDiagnostics(warm.product.diagnostics, { includeNotes: false }).map(item => item.code), ['L0002', 'L0002', 'L1010', 'L2012']);
			assert.equal(warm.product.dependencies.length, 1);
			assert.equal(warm.product.exportedSymbols.length, 1);
		}
		if (name === 'rename-field') assertFieldRename(warm, fresh);
		if (name === 'field-type-break') {
			assert.equal(warm.product.diagnostics[0].code, 'L2043');
			assert.deepEqual(warm.product.emittedModules, []);
			assert.equal(warm.stats.reusedCheckedModules, 1);
			assert.equal(fresh.stats.reusedCheckedModules, 0);
			assert.ok(warm.calls.checkMvpEncoded > 0);
			assert.equal(fresh.calls.checkMvpEncoded, warm.calls.checkMvpEncoded + warm.stats.reusedCheckedModules);
		}
		if (name === 'repair-constructor') assert.equal(warm.stats.reusedCheckedModules, 2);
		if (accepted) {
			const size = input.sources.length;
			for (const key of names) assert.equal(fresh.calls[key], size, key);
			// Assembly is still per module, even when every body was reused.
			assert.equal(warm.calls.projectBodyStatements, size);
			if (name.startsWith('unchanged') || name === 'implementation-edit') {
				const changed = name === 'implementation-edit' ? 1 : 0;
				for (const key of reusable) {
					// Declaration-only modules intentionally retain no empty body receipt.
					const emptyBody = workload === 'record' && key === 'emitMvp';
					assert.equal(warm.calls[key], emptyBody ? 1 : changed, key);
				}
			}
		}
		console.log(JSON.stringify({ workload, name, accepted, incremental: warm.calls, fresh: fresh.calls }));
	}
}

audit('record', recordRevisions());
for (const workload of benchmarkWorkloads) audit(workload, benchmarkRevisions(workload));
