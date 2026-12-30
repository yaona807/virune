import assert from 'node:assert/strict';
import { join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { buildProject, IncrementalProjectBuilder } from '@virune/compiler/experimental';
import { observeExperimentalEntryExports as observe } from './semantic-entry-exports.mjs';

const entry = 'src/public.virune';
const token = 'pub enum Token { Ready }\n';
const reexport = 'pub import { Token as Level } from "./model.virune"\n';

function prepare(files, selected = entry, root = resolve('entry-exports')) {
	const config = { languageVersion: '1.0', platform: 'node', sourceDir: 'src', outDir: 'dist',
		entry: selected, target: 'es2022', sourceMap: false, sourcesContent: false };
	const inputs = new Map([[join(root, 'virune.json'), JSON.stringify(config)]]);
	for (const [name, source] of Object.entries(files)) inputs.set(join(root, 'src', name + '.virune'), source);
	return [root, { write: false, host: { async readFile(path) {
		if (!inputs.has(path)) throw new Error('Unlisted input');
		return inputs.get(path);
	} } }];
}

const check = (...args) => buildProject(...prepare(...args));
function rows(project) {
	const result = observe(project, entry);
	assert.equal(result.scope, 'partial');
	assert.equal(result.status, 'observed', JSON.stringify(result));
	return result.bindings;
}

test('follow checked origins through aliases while preserving the public item', async () => {
	const files = {
		model: token + 'pub fn get() -> Int => 4\n',
		bridge: 'pub import type { Token as Status } from "./model.virune"\n'
			+ 'pub import { get as class } from "./model.virune"\n',
		public: '// 🌐\r\npub import { class as read, Status as Level } from "./bridge.virune"\r\n'
			+ 'internal fn helper() -> Int => read()\npub const amount: Int = 3\n',
	};
	const first = await check(files);
	const bindings = rows(first);
	assert.deepEqual(bindings.map(b => b.name), ['Level', 'amount', 'read']);
	assert.ok(bindings.every(b => b.status === 'known'));
	const [level, amount, read] = bindings;
	assert.deepEqual(level.via, { imported: 'Status', declaredTypeOnly: false });
	assert.equal(files.public.slice(...level.site), 'Status');
	assert.equal(level.typeOnly, true);
	assert.equal(level.origin.path, 'src/model.virune');
	assert.equal(level.origin.kind, 'EnumDeclaration');
	assert.equal(level.origin.name, 'Token');
	assert.equal(amount.via, null);
	assert.equal(amount.origin.kind, 'TopLevelLetDeclaration');
	assert.equal(read.origin.name, 'get');
	assert.equal(read.typeOnly, false);
	const prior = JSON.stringify(observe(first, entry));
	const second = await check(files, entry, resolve('elsewhere'));
	assert.equal(JSON.stringify(observe({ ...second, modules: [...second.modules].reverse() }, entry)), prior);
	assert.ok(!prior.includes(first.root));
});

test('maintain distinct paths even when the supplier text and positions coincide', async () => {
	const before = await check({ model: token, public: reexport });
	const after = await check({ other: token, public: reexport.replace('./model', './other') });
	assert.deepEqual(rows(before)[0].origin.anchor, rows(after)[0].origin.anchor);
	assert.equal(rows(after)[0].origin.path, 'src/other.virune');
	const hidden = await check({ model: token, public: reexport.slice(4) });
	assert.deepEqual(rows(hidden), []);
	assert.equal(observe(hidden, entry).checkedSources.length, 2);
});

test('local declarations, public bindings and repeats have independent coverage', async () => {
	const project = await check({
		model: token,
		public: 'import { Token } from "./model.virune"\npub import type { Token } from "./model.virune"\n'
			+ 'pub type Price = Int\npub newtype Invoice = Int\npub record Line { amount: Int }\n'
			+ 'pub fn total() -> Int => 1\n',
	});
	const bindings = rows(project);
	assert.deepEqual(bindings.map(b => [b.name, b.status]), [
		['Invoice', 'known'], ['Line', 'known'], ['Price', 'known'], ['Token', 'unknown'], ['total', 'known'],
	]);
	assert.equal(bindings[3].via.declaredTypeOnly, true);
	assert.equal(bindings[3].reason, 'repeated-local-import');
	assert.ok(!Object.hasOwn(bindings[3], 'typeOnly'));
});

test('do not join a detached declaration on matching coordinates or a local symbol number', async () => {
	const project = await check({ model: token, public: reexport });
	const m = project.modules.find(m => m.source.path.endsWith('public.virune'));
	const ref = m.semantic.globalScope.lookupCurrent('Level');
	ref.span = structuredClone(ref.span);
	assert.equal(rows(project)[0].reason, 'no-unique-origin');
	m.semantic.symbols.delete(ref.id);
	assert.equal(rows(project)[0].reason, 'missing-symbol');
});

test('reject failed projects, absent entries, nonlocal material and incrementally reused modules', async () => {
	const failed = await check({ model: token.replace('pub ', 'internal '), public: reexport });
	const result = observe(failed, entry);
	assert.equal(result.status, 'incomplete');
	assert.ok(result.codes.includes('L4018'));
	assert.ok(!Object.hasOwn(result, 'bindings'));
	const files = { public: reexport, model: token };
	const p = await check(files);
	assert.equal(observe(p, 'src/absent.virune').reason, 'entry-not-checked');
	assert.equal(observe(p, '../outside.virune').reason, 'unsupported-entry-path');
	const outside = { ...p.modules[0], source: { ...p.modules[0].source, path: resolve(p.root, '../outside.virune') } };
	assert.equal(observe({ ...p, modules: [...p.modules, outside] }, entry).reason, 'unsupported-source-path');
	const alias = { ...outside, source: { ...outside.source, path: resolve(p.root, 'src/Public.virune') } };
	assert.equal(observe({ ...p, modules: [...p.modules, alias] }, entry).reason, 'ambiguous-source-path');
	const builder = new IncrementalProjectBuilder();
	await builder.build(...prepare(files));
	const warm = await builder.build(...prepare(files));
	assert.equal(observe(warm, entry).reason, 'fresh-build-required');
});

test('do not project local type-only flags across repeated imports, including earlier type-only hops', async t => {
	const bits = [false, true];
	let cases = 0;
	let localMismatch = 0;
	for (const hop of ['direct', 'forward', 'restricted']) {
		for (const alias of bits) for (const privateFirst of bits) {
			for (const privateType of bits) for (const publicType of bits) {
				const from = hop === 'direct' ? 'model' : 'bridge';
				const name = alias ? 'Chosen' : 'Token';
				const item = alias ? 'Token as Chosen' : 'Token';
				const edge = (typed, source) => 'import ' + (typed ? 'type ' : '')
					+ '{ ' + item + ' } from "./' + source + '.virune"\n';
				const local = edge(privateType, 'model');
				const exposed = 'pub ' + edge(publicType, from);
				const files = {
					model: token,
					bridge: 'pub import ' + (hop === 'restricted' ? 'type ' : '') + '{ Token } from "./model.virune"\n',
					public: privateFirst ? local + exposed : exposed + local,
				};
				const original = await check(files);
				const [binding] = rows(original);
				assert.equal(binding.status, 'unknown');
				assert.equal(binding.reason, 'repeated-local-import');
				assert.ok(!Object.hasOwn(binding, 'typeOnly'));

				// Independent fixture consumer. Its module is not in the original result.
				const expected = publicType || hop === 'restricted';
				const customer = 'import { ' + name + ' } from "./public.virune"\n';
				const probe = await check({ ...files, customer }, 'src/customer.virune');
				assert.deepEqual(probe.diagnostics.filter(d => d.severity === 'error'), []);
				const module = (p, suffix) => p.modules.find(m => m.source.path.endsWith(suffix));
				assert.equal(module(probe, 'customer.virune').semantic.globalScope.lookupCurrent(name).typeOnly, expected);
				const use = customer + 'pub fn run() -> ' + name + ' => ' + name + '.Ready\n';
				const client = await check({ ...files, customer: use }, 'src/customer.virune');
				const errors = client.diagnostics.filter(d => d.severity === 'error');
				assert.deepEqual(errors.map(d => d.code), expected ? ['L1012'] : []);
				if (module(original, 'public.virune').semantic.globalScope.lookupCurrent(name).typeOnly !== expected)
					localMismatch++;
				cases++;
			}
		}
	}
	assert.equal(cases, 48);
	// The incidental behavior of the local symbol can change with the checker.
	// Keep the count diagnostic and do not require the mismatch to persist.
	t.diagnostic('Local flags disagree with the exported path in ' + localMismatch + ' of ' + cases + ' cases');
});

function forwardingFiles(place, edit) {
	const provider = edit === 'supplier' ? 'south' : 'north';
	const alias = edit === 'rename-bridge' ? 'Point' : 'Step';
	const name = edit === 'rename-entry' ? 'Current' : 'Level';
	const signal = 'pub enum Signal { High, Low }\n';
	const edge = (source, imported, local, typed = false) =>
		'import ' + (typed ? 'type ' : '') + '{ ' + imported + ' as ' + local + ' } from "./' + source + '.virune"\n';
	const files = {
		north: edit === 'variant' ? signal.replace('High', 'Raised') : signal,
		south: signal,
		bridge: 'pub ' + edge(provider, 'Signal', alias, edit === 'early-type'),
		gateway: 'pub ' + edge('bridge', alias, name, edit === 'late-type'),
	};
	if (place === 'bridge-before') files.bridge = edge(provider, 'Signal', alias, true) + files.bridge;
	if (edit === 'extra-hop') {
		files.hop = 'pub ' + edge('bridge', alias, 'Relay');
		files.gateway = 'pub ' + edge('hop', 'Relay', name);
	}
	if (place === 'entry-before') files.gateway = edge(provider, 'Signal', name) + files.gateway;
	if (place === 'entry-after') files.gateway += edge(provider, 'Signal', name, true);
	if (edit === 'extra-name') files.gateway += 'pub const tag: Int = 7\n';
	return files;
}

const request = 'import { Level } from "./gateway.virune"\n';

// This extra program is a test witness only. Its observation must remain
// distinct from the original entry evidence.
async function selected(files) {
	const path = 'src/gateway.virune';
	const [root, options] = prepare(files, path);
	const additionalEntries = Object.keys(files).map(key => join(root, 'src', key + '.virune'));
	const result = observe(await buildProject(root, { ...options, additionalEntries }), path);
	assert.equal(result.status, 'observed');
	const row = result.bindings.find(item => item.name === 'Level');
	if (!row) return { fact: null, probed: false };
	if (row.status === 'known') {
		assert.equal(row.origin.kind, 'EnumDeclaration');
		return { fact: [row.origin.path, row.origin.name, row.typeOnly], probed: false };
	}
	assert.equal(row.reason, 'repeated-local-import');
	const probe = await check({ ...files, probe: request }, 'src/probe.virune');
	assert.deepEqual(probe.diagnostics.filter(d => d.severity === 'error'), []);
	const seen = probe.modules.find(m => m.source.path.endsWith('probe.virune')).semantic.globalScope.lookupCurrent('Level');
	const origins = probe.modules.flatMap(m => m.ast.declarations
		.filter(d => d.kind === 'EnumDeclaration' && d.span === seen.span)
		.map(d => [m.source.path, d.name]));
	assert.equal(origins.length, 1);
	const [file, name] = origins[0];
	return { fact: [relative(probe.root, file).split(sep).join('/'), name, seen.typeOnly], probed: true };
}

test('a change to the selected origin and loss of client acceptance are different observations', async () => {
	const normal = ['src/north.virune', 'Signal', false];
	const restricted = ['src/north.virune', 'Signal', true];
	// Independently fixed origin, value-client error and type-client error.
	const cases = [
		['early-type', restricted, true, false],
		['supplier', ['src/south.virune', 'Signal', false], false, false],
		['variant', normal, true, false],
		['extra-hop', normal, false, false],
		['extra-name', normal, false, false],
		['rename-bridge', normal, false, false],
		['late-type', restricted, true, false],
		['rename-entry', null, true, true],
	];
	const customers = [request + 'pub fn read() -> Level => Level.High\n',
		'import type { Level } from "./gateway.virune"\npub fn keep(x: Level) -> Level => x\n'];
	let probes = 0;
	for (const place of ['none', 'entry-before', 'entry-after', 'bridge-before']) {
		for (const [edit, expected, valueError, typeError] of cases) {
			for (const [i, customer] of customers.entries()) {
				for (const side of ['initial', edit]) {
					const files = forwardingFiles(place, side);
					const { fact, probed } = await selected(files);
					probes += Number(probed);
					assert.deepEqual(fact, side === 'initial' ? normal : expected);
					const actual = await check({ ...files, customer }, 'src/customer.virune');
					assert.equal(actual.diagnostics.some(d => d.severity === 'error'),
						side !== 'initial' && (i === 0 ? valueError : typeError));
				}
			}
		}
	}
	assert.equal(probes, 60);
});
