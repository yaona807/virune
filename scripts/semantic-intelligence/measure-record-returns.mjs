// Run after building the repository. Supply a trusted, fixed MVP tree.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { indexCalls } from './call-query.mjs';
import { checkFixture } from './measure-calls.mjs';
import { detached, locals, mvp, parser, sourceHash } from './record-return-cases.mjs';
import { projectRecordReturns, projectReturns, traceReturn } from './return-slice.mjs';

async function inputs(root) {
	const read = await createLocalProjectReader(root);
	const names = (await readdir(resolve(root, 'src'))).filter(n => n.endsWith('.virune') && !n.endsWith('.spec.virune'));
	const hash = bytes => createHash('sha256').update(bytes).digest('hex');
	const entries = [];
	const files = {};
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	for (const path of ['virune.json', ...names.map(name => 'src/' + name)].sort()) {
		const bytes = await read(resolve(root, path));
		entries.push([path, hash(bytes)]);
		files[path] = decoder.decode(bytes);
	}
	assert.equal(hash(JSON.stringify(entries)), sourceHash, 'Use the pinned selfhost/mvp tree');
	return files;
}

function collect(totals, method, expected, candidates) {
	const labels = new Set(expected);
	const found = new Set(candidates);
	const row = totals[method] ??= { tp: 0, fp: 0, fn: 0, unknown: 0 };
	if (!candidates) row.unknown++;
	row.tp += labels.intersection(found).size;
	row.fp += found.difference(labels).size;
	row.fn += labels.difference(found).size;
	return labels.symmetricDifference(found).size;
}

function returned(fn) {
	if (fn.expressionBody) return fn.body;
	const last = fn.body.statements.at(-1);
	if (last?.kind === 'ReturnStatement' && fn.body.statements.every(s => s === last || s.kind === 'LetStatement')) {
		return last.value;
	}
}

const entry = (expr, key) => expr?.kind === 'RecordExpression' && expr.entries.find(e => e.name === key)?.value;

function forwarded(callee, args, key, literals) {
	if (!callee) return;
	const value = entry(returned(callee), key);
	if (literals && value?.kind === 'LiteralExpression') return value;
	if (value?.kind !== 'IdentifierExpression') return;
	const position = callee.parameters.findIndex(p => p.symbolId === value.symbolId);
	if (position >= 0) return args[position];
}

// A strong shallow control. Select identifiers in the returned entry.
// Optionally look through one resolved call when the entry directly
// names a formal. Fall back to the whole result on local definitions.
function shallow(functions, fn, key, whole, mode) {
	const localOnly = mode === 'entryOnly';
	if (!whole.parameters && !localOnly) return;
	const expr = returned(fn);
	let part = entry(expr, key);
	if ((mode === 'oneCall' || mode === 'oneCallLiteral') && expr?.kind === 'CallExpression') {
		const calls = whole.sites.find(s => s.kind === 'return').calls;
		const link = calls.find(c => c.start === expr.callee.span.start.offset);
		part = forwarded(functions.get(link?.target), expr.arguments, key, mode === 'oneCallLiteral');
	}
	const fallback = localOnly ? undefined : whole.parameters;
	if (!part) return fallback;
	const names = new Set();
	const params = new Map(fn.parameters.map(p => [p.symbolId, p.name]));
	let local = false;
	walkAst(part, node => {
		if (node.kind === 'IdentifierExpression') {
			if (params.has(node.symbolId)) names.add(params.get(node.symbolId));
			if (fn.body.statements?.some(s => s.kind === 'LetStatement' && s.symbolId === node.symbolId)) local = true;
		}
	});
	return local ? fallback : names;
}

// Post-hoc control using #1104 and checked identifiers alone. Follow
// immutable local initializers in a straight-line body. For a forwarded
// value, take a single formal or literal if evident, else keep all actuals.
function straight(functions, graph, id, key) {
	const fn = functions.get(id);
	const expr = returned(fn);
	if (!expr || fn.body.statements?.some(s => s.mutable)) return;
	let part = entry(expr, key);
	if (expr.kind === 'CallExpression') {
		const link = [...graph.get(id).outgoing].find(([, sites]) => sites.some(s => s.start === expr.callee.span.start.offset));
		if (!link) return;
		part = forwarded(functions.get(link[0]), expr.arguments, key, true) ?? expr;
	}
	if (!part) return;
	const params = new Map(fn.parameters.map(p => [p.symbolId, p.name]));
	const lets = new Map(fn.body.statements?.filter(s => s.kind === 'LetStatement').map(s => [s.symbolId, s.value]));
	const names = new Set();
	const pending = new Set([part]);
	for (const value of pending) walkAst(value, node => {
		if (node.kind !== 'IdentifierExpression') return;
		if (params.has(node.symbolId)) names.add(params.get(node.symbolId));
		if (lets.has(node.symbolId)) pending.add(lets.get(node.symbolId));
	});
	return names;
}

function measure(project, expected, main) {
	const functions = new Map();
	let records = 0, fields = 0;
	for (const { source, ast, semantic } of project.modules) {
		const path = relative(project.root, source.path).split(sep).join('/');
		for (const fn of ast.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			functions.set(path + '#' + fn.name, fn);
			const { arena, symbols } = semantic;
			const type = arena.get(arena.get(symbols.get(fn.symbolId).typeId).result);
			if (type.kind !== 'named' || type.declarationKind !== 'record') continue;
			records++;
			fields += type.fields.size;
		}
	}
	const supported = rows => [...rows.values()].filter(r => r.status === 'normal-returns').length;
	const graph = indexCalls(project);
	const original = supported(projectReturns(project));
	const rows = projectRecordReturns(project);
	const inputs = {}, sites = {}, failures = [], oneCallDifferences = [], unknown = {};
	let queries = 0;
	for (const [id, cases] of Object.entries(expected)) {
		const fn = functions.get(id);
		const whole = rows.get(id);
		const names = fn.parameters.map(p => p.name);
		if (whole.fields) assert.deepEqual([...whole.fields.keys()].sort(), Object.keys(cases).sort());
		for (const [field, words] of Object.entries(cases)) {
			queries++;
			const wanted = words ? words.split(' ') : [];
			assert.ok(wanted.every(name => names.includes(name)));
			const trace = traceReturn(rows, id, field);
			if (trace.status === 'unknown') unknown[trace.reason] = (unknown[trace.reason] ?? 0) + 1;
			collect(inputs, 'sameName', wanted, names.filter(name => name === field));
			collect(inputs, 'whole', wanted, whole.parameters);
			// The last two controls were added after the initial results.
			for (const mode of ['direct', 'oneCall', 'oneCallLiteral', 'entryOnly']) {
				const observed = shallow(functions, fn, field, whole, mode);
				const difference = collect(inputs, mode, wanted, observed);
				if (difference && observed && mode === 'oneCallLiteral') {
					oneCallDifferences.push({ id, field, wanted, observed: [...observed] });
				}
			}
			collect(inputs, 'straight', wanted, straight(functions, graph, id, field));
			if (collect(inputs, 'field', wanted, trace.parameters) || trace.status === 'unknown') {
				failures.push({ id, field, wanted, observed: trace.parameters, reason: trace.reason });
			}
			if (!main) continue;
			const statements = fn.body.statements;
			const need = [returned(fn).id];
			const index = locals[id]?.[field];
			if (index !== undefined) {
				assert.equal(statements[index].kind, 'LetStatement');
				need.push(statements[index].id);
			}
			collect(sites, 'whole', need, whole.sites?.map(s => s.id));
			const selected = trace.functions?.[0].sites.map(s => s.id);
			if (collect(sites, 'field', need, selected)) failures.push({ id, field, need, selected });
		}
	}
	const answered = [...rows.values()].reduce((n, row) => n + (row.fields ? supported(row.fields) : 0), 0);
	return {
		functions: functions.size, original, withRecords: supported(rows), records, fields,
		answered, labeled: Object.keys(expected).length, queries, inputs,
		...(main ? { sites } : {}), failures, oneCallDifferences, unknown,
	};
}

if (process.argv.length !== 3) throw new Error('Expected one trusted MVP directory');
const root = resolve(process.argv[2]);
const files = await inputs(root);
async function withEntry(path, labels) {
	const config = { ...JSON.parse(files['virune.json']), entry: path };
	const project = await checkFixture({ ...files, 'virune.json': JSON.stringify(config) }, root);
	return measure(project, labels, false);
}

const main = measure(await checkFixture(files, root), mvp, true);
const other = {};
for (const path of new Set(Object.keys(detached).map(id => id.split('#')[0]))) {
	const labels = Object.fromEntries(Object.entries(detached).filter(([id]) => id.startsWith(path + '#')));
	other[path] = await withEntry(path, labels);
}
const extra = await withEntry('src/frontend-parser.virune', parser);
process.stdout.write(JSON.stringify({ main, other, parser: extra }, null, 2) + '\n');
