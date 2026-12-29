// Intraprocedural, normal-completion dependencies. The unit is a checked
// definition, branch predicate or return expression. Anchors are for review,
// not ranges to splice into an executable program.
import { lowerToHir } from '../../packages/compiler/dist/src/hir/lower.js';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';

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

function operands(hir, expression) {
	const symbols = new Set();
	walkAst(expression, node => {
		if (!expressions.has(node.kind)) throw new Unsupported(node.kind);
		const type = hir.semantic.arena.get(hir.nodeTypes.get(node.id));
		if (node.foreignBridge || type.kind === 'foreign') throw new Unsupported('foreign-value');
		if (type.kind === 'primitive' && type.name === 'InvalidType') throw new Unsupported('missing-type');
		if (node.kind === 'LiteralExpression' && node.literalKind === 'String' && node.value.includes('{')) {
			throw new Unsupported('possible-interpolation');
		}
		if (node.kind === 'IdentifierExpression') {
			const symbol = hir.semantic.symbols.get(hir.symbolReferences.get(node.id));
			if (symbol?.kind !== 'parameter' && symbol?.declaration?.kind !== 'LetStatement') {
				throw new Unsupported('nonlocal-read');
			}
			symbols.add(symbol.id);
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

function dependencies(fn, mir, hir, nodes) {
	if (!mir) throw new Unsupported('no-mir');
	if (fn.async || fn.effects.length) throw new Unsupported('async-or-effects');
	const { successors, predecessors } = graph(mir);
	const statements = new Map();
	for (const block of successors.keys()) {
		const { instructions, terminator } = mir.blocks[block];
		const sites = [];
		function add(kind, id, expression, writes) {
			const { line, offset } = expression.span.start;
			sites.push({ block, position: sites.length, id, kind, line, offset, writes, reads: operands(hir, expression) });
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
	const parameters = new Map(fn.parameters.map(p => [p.symbolId, p.name]));
	if (parameters.has(undefined)) throw new Unsupported('missing-parameter');
	const facts = [];
	for (const sites of statements.values()) {
		for (const site of sites) {
			const { id, kind, line, offset } = site;
			const inputs = [];
			const definitions = new Set();
			for (const symbol of site.reads) {
				if (parameters.has(symbol)) inputs.push(parameters.get(symbol));
				else for (const source of reaching(symbol, statements, site, predecessors)) definitions.add(source);
			}
			const predicates = control.get(site.block).map(block => mir.blocks[block].terminator.conditionNodeId);
			facts.push({ id, kind, line, offset, inputs, definitions: [...definitions], predicates });
		}
	}
	return facts.sort((a, b) => a.offset - b.offset || a.id - b.id);
}

export function returnDependencies(module) {
	if (!module.ast || !module.semantic || module.diagnostics.some(d => d.severity === 'error')) {
		throw new Error('Expected a checked module without errors');
	}
	const hir = lowerToHir(module.ast, module.semantic);
	const nodes = new Map();
	walkAst(hir.module, node => nodes.set(node.id, node));
	const bodies = new Map(hir.mirFunctions.map(mir => [mir.declarationNodeId, mir]));
	return hir.module.declarations.filter(fn => fn.kind === 'FunctionDeclaration').map(fn => {
		const { name } = fn;
		try {
			const facts = dependencies(fn, bodies.get(fn.id), hir, nodes);
			return { name, status: 'normal-returns', parameters: fn.parameters.map(p => p.name), facts };
		} catch (error) {
			if (!(error instanceof Unsupported)) throw error;
			return { name, status: 'unknown', reason: error.message };
		}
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
