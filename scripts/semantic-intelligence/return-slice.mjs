// Normal-completion dependencies. The unit is a checked
// definition, branch predicate or return expression. Anchors are for review,
// not ranges to splice into an executable program.
import { relative, sep } from 'node:path';
import { lowerToHir } from '../../packages/compiler/dist/src/hir/lower.js';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';
import { indexCalls } from './call-query.mjs';

class Unsupported extends Error {}

function graph(mir) {
	// Postdominator sets below may require quadratic space.
	if (mir.blocks.length > 512) throw new Unsupported('block-budget');
	const successors = new Map();
	const predecessors = new Map();
	const work = new Set([mir.entry]);
	for (const id of work) {
		const t = mir.blocks[id].terminator;
		const next = t.kind === 'branch' ? [t.thenTarget, t.elseTarget] : t.kind === 'goto' ? [t.target] : [];
		if (!next.length && (t.kind !== 'return' || t.valueNodeId === undefined)) {
			throw new Unsupported('no-explicit-value');
		}
		successors.set(id, next);
		for (const target of next) {
			work.add(target);
			if (!predecessors.has(target)) predecessors.set(target, []);
			predecessors.get(target).push(id);
		}
	}
	if (![...successors.values()].some(next => next.length === 0)) throw new Unsupported('no-normal-exit');
	return { successors, predecessors };
}

// A branch controls blocks that postdominate one successor but not both.
// Ignore unreachable synthetic merges and allow multiple normal returns.
function controllers(successors) {
	const all = new Set(successors.keys());
	const post = new Map();
	const result = new Map();
	for (const [id, next] of successors) {
		post.set(id, next.length ? all : new Set([id]));
		result.set(id, []);
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const [id, next] of successors) {
			if (!next.length) continue;
			const common = new Set(post.get(next[0]));
			if (next.length === 2) {
				for (const item of common) if (!post.get(next[1]).has(item)) common.delete(item);
			}
			common.add(id);
			if (common.size === post.get(id).size) continue;
			post.set(id, common);
			changed = true;
		}
	}
	for (const [id, next] of successors) {
		if (next.length !== 2) continue;
		for (const target of next) {
			for (const item of post.get(target)) {
				if (!post.get(id).has(item)) result.get(item).push(id);
			}
		}
	}
	return result;
}

const expressions = new Set([
	'IdentifierExpression', 'LiteralExpression', 'UnaryExpression', 'BinaryExpression',
	'ConditionalExpression', 'FieldExpression', 'ListExpression', 'TupleExpression',
]);

function unsupportedPart(type) {
	return type.kind === 'function' || type.kind === 'foreign' || type.kind === 'typeVariable'
		|| (type.kind === 'named' && type.declarationKind === 'alias')
		|| (type.kind === 'primitive' && ['InvalidType', 'Unknown'].includes(type.name));
}

// Match the checked, lowered callee anchor in this caller. Argument order
// already includes the compiler's inserted first argument for pipelines.
function callSummary(hir, node, summaries, field) {
	const { callee } = node;
	const start = callee.span.start.offset;
	const end = callee.span.end.offset + 1;
	const link = summaries.links.get(start);
	if (!link || link.end !== end || callee.kind !== 'IdentifierExpression' || node.foreignBridge) {
		throw new Unsupported('unresolved-call', { cause: { start, end } });
	}
	const { target, arity } = link;
	const positions = field === undefined ? link.positions : link.fields?.get(field)?.positions;
	if (!positions) throw new Unsupported('unsupported-callee', { cause: { start, end, target } });
	const { arena } = hir.semantic;
	const type = arena.get(hir.nodeTypes.get(callee.id));
	if (type.kind !== 'function' || type.async || type.effects.length || type.typeParameters.length
		|| [...type.parameters, type.result].some(id => unsupportedPart(arena.get(id)))
		|| type.parameters.length !== node.arguments.length || arity !== node.arguments.length) {
		throw new Unsupported('unsupported-signature', { cause: { start, end, target } });
	}
	return { target, start, end, positions: [...positions], ...(field === undefined ? {} : { field }) };
}

// The whole function must already have passed this analysis without a
// field criterion. Other entries still execute, including overwritten ones.
// Only their contribution to the normal result can be left out.
function operands(hir, expression, summaries, calls, projection) {
	if (projection) {
		const read = (node, part) => operands(hir, node, summaries, calls, part);
		const point = (role, node) => {
			const { line, offset } = node.span.start;
			if (offset <= 0) throw new Unsupported('missing-field-anchor');
			projection.values.push({ role, line, offset });
		};
		switch (expression.kind) {
			case 'ConditionalExpression':
				return read(expression.condition)
					.union(read(expression.thenExpression, projection))
					.union(read(expression.elseExpression, projection));
			case 'RecordExpression':
			case 'RecordUpdateExpression': {
				const entry = expression.entries.find(e => e.name === projection.key);
				if (entry) {
					point(expression.kind === 'RecordExpression' ? 'init' : 'override', entry.value);
					return read(entry.value);
				}
				if (expression.kind === 'RecordUpdateExpression') {
					point('carry', expression.base);
					return read(expression.base, projection);
				}
				throw new Unsupported('missing-field');
			}
			case 'CallExpression': break; // Select the callee's summary below.
			default: {
				// One parameter is the unit of input. Do not silently fall
				// back to a whole local record when its fields can differ.
				let root = expression;
				while (root.kind === 'FieldExpression') root = root.target;
				if (root.kind !== 'IdentifierExpression'
					|| hir.semantic.symbols.get(hir.symbolReferences.get(root.id))?.kind !== 'parameter') {
					throw new Unsupported('unsupported-field-source');
				}
				point('parameter', root);
			}
		}
	}
	const symbols = new Set();
	const omitted = new Set();
	const callees = new Set();
	walkAst(expression, node => {
		if (summaries && node.kind === 'CallExpression') {
			const call = callSummary(hir, node, summaries, node === expression ? projection?.key : undefined);
			callees.add(node.callee);
			if (!omitted.has(node)) {
				calls.push(call);
				node.arguments.forEach((arg, i) => {
					if (!call.positions.includes(i)) walkAst(arg, child => omitted.add(child));
				});
			}
			return;
		}
		// Explicit type arguments to a checked record are not value reads.
		if (summaries?.records && node.kind === 'TypeReference') return;
		const construction = summaries?.records && (node.kind === 'RecordExpression' || node.kind === 'RecordUpdateExpression');
		if (!expressions.has(node.kind) && !construction) throw new Unsupported(node.kind);
		const type = hir.semantic.arena.get(hir.nodeTypes.get(node.id));
		if (construction) {
			if (type.kind !== 'named' || type.declarationKind !== 'record' || !type.definitionId || !type.fields) {
				throw new Unsupported('missing-record-type');
			}
			const names = new Set(node.entries.map(entry => entry.name));
			if (names.size !== node.entries.length) throw new Unsupported('duplicate-entry');
		}
		if (node.foreignBridge || type.kind === 'foreign') throw new Unsupported('foreign-value');
		if (type.kind === 'primitive' && type.name === 'InvalidType') throw new Unsupported('missing-type');
		if (node.kind === 'LiteralExpression' && node.literalKind === 'String' && node.value.includes('{')) {
			throw new Unsupported('possible-interpolation');
		}
		if (node.kind === 'IdentifierExpression') {
			if (callees.has(node)) return;
			const symbol = hir.semantic.symbols.get(hir.symbolReferences.get(node.id));
			if (symbol?.kind !== 'parameter' && symbol?.declaration?.kind !== 'LetStatement') {
				throw new Unsupported('nonlocal-read');
			}
			// Validate even an omitted argument. Ignore only its contribution
			// to the returned value, never an unsupported call or expression.
			if (!omitted.has(node)) symbols.add(symbol.id);
		}
	});
	return symbols;
}

// For a read, stop at the first write on each incoming path. Scan the
// initial prefix separately so a back edge can revisit the entire block.
function reaching(symbol, statements, site, predecessors) {
	const definitions = new Set();
	const pending = new Set();
	function scan(block, before) {
		const sites = statements.get(block);
		for (let i = before - 1; i >= 0; i--) {
			if (sites[i].writes === symbol) {
				definitions.add(sites[i].id);
				return;
			}
		}
		for (const pred of predecessors.get(block) ?? []) pending.add(pred);
	}
	scan(site.block, site.position);
	for (const block of pending) scan(block, statements.get(block).length);
	if (!definitions.size) throw new Unsupported('missing-definition');
	return definitions;
}

function dependencies(fn, mir, hir, nodes, summaries, projectors) {
	if (!mir && !(summaries && fn.expressionBody)) throw new Unsupported('no-mir');
	if (fn.async || fn.effects.length) throw new Unsupported('async-or-effects');
	const parameters = new Map(fn.parameters.map(p => [p.symbolId, p.name]));
	if (parameters.has(undefined)) throw new Unsupported('missing-parameter');
	// The compiler deliberately emits no MIR for expression bodies. With
	// no local statements there is just one checked HIR result to inspect.
	if (!mir) {
		const { id, span: { start: { line, offset } } } = fn.body;
		function result(projection) {
			const calls = [];
			const reads = operands(hir, fn.body, summaries, calls, projection);
			const inputs = [...reads].map(symbol => parameters.get(symbol));
			if (inputs.includes(undefined)) throw new Unsupported('nonlocal-read');
			return { id, kind: 'return', line, offset, inputs, definitions: [], predicates: [], calls };
		}
		projectors?.set(id, result);
		return [result()];
	}
	const { successors, predecessors } = graph(mir);
	const statements = new Map();
	for (const block of successors.keys()) {
		const { instructions, terminator } = mir.blocks[block];
		const sites = [];
		function add(kind, id, expression, writes) {
			const { line, offset } = expression.span.start;
			const calls = [];
			const reads = operands(hir, expression, summaries, calls);
			sites.push({ block, position: sites.length, id, kind, line, offset, writes, reads, calls });
		}
		for (const { nodeId, kind } of instructions) {
			const statement = nodes.get(nodeId);
			if (!['LetStatement', 'AssignmentStatement'].includes(statement.kind)) throw new Unsupported(statement.kind);
			const writes = hir.symbolReferences.get(nodeId);
			if (writes === undefined) throw new Unsupported('missing-symbol');
			add(kind, nodeId, statement.value, writes);
		}
		if (terminator.kind === 'branch') {
			add('branch', terminator.conditionNodeId, nodes.get(terminator.conditionNodeId));
		}
		if (terminator.kind === 'return') {
			add('return', terminator.valueNodeId, nodes.get(terminator.valueNodeId));
		}
		statements.set(block, sites);
	}

	const control = controllers(successors);
	const facts = [];
	for (const sites of statements.values()) {
		for (const site of sites) {
			const { id, kind, line, offset } = site;
			const predicates = control.get(site.block).map(block => mir.blocks[block].terminator.conditionNodeId);
			function fact(reads, calls) {
				const inputs = [];
				const definitions = new Set();
				for (const symbol of reads) {
					if (parameters.has(symbol)) inputs.push(parameters.get(symbol));
					else for (const source of reaching(symbol, statements, site, predecessors)) definitions.add(source);
				}
				return { id, kind, line, offset, inputs, definitions: [...definitions], predicates,
					...(summaries ? { calls } : {}) };
			}
			facts.push(fact(site.reads, site.calls));
			if (kind === 'return') projectors?.set(id, projection => {
				const calls = [];
				const reads = operands(hir, nodes.get(id), summaries, calls, projection);
				return fact(reads, calls);
			});
		}
	}
	return facts.sort((a, b) => a.offset - b.offset || a.id - b.id);
}

export function returnDependencies(module) {
	return prepareReturns(module).map(fn => fn.analyze());
}

// Summaries exist for this single fresh project only. The incoming rows of
// the call index supply the worklist. Anything left depends on a cycle.
// The allArguments option is a comparison on exactly the same supported
// subset, treating each call as depending on every actual argument.
export function projectReturns(project, { allArguments = false } = {}) {
	return summarizeProject(project, allArguments, false);
}

// Opt in to native records. A summary for the entire value is the
// comparison and the precondition for every individual field query.
export function projectRecordReturns(project) {
	return summarizeProject(project, false, true);
}

function summarize(local) {
	const slice = sliceReturns(local);
	if (slice.status === 'unknown') return slice;
	const positions = [];
	local.parameters.forEach((name, i) => {
		if (slice.parameters.includes(name)) positions.push(i);
	});
	return { ...slice, arity: local.parameters.length, positions, ...local.projection };
}

function summarizeProject(project, allArguments, records) {
	const index = indexCalls(project);
	const functions = new Map();
	for (const module of project.modules) {
		const file = relative(project.root, module.source.path).split(sep).join('/');
		for (const fn of prepareReturns(module)) functions.set(file + '#' + fn.name, fn);
	}
	const remaining = new Map();
	const ready = new Set();
	const results = new Map();
	for (const [id, row] of index) {
		remaining.set(id, row.outgoing.size);
		if (!row.outgoing.size) ready.add(id);
	}
	for (const id of ready) {
		const links = new Map();
		const { outgoing, incoming } = index.get(id);
		for (const [target, sites] of outgoing) {
			const summary = results.get(target);
			const { arity } = summary;
			const positions = allArguments && summary.positions
				? Array.from({ length: arity }, (_, i) => i) : summary.positions;
			for (const { start, end } of sites) {
				if (links.has(start)) throw new Error('Ambiguous call anchor');
				links.set(start, { target, end, positions, arity, fields: summary.fields });
			}
		}
		const fn = functions.get(id);
		const fields = records && fn.recordFields();
		const context = { links, records };
		const local = fn.analyze(context, fields ? new Map() : undefined);
		const whole = summarize(local);
		if (fields && whole.status === 'normal-returns') {
			whole.fields = new Map();
			for (const name of fields.keys()) whole.fields.set(name, summarize(fn.project(local, name)));
		}
		results.set(id, whole);
		for (const caller of incoming.keys()) {
			const count = remaining.get(caller) - 1;
			remaining.set(caller, count);
			if (!count) ready.add(caller);
		}
	}
	for (const [id, count] of remaining) {
		if (count) results.set(id, { name: functions.get(id).name, status: 'unknown', reason: 'recursive-dependency' });
	}
	return results;
}

// Expand only sites selected for a returned value. Repeated calls keep
// distinct actual positions while sharing the same callee body.
export function traceReturn(results, root, field) {
	if (!results.has(root)) throw new Error('Function outside the checked scope');
	if (field !== undefined && results.get(root).status !== 'unknown' && !results.get(root).fields) {
		return { root, field, status: 'unknown', reason: 'no-record-summary' };
	}
	function select(id, key) {
		const whole = results.get(id);
		if (!whole) throw new Error('Incomplete summary set');
		if (key === undefined || whole.status === 'unknown') return whole;
		const part = whole.fields?.get(key);
		if (!part) throw new Error(id === root ? 'Unknown record field' : 'Incomplete summary set');
		return part;
	}
	const first = select(root, field);
	if (first.status === 'unknown') return { root, ...first, ...(field === undefined ? {} : { field }) };
	// Distinct fields can require different slices of the same function.
	const required = new Map([[first, { id: root, field }]]);
	const functions = [];
	for (const [result, item] of required) {
		if (result?.status !== 'normal-returns') throw new Error('Incomplete summary set');
		const part = item.field === undefined ? {} : { field: item.field, values: result.values };
		functions.push({ id: item.id, ...part, sites: result.sites });
		for (const site of result.sites) {
			for (const call of site.calls) {
				required.set(select(call.target, call.field), { id: call.target, field: call.field });
			}
		}
	}
	return { root, status: first.status, parameters: first.parameters, functions };
}

// Prepare the checked HIR and MIR once per module. The project experiment
// requests the same analysis in callee-first order, including within a file.
function prepareReturns(module) {
	if (!module.ast || !module.semantic || module.diagnostics.some(d => d.severity === 'error')) {
		throw new Error('Expected a checked module without errors');
	}
	const hir = lowerToHir(module.ast, module.semantic);
	const nodes = new Map();
	walkAst(hir.module, node => nodes.set(node.id, node));
	const bodies = new Map(hir.mirFunctions.map(mir => [mir.declarationNodeId, mir]));
	return hir.module.declarations.filter(fn => fn.kind === 'FunctionDeclaration').map(fn => {
		const { name } = fn;
		function attempt(build) {
			try {
				return { name, status: 'normal-returns', parameters: fn.parameters.map(p => p.name), ...build() };
			} catch (error) {
				if (!(error instanceof Unsupported)) throw error;
				return { name, status: 'unknown', reason: error.message, ...(error.cause ? { site: error.cause } : {}) };
			}
		}
		function analyze(summaries, projectors) {
			return attempt(() => ({
				facts: dependencies(fn, bodies.get(fn.id), hir, nodes, summaries, projectors),
				...(projectors && { projectors }),
			}));
		}
		// Reuse every non-return fact and the control graph. The private
		// callbacks live only while processing this function in this check.
		function project(local, key) {
			return attempt(() => {
				const projection = { key, values: [] };
				const facts = local.facts.map(site => site.kind === 'return' ? local.projectors.get(site.id)(projection) : site);
				return { facts, projection };
			});
		}
		function recordFields() {
			const { arena, symbols } = hir.semantic;
			const signature = arena.get(symbols.get(fn.symbolId)?.typeId);
			if (signature.kind !== 'function') return;
			const type = arena.get(signature.result);
			if (type.kind === 'named' && type.declarationKind === 'record' && type.definitionId) return type.fields;
		}
		return { name, analyze, recordFields, project };
	});
}

function select(facts, roots, direction, includeControl) {
	const edges = new Map(facts.map(site => [site.id, []]));
	for (const site of facts) {
		const sources = includeControl ? [...site.definitions, ...site.predicates] : site.definitions;
		for (const source of sources) {
			if (direction === 'forward') edges.get(source).push(site.id);
			else edges.get(site.id).push(source);
		}
	}
	const selected = new Set(roots.map(site => site.id));
	for (const id of selected) for (const next of edges.get(id)) selected.add(next);
	return facts.filter(site => selected.has(site.id));
}

function parametersOf(result, sites) {
	const inputs = new Set(sites.flatMap(site => site.inputs));
	return result.parameters.filter(name => inputs.has(name));
}

export function sliceReturns(result, { includeControl = true } = {}) {
	if (result.status === 'unknown') return result;
	const roots = result.facts.filter(site => site.kind === 'return');
	const sites = select(result.facts, roots, 'backward', includeControl);
	return {
		name: result.name, status: result.status, includeControl,
		parameters: parametersOf(result, sites), total: result.facts.length, sites,
	};
}

// A criterion is the fact object from this specific check. A line or
// compiler node number alone can silently select a different revision.
export function sliceAt(result, criterion, direction, { includeControl = true } = {}) {
	if (direction !== 'forward' && direction !== 'backward') throw new Error('Invalid direction');
	if (result.status === 'unknown') return result;
	if (!result.facts.includes(criterion)) throw new Error('Expected a site from this function and check');
	const sites = select(result.facts, [criterion], direction, includeControl);
	return {
		name: result.name, status: result.status, direction, criterion: criterion.id, includeControl,
		...(direction === 'backward' ? { parameters: parametersOf(result, sites) } : {}),
		total: result.facts.length, sites,
	};
}
