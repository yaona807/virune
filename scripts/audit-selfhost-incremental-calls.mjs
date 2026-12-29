// Run after building the workspace and selfhost/mvp with the Legacy CLI.
// Diagnostic only. Never use instrumented code for timings or promotion gates.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { benchmarkRevisions, benchmarkWorkloads } from './benchmark-selfhost-incremental.mjs';
import { createFrontendParseSession } from '../packages/compiler/dist/src/selfhost/frontend-parse-session.js';
import { createCheckedProjectSession } from '../packages/compiler/dist/src/selfhost/project-compiler-adapter.js';

const prefix = new URL('../selfhost/mvp/dist/', import.meta.url).href;
const reusable = ['parseFrontendContract', 'parseMvpSourceWithAliasesJson', 'checkMvpEncoded', 'emitMvp'];
const names = [...reusable, 'recordCheckKey', 'projectBodyStatements'];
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
const { compileProjectCheckedSyntaxV6 } = await import(prefix + 'project-compiler-contract.js');
assert.equal(typeof compileProjectCheckedSyntaxV6, 'function');
hook.deregister();
assert.deepEqual(found, new Set(names), 'Generated function layout changed');

function open(loweringHeaders = false, compileSyntax) {
	return createCheckedProjectSession(
		createFrontendParseSession('audit', compiler.parseFrontendContract, () => {}),
		loweringHeaders ? compiler.compileProjectCheckedV5 : compiler.compileProjectCheckedV4,
		{ reuseModuleBodies: true, reuseUnchangedResult: false, deltaReply: true, loweringHeaders, compileSyntax },
	);
}

function assertCheckerWork(calls, stats) {
	assert.equal(calls.checkMvpEncoded, stats.checkedModules);
	assert.equal(calls.recordCheckKey, calls.checkMvpEncoded + stats.reusedCheckedModules);
}

function measure(session, input) {
	const calls = Object.fromEntries(names.map(name => [name, 0]));
	globalThis.__viruneAudit = calls;
	try {
		const { stats, ...product } = session.compile(input);
		assert.equal(calls.parseFrontendContract, stats.parsedModules);
		assertCheckerWork(calls, stats);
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
	let compact;
	let syntax;
	let entry;
	for (const { name, input, accepted } of revisions) {
		if (!session || entry !== input.entryPath) {
			session = open();
			compact = open(true);
			syntax = open(true, compileProjectCheckedSyntaxV6);
		}
		entry = input.entryPath;
		const warm = measure(session, input);
		const fresh = measure(open(), input);
		const projected = measure(compact, input);
		const typed = measure(syntax, input);
		// V6 must perform the very same calls as V5 and preserve the result
		// including rejected revisions, reuse counts and invalidations.
		assert.deepEqual(typed, projected);
		// A compact header can miss after a dependency edit. Reconstruct
		// that module's syntax, but never claim more reuse or return a
		// different product than the full V4 transport.
		assert.deepEqual(projected.product, fresh.product);
		assert.deepEqual(projected.stats, warm.stats);
		for (const key of names) {
			if (key !== 'parseMvpSourceWithAliasesJson') assert.equal(projected.calls[key], warm.calls[key], key);
		}
		const parses = projected.calls.parseMvpSourceWithAliasesJson;
		assert.ok(parses >= warm.calls.parseMvpSourceWithAliasesJson && parses <= fresh.calls.parseMvpSourceWithAliasesJson);
		if (name === 'field-type-break' || name === 'signature-break') {
			assert.equal(parses, warm.calls.parseMvpSourceWithAliasesJson + 1);
		}
		if (name.startsWith('unchanged') || name === 'implementation-edit' || name === 'repair-constructor') {
			assert.equal(parses, warm.calls.parseMvpSourceWithAliasesJson);
		}
		assert.equal(warm.product.accepted, accepted);
		assert.deepEqual(warm.product, fresh.product);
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
		// A rejected edit reuses a single unaffected sibling in each of
		// these three-module projects. Its prior validated parse and body
		// must actually avoid work during repair, with assembly still fresh.
		if (name === 'repair-constructor' || name === 'middle-repairs-leaf' || name === 'entry-repairs-middle') {
			assert.equal(warm.calls.parseMvpSourceWithAliasesJson, fresh.calls.parseMvpSourceWithAliasesJson - 1);
			assert.equal(warm.calls.emitMvp, fresh.calls.emitMvp - 1);
			assert.equal(warm.stats.reusedEmittedModules, 0);
		}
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
		console.log(JSON.stringify({ workload, name, accepted, incremental: warm.calls, projected: projected.calls, syntax: typed.calls, fresh: fresh.calls }));
	}
}

audit('record', recordRevisions());
for (const workload of benchmarkWorkloads) audit(workload, benchmarkRevisions(workload));
