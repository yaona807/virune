// From the repository root after npm run build. Each change gets a fresh
// project. The full MVP sweep is intentionally separate from normal tests.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lex } from '@virune/compiler/experimental';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';
import { createProjectSemanticIndex } from '../../packages/language-server/dist/src/analysis/semantic-index.js';
import { checkLoss, equalityInput, local } from './equality-checks.mjs';
import { equalityUses } from './equality-uses.mjs';

const key = (code, path, offset) => code + ' ' + path + '@' + offset;
const anchor = site => key(site.operator ? 'L2049' : 'L2061', site.path, site.start);

// Give both controls the exact comparison and derives sites. A type
// mentioned in the enclosing declaration nominates all its sites.
// The fixed projects put top-level declarations at the start of a line.
async function controls(project) {
	const { root, modules } = project;
	const editor = await createProjectSemanticIndex({
		root, modulesByPath: new Map(modules.map(m => [m.source.path, m])),
		sourcesById: new Map(modules.map(m => [m.source.id, m.source])),
	});
	const rows = [];
	const byFile = new Map();
	const shallow = new Map();
	for (const { ast, source, semantic } of modules) {
		const path = local(project, source);
		const lines = source.text.split('\n');
		const starts = lines.flatMap((line, i) =>
			/^(?:pub )?(?:fn|type|record|newtype|enum|test) /.test(line) ? [i] : []);
		assert.equal(starts.length, ast.declarations.length, path);
		const owners = [];
		for (const [i, d] of ast.declarations.entries()) {
			const start = starts[i], end = starts[i + 1] ?? lines.length;
			const text = lines.slice(start, end).join('\n');
			const { tokens, errors } = lex(text);
			assert.equal(errors.length, 0);
			const words = new Set(text.match(/\w+/g));
			const tokensOnly = new Set(tokens.map(t => t.image));
			const row = { words, tokensOnly, refs: new Set(), types: new Set(), sites: [] };
			for (let line = start; line < end; line++) owners[line] = row;
			assert.equal(owners[d.span.start.line - 1], row);
			if (d.derives?.includes('Eq')) row.sites.push(key('L2061', path, d.span.start.offset));
			rows.push(row);
		}
		byFile.set(source.path, owners);
		walkAst(ast, node => {
			if (node.kind === 'BinaryExpression' && ['==', '!='].includes(node.operator)) {
				const site = key('L2049', path, node.span.start.offset);
				owners[node.span.start.line - 1].sites.push(site);
				// Post hoc: the MVP's only nested comparisons used lists.
				if (node.left.inferredTypeId === undefined) return;
				const type = semantic.arena.get(node.left.inferredTypeId);
				const value = type.kind === 'list' ? semantic.arena.get(type.element) : type;
				if (value.kind !== 'named') return;
				if (!shallow.has(value.definitionId)) shallow.set(value.definitionId, []);
				shallow.get(value.definitionId).push(site);
			}
		});
	}
	for (const o of editor.occurrences) {
		if (o.role === 'definition' || o.role === 'declaration') continue;
		const m = editor.moduleForUri(o.uri);
		const row = byFile.get(m?.source.path)?.[o.range.start.line];
		if (!row) continue;
		row.refs.add(o.symbolKey);
		const symbol = editor.symbols.get(o.symbolKey);
		if (symbol?.typeDefinitionKey) row.types.add(symbol.typeDefinitionKey);
	}
	return (definition, provider) => {
		const symbol = editor.symbolForDefinitionId(definition);
		const select = fn => rows.filter(fn).flatMap(row => row.sites).filter(site => site !== anchor(provider));
		const lexical = select(r => r.tokensOnly.has(provider.name));
		return {
			text: select(r => r.words.has(provider.name)),
			lexical,
			shallow: [...lexical.filter(s => s.startsWith('L2061 ')), ...(shallow.get(definition) ?? [])],
			editor: select(r => r.refs.has(symbol?.key)),
			alsoTyped: select(r => r.refs.has(symbol?.key) || r.types.has(symbol?.key)),
		};
	};
}

export async function predict(project) {
	const { providers, unknown } = equalityUses(project);
	const baseline = await controls(project);
	const predictions = new Map();
	for (const [definition, provider] of providers) {
		const { uses } = provider;
		predictions.set(provider.path + '#' + provider.name, {
			...baseline(definition, provider),
			outer: uses.filter(u => u.outer).map(anchor),
			visited: uses.map(anchor),
		});
	}
	return { predictions, unknown };
}

export async function score({ predictions, unknown }, changes) {
	const seen = new Set();
	const results = {};
	const other = {};
	const partial = [];
	for await (const { id, diagnostics, missing, limited } of changes) {
		assert.ok(predictions.has(id) && !seen.has(id), id);
		seen.add(id);
		const incomplete = missing.length > 0 || limited.length > 0;
		if (incomplete) partial.push({ id, missing, limited });
		const observed = new Set();
		for (const { code, path, start } of diagnostics) {
			if (code === 'L2049' || code === 'L2061') observed.add(key(code, path, start));
			else other[code] = (other[code] ?? 0) + 1;
		}
		for (const [method, sites] of Object.entries(predictions.get(id))) {
			for (const code of ['L2049', 'L2061']) {
				const withCode = values => new Set([...values].filter(item => item.startsWith(code + ' ')));
				const actual = withCode(observed);
				const predicted = withCode(sites);
				const group = results[method] ??= {};
				const counts = group[code] ??= { tp: 0, fp: 0, fn: 0 };
				const tp = actual.intersection(predicted).size;
				counts.tp += tp;
				// In an incomplete check we can confirm actual diagnostics
				// but cannot infer that the remaining sites were unaffected.
				if (incomplete) counts.unverified = (counts.unverified ?? 0) + predicted.size - tp;
				else counts.fp += predicted.size - tp;
				counts.fn += actual.size - tp;
			}
		}
	}
	assert.deepEqual(seen, new Set(predictions.keys()));
	return { changes: seen.size, results, other, partial, unknown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const inputs = await equalityInput(process.argv[2] ?? 'example');
	const predictions = await predict(inputs.project);
	const report = await score(predictions, checkLoss(inputs));
	console.log(JSON.stringify(report, null, 2));
}
