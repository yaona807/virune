// Run from the repository root after npm run build. Only checked-in inputs.
// Counts are by (function, operation, nominal record), with multiplicity.
// Two calls of the same kind in one body need separate site-level labels.
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject } from '@virune/compiler/experimental';
import { TypeOperations } from '../../packages/compiler/dist/src/checker/type-operations.js';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';
import { createProjectSemanticIndex } from '../../packages/language-server/dist/src/analysis/semantic-index.js';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { checkFixture } from './measure-calls.mjs';
import { example, mvp } from './json-record-cases.mjs';
import { jsonRecords } from './json-records.mjs';
import { emittedConversions } from './json-emission.mjs';

export async function sample(group, omit = false) {
	if (group === 'example') return checkFixture(example);
	assert.ok(group === 'kernel' || group === 'mvp');
	const root = resolve('selfhost', group);
	const read = await createLocalProjectReader(root);
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const additionalEntries = (await readdir(resolve(root, 'src')))
		.filter(n => n.endsWith('.virune')).sort().map(n => resolve(root, 'src', n));
	const build = replacements => buildProject(root, {
		write: false, additionalEntries,
		host: { readFile: async path => replacements.get(path) ?? decoder.decode(await read(path)) },
	});
	const original = await build(new Map());
	if (!omit) return original;

	// A separate intervention on the fixed sources. Remove only explicit
	// encode targets and keep all offsets. Check emitted JS byte for byte.
	const changed = new Map();
	for (const { ast, source } of original.modules) {
		let text = source.text;
		walkAst(ast, n => {
			if (n.kind !== 'CallExpression' || !n.typeArguments.length || n.callee.kind !== 'FieldExpression'
				|| n.callee.field !== 'encode' || n.callee.target.kind !== 'IdentifierExpression'
				|| n.callee.target.name !== 'Json') return;
			const start = n.callee.span.end.offset + 1;
			const args = /^<[^()\n]+?>(?=\()/.exec(text.slice(start));
			assert.ok(args, source.path);
			text = text.slice(0, start) + ' '.repeat(args[0].length) + text.slice(start + args[0].length);
		});
		if (text !== source.text) changed.set(source.path, text);
	}
	assert.ok(changed.size);
	const inferred = await build(changed);
	assert.deepEqual(inferred.diagnostics, original.diagnostics);
	assert.equal(inferred.modules.length, original.modules.length);
	for (const [i, m] of inferred.modules.entries()) {
		const before = original.modules[i];
		assert.equal(m.source.path, before.source.path);
		assert.ok(m.output && m.output.code === before.output.code, m.source.path);
	}
	return inferred;
}

// Give both controls the exact enclosing declarations. Transitive
// variants also follow references in each mentioned type declaration.
async function controls({ root, modules }) {
	const editor = await createProjectSemanticIndex({
		root, modulesByPath: new Map(modules.map(m => [m.source.path, m])),
		sourcesById: new Map(modules.map(m => [m.source.id, m.source])),
	});
	const functions = new Map(), owners = new Map(), types = [];
	for (const { source, ast, semantic } of modules) {
		const path = relative(root, source.path).split(sep).join('/');
		const lines = source.text.split('\n');
		// The fixed samples start all declarations at column one.
		const starts = lines.flatMap((s, line) =>
			/^(?:pub |internal )?(?:fn|record|enum|type|newtype|test) /.test(s) ? [line] : []);
		assert.equal(starts.length, ast.declarations.length, path);
		const rows = [];
		for (const [i, d] of ast.declarations.entries()) {
			const first = starts[i], limit = starts[i + 1] ?? lines.length;
			const text = lines.slice(first, limit).join('\n');
			const row = { name: d.name, words: new Set(text.match(/\w+/g)), refs: new Set(),
				syntax: new Set(), argumentsAt: new Map(), inferredAt: new Map(), semantic };
			walkAst({ ...ast, imports: [], declarations: [d] }, n => {
				if (n.kind === 'TypeReference') row.syntax.add(n.name);
				if (n.kind !== 'CallExpression' || n.callee.kind !== 'FieldExpression') return;
				if (!n.typeArguments.length) {
					row.inferredAt.set(n.callee.span.start.offset, n.arguments[0]?.inferredTypeId);
					return;
				}
				const pending = new Set(n.typeArguments);
				for (const t of pending) for (const arg of t.arguments) pending.add(arg);
				row.argumentsAt.set(n.callee.span.start.offset, new Set([...pending].map(t => t.name)));
			});
			for (let n = first; n < limit; n++) rows[n] = row;
			assert.equal(rows[d.span.start.line - 1], row);
			if (d.kind === 'FunctionDeclaration') functions.set(path + '#' + d.name, row);
			else if (d.kind !== 'TestDeclaration') {
				const type = semantic.arena.get(semantic.symbols.get(d.symbolId).typeId);
				assert.equal(type.kind, 'named');
				row.identity = type.definitionId;
				row.symbol = editor.symbolForDefinitionId(type.definitionId)?.key;
				if (d.kind === 'RecordDeclaration') row.record = type.definitionId;
				types.push(row);
			}
		}
		owners.set(source.path, rows);
	}
	for (const occurrence of editor.occurrences) {
		if (['definition', 'declaration'].includes(occurrence.role)) continue;
		const module = editor.moduleForUri(occurrence.uri);
		const row = owners.get(module?.source.path)?.[occurrence.range.start.line];
		if (!row) continue;
		row.refs.add(occurrence.symbolKey);
		const type = editor.symbols.get(occurrence.symbolKey)?.typeDefinitionKey;
		if (type) row.refs.add(type);
	}
	function find(start, mention, transitive) {
		const result = new Set(), work = new Set([start]);
		for (const current of work) {
			for (const other of types) {
				if (!mention(current, other)) continue;
				if (other.record) result.add(other.record);
				if (transitive) work.add(other);
			}
		}
		return [...result];
	}
	return site => {
		const decl = functions.get(site.path + '#' + site.fn);
		const word = (row, other) => row.words.has(other.name);
		const ref = (row, other) => row.refs.has(other.symbol);
		// Post hoc: all MVP sites supply explicit type arguments. Match only
		// their spellings, then type syntax, without resolving imports.
		const syntax = decl.argumentsAt.get(site.start);
		// Also disambiguate spellings using the compiler's own namespace.
		const bound = (row, other) => {
			const { namedTypes, arena } = row.semantic;
			for (const name of row.syntax) {
				const id = namedTypes.get(name);
				if (id === undefined) continue;
				const type = arena.get(id);
				if (type.kind === 'named' && type.definitionId === other.identity) return true;
			}
			return false;
		};
		const textClosure = find(decl, word, true);
		const explicit = syntax && find({ syntax, semantic: decl.semantic }, bound, true);
		// Two further controls for omitted encode targets. Start from the
		// immediate input or make one compiler check to open containers.
		// In both cases continue through declaration syntax alone.
		const id = site.operation === 'encode' ? decl.inferredAt.get(site.start) : undefined;
		const from = ids => {
			const roots = new Set();
			for (const value of ids) {
				const type = decl.semantic.arena.get(value);
				if (type.kind === 'named') roots.add(type.definitionId);
			}
			return find({ roots }, (row, other) => row.roots ? roots.has(other.identity) : bound(row, other), true);
		};
		let alsoInferred = explicit ?? textClosure;
		let firstCheck = alsoInferred;
		if (id !== undefined) {
			if (decl.semantic.arena.get(id).kind === 'named') alsoInferred = from([id]);
			const seen = new Set();
			if (new TypeOperations(decl.semantic).supportsJson(id, seen)) firstCheck = from(seen);
		}
		return {
			text: find(decl, word, false), editor: find(decl, ref, false),
			textClosure, editorClosure: find(decl, ref, true),
			syntaxClosure: syntax ? find({ syntax }, (r, other) => r.syntax.has(other.name), true) : textClosure,
			boundSyntax: explicit ?? textClosure, alsoInferred, firstCheck,
			explicit: !!syntax,
		};
	};
}

const groupKey = s => s.path + '#' + s.fn + ' ' + s.operation;
const occurrences = (sites, read) => sites.flatMap(s => read(s).map(k => groupKey(s) + ' ' + k));

function score(expected, actual) {
	const counts = new Map();
	for (const k of expected) counts.set(k, (counts.get(k) ?? 0) + 1);
	const extra = [];
	for (const k of actual) {
		if (counts.get(k)) counts.set(k, counts.get(k) - 1);
		else extra.push(k);
	}
	const missed = [...counts].flatMap(([k, n]) => Array(n).fill(k));
	return { tp: expected.length - missed.length, fp: extra.length, fn: missed.length,
		firstExtra: extra.sort()[0], firstMiss: missed.sort()[0] };
}

export async function measure(p, checkMvp = false) {
	const sites = jsonRecords(p);
	const emitted = emittedConversions(p);
	const keys = sites.map(groupKey);
	assert.deepEqual(emitted.map(groupKey).sort(), [...keys].sort());
	// Avoid credit for an empty set when either side is incomplete.
	// Without a one-to-one site pairing, withhold the whole group.
	const incomplete = new Set([...sites.filter(s => s.unknown.length), ...emitted.filter(s => s.opaque)].map(groupKey));
	const known = s => !incomplete.has(groupKey(s));
	const reference = emitted.filter(known);
	const expected = occurrences(reference, s => s.records);
	if (checkMvp) {
		for (const [path, rows] of Object.entries(mvp)) {
			const subset = sites.filter(s => s.path === path);
			assert.deepEqual(subset.map(s => [s.fn, s.operation, s.records.map(r => r.definition).sort()]),
				rows.map(([fn, op, ids]) => [fn, op, ids.map(id => 'project:' + id).sort()]));
		}
	}
	const baseline = await controls(p);
	const answers = sites.map(s => ({
		...s, ...baseline(s), checked: s.records.map(r => r.definition),
		shallow: s.records.filter(r => r.via.length === 0).map(r => r.definition),
	}));
	const evaluated = answers.filter(known);
	const scores = {};
	for (const method of ['text', 'editor', 'textClosure', 'editorClosure', 'syntaxClosure',
		'boundSyntax', 'alsoInferred', 'firstCheck', 'shallow', 'checked']) {
		scores[method] = score(expected, occurrences(evaluated, s => s[method]));
	}
	const duplicates = new Set(keys.filter((k, i) => keys.indexOf(k) !== i));
	const unique = s => !duplicates.has(groupKey(s));
	const shape = (s, ids) => groupKey(s) + ' ' + JSON.stringify([...ids].sort());
	return {
		modules: p.modules.length, sites: sites.length, explicit: answers.filter(s => s.explicit).length,
		encode: sites.filter(s => s.operation === 'encode').length,
		decode: sites.filter(s => s.operation === 'decode').length,
		repeatedGroups: duplicates.size, uniqueSites: sites.filter(unique).length,
		withheldSites: sites.length - evaluated.length,
		withheldRecords: occurrences(emitted.filter(s => !known(s)), s => s.records).length,
		atUniqueSites: score(occurrences(reference.filter(unique), s => s.records),
			occurrences(evaluated.filter(unique), s => s.checked)),
		recordSets: score(reference.map(s => shape(s, s.records)), evaluated.map(s => shape(s, s.checked))),
		queryBytes: Buffer.byteLength(JSON.stringify(sites)),
		opaqueDescriptors: emitted.filter(s => s.opaque).length,
		gaps: sites.filter(s => s.unknown.length), scores,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	for (const group of process.argv.slice(2)) {
		const name = group.replace(/-inferred$/, '');
		assert.ok(name === group || name === 'kernel' || name === 'mvp');
		const result = await measure(await sample(name, name !== group), name === 'mvp');
		console.log(JSON.stringify({ group, ...result }));
	}
}
