// Which existing functions would have to supply a new record field?
// Run after building the repository. See --parents for pinned MVP inputs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { syntaxStartOf } from '../../packages/compiler/dist/src/syntax/syntax-metadata.js';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';
import { createProjectSemanticIndex } from '../../packages/language-server/dist/src/analysis/semantic-index.js';
import { realCases } from './call-cases.mjs';
import { checkLocalProject } from './call-query.mjs';
import { indexFieldUses, queryFieldUses } from './field-uses.mjs';
import { history, sample, sampleTargets } from './growth-cases.mjs';
import { checkAddition, historicalProject, pathOf, records } from './growth-check.mjs';
import { checkFixture } from './measure-calls.mjs';

function bySpelling(project) {
	const bodies = new Map();
	for (const { ast, source } of project.modules) {
		for (const [i, fn] of ast.declarations.entries()) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			const start = syntaxStartOf(fn);
			const next = ast.declarations[i + 1];
			assert.ok(start !== undefined && (!next || syntaxStartOf(next) !== undefined));
			const text = source.text.slice(start, next && syntaxStartOf(next));
			const names = new Set();
			walkAst(fn.body, node => {
				if (node.kind === 'RecordExpression') names.add(node.name);
			});
			bodies.set(pathOf(project, source) + '#' + fn.name, { text, names });
		}
	}
	return bodies;
}

// Give the editor a second, stricter heuristic. A constructor of a
// nonempty record must explicitly mention every field in one function.
async function references(project) {
	const { root, modules } = project;
	const editor = await createProjectSemanticIndex({
		root, modulesByPath: new Map(modules.map(m => [m.source.path, m])),
		sourcesById: new Map(modules.map(m => [m.source.id, m.source])),
	});
	const id = s => pathOf(project, { path: s.modulePath }) + '#' + s.name;
	const refs = new Map();
	for (const symbol of editor.symbols.values()) {
		if (symbol.kind !== 'field') continue;
		const field = id(editor.symbols.get(symbol.containerKey)) + '.' + symbol.name;
		const functions = new Set();
		for (const hit of editor.references(symbol.key, false)) {
			const fn = editor.symbols.get(hit.containerKey);
			if (fn?.kind === 'function') functions.add(id(fn));
		}
		refs.set(field, functions);
	}
	return refs;
}

export async function predictions(project) {
	const index = indexFieldUses(project);
	const inventory = records(project);
	const bodies = bySpelling(project);
	const refs = await references(project);
	const gaps = new Set(index.unknown.map(site => site.caller));
	return {
		functions: index.functions.size, fieldGaps: index.unknown.length, functionsWithGaps: gaps.size,
		forAddition(owner, field) {
			const record = inventory.get(owner)?.declaration;
			if (!record) throw new Error('Unknown record');
			if (record.fields.some(f => f.name === field)) return { status: 'already-present' };
			const pattern = new RegExp('\\b' + record.name + '\\s*(?:<[^>\\n]+>)?\\s*\\{', 'u');
			const text = [], syntax = [];
			for (const [caller, body] of bodies) {
				if (pattern.test(body.text)) text.push(caller);
				if (body.names.has(record.name)) syntax.push(caller);
			}
			const init = new Set();
			let any = new Set(), every;
			for (const { name } of record.fields) {
				const id = owner + '.' + name;
				const uses = refs.get(id);
				assert.ok(uses, 'Missing editor field');
				any = any.union(uses);
				every = every ? every.intersection(uses) : uses;
				for (const site of queryFieldUses(index, id, 'init').matches) init.add(site.caller);
			}
			return {
				status: record.fields.length ? 'partial' : 'unknown-empty-record',
				candidates: {
					text: text.sort(), syntax: syntax.sort(), anyField: [...any].sort(),
					everyField: [...(every ?? [])].sort(), init: [...init].sort(),
				},
			};
		},
	};
}

function scores(expected, candidates) {
	const labels = new Set(expected);
	return Object.fromEntries(Object.entries(candidates).map(([key, functions]) => {
		const found = new Set(functions);
		const tp = labels.intersection(found).size;
		const missed = [...labels.difference(found)].sort();
		const extra = [...found.difference(labels)].sort();
		return [key, { tp, fp: extra.length, fn: missed.length, missed, extra }];
	}));
}

export async function measure(project, additions) {
	const { forAddition, ...scope } = await predictions(project);
	const trials = [];
	for (const { owner, field, before, after, existing = false } of additions) {
		const predicted = forAddition(owner, field);
		assert.equal(predicted.status === 'already-present', existing);
		if (existing) {
			trials.push({ owner, field, status: predicted.status });
			continue;
		}
		const check = await checkAddition(project, owner, field);
		const { candidates } = predicted;
		trials.push({
			owner, field, status: predicted.status, init: candidates.init, check,
			...(check.status === 'checked' ? { diagnostics: scores(check.functions, candidates) } : {}),
			...(before ? { parent: scores(before, candidates), revised: scores(after ?? before, candidates) } : {}),
		});
	}
	return { ...scope, trials };
}

const addition = owner => ({ owner, field: 'growthProbe' });

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [flag, directory, ...extra] = process.argv.slice(2);
	if (flag === '--parents' && !directory) {
		for (const { pr, base } of history) console.log(pr, base);
	} else {
		if (flag && (flag !== '--history' || !directory || extra.length)) {
			throw new Error('Expected --parents or --history <trusted-directory>');
		}
		const result = {
			synthetic: await measure(await checkFixture(sample), sampleTargets.map(([owner]) => addition(owner))),
		};
		for (const { directory: path, sha256 } of realCases) {
			const project = await checkLocalProject(path);
			assert.equal(project.modules.length, 1);
			assert.equal(createHash('sha256').update(project.modules[0].source.text).digest('hex'), sha256);
			result[path] = await measure(project, [...records(project).keys()].map(addition));
		}
		if (directory) {
			result.history = [];
			for (const trial of history) {
				const project = await historicalProject(resolve(directory, String(trial.pr)), trial.sha256);
				const errors = project.diagnostics.filter(d => d.severity === 'error');
				const outcome = errors.length ? { status: 'invalid-parent', reasons: errors.map(e => e.code) }
					: await measure(project, [trial]);
				result.history.push({ pr: trial.pr, ...outcome });
			}
		}
		process.stdout.write(JSON.stringify(result, null, 2) + '\n');
	}
}
