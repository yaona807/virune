// Opt-in filter on indexCalls. Assumptions describe one activation of a
// checked function, not every invocation of that function or its callees.
import { relative, sep } from 'node:path';
import { lowerToHir } from '../../packages/compiler/dist/src/hir/lower.js';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';
import { indexCalls } from './call-query.mjs';

function accepts(arena, type, value) {
	if (type === arena.bool) return typeof value === 'boolean';
	if (type === arena.int) return Number.isSafeInteger(value) && !Object.is(value, -0);
	return type === arena.string && typeof value === 'string';
}

// undefined means not known. No local writes, calls or conversions are
// interpreted. A result describes the value *if* evaluation completes.
function inputValues(hir, fn, assumptions) {
	const { arena, symbols } = hir.semantic;
	const known = new Map();
	for (const [name, value] of assumptions) {
		const p = fn.parameters.find(item => item.name === name);
		const s = symbols.get(p?.symbolId);
		if (s?.kind !== 'parameter' || s.mutable || p.optional || !accepts(arena, s.typeId, value)) {
			throw new Error('Unsupported parameter assumption');
		}
		known.set(s.id, value);
	}

	const values = new Map();
	function read(node) {
		if (!values.has(node)) values.set(node, evaluate(node));
		return values.get(node);
	}
	function evaluate(node) {
		if (node.foreignBridge) return;
		const type = hir.nodeTypes.get(node.id);
		if (node.kind === 'IdentifierExpression') {
			const value = known.get(hir.symbolReferences.get(node.id));
			return accepts(arena, type, value) ? value : undefined;
		}
		if (node.kind === 'LiteralExpression') {
			if (typeof node.value === 'string' && /[{}]/u.test(node.value)) return;
			return accepts(arena, type, node.value) ? node.value : undefined;
		}
		if (type !== arena.bool) return;
		if (node.kind === 'UnaryExpression' && node.operator === '!') {
			const operand = read(node.operand);
			return typeof operand === 'boolean' ? !operand : undefined;
		}
		if (node.kind !== 'BinaryExpression') return;
		const a = read(node.left);
		const b = read(node.right);
		switch (node.operator) {
			case '&&': return a === false || b === false ? false : a === true && b === true ? true : undefined;
			case '||': return a === true || b === true ? true : a === false && b === false ? false : undefined;
			case '==': case '!=':
				if (a === undefined || b === undefined || typeof a !== typeof b) return;
				return (node.operator === '==') === Object.is(a, b);
		}
	}
	return read;
}

// Use only unguarded, homogeneous literal arms with an optional final
// wildcard. No exhaustiveness analysis or binding substitution.
// Map equality agrees with viruneEquals on the accepted scalars (no -0 or NaN).
function literalArms(hir, node) {
	const table = new Map();
	const type = hir.nodeTypes.get(node.target.id);
	for (const [i, { pattern, guard }] of node.arms.entries()) {
		if (guard) return;
		if (pattern.kind === 'WildcardPattern' && i === node.arms.length - 1) table.set(undefined, i);
		else if (pattern.kind === 'LiteralPattern' && accepts(hir.semantic.arena, type, pattern.value)) {
			if (table.has(pattern.value)) return;
			table.set(pattern.value, i);
		} else return;
	}
	return table;
}

function rejection(guards, read) {
	for (const { test, required, table } of guards) {
		const value = read(test);
		if (value === undefined) continue;
		const condition = test.span.start.offset;
		if (table) {
			const selectedArm = table.get(value) ?? table.get(undefined);
			if (selectedArm !== undefined && selectedArm !== required) return { matchTarget: condition, selectedArm };
		} else if (value === !required) return { condition, value };
	}
}

// Use the caller's existing HIR nodes for both types and containment.
// MIR splits statement control, but not conditional or short-circuit operands.
function plan(hir, fn, outgoing) {
	const nodes = new Map();
	const sites = new Map();
	const conditions = new Map();
	for (const [target, calls] of outgoing) {
		for (const { start, end } of calls) {
			const key = start + ':' + end;
			if (sites.has(key)) throw new Error('Repeated named call anchor');
			sites.set(key, { start, end, target, guards: [], blocks: new Set() });
		}
	}
	function siteOf(node) {
		if (node.kind !== 'CallExpression') return;
		const { start, end } = node.callee.span;
		return sites.get(start.offset + ':' + (end.offset + 1));
	}
	function forCalls(tree, action) {
		walkAst(tree, node => {
			const site = siteOf(node);
			if (site) action(site);
		});
	}
	function guard(tree, test, required, table) {
		forCalls(tree, site => site.guards.push({ test, required, table }));
	}
	const found = new Set();
	walkAst(fn.body, node => {
		const site = siteOf(node);
		if (site && found.has(site)) throw new Error('Ambiguous HIR call');
		if (site) found.add(site);
		if (nodes.has(node.id)) throw new Error('Repeated HIR node ID');
		nodes.set(node.id, node);
		if (node.kind === 'IfStatement' || node.kind === 'WhileStatement') {
			conditions.set(node.condition.id, node.condition);
		} else if (node.kind === 'ConditionalExpression') {
			guard(node.thenExpression, node.condition, true);
			guard(node.elseExpression, node.condition, false);
		} else if (node.kind === 'MatchExpression') {
			const table = literalArms(hir, node);
			if (table) node.arms.forEach((arm, i) => guard(arm.expression, node.target, i, table));
		} else if (node.kind === 'BinaryExpression' && ['&&', '||'].includes(node.operator)) {
			// Even if x && false is known to be false, x still runs.
			guard(node.right, node.left, node.operator === '&&');
		}
	});

	if (found.size !== sites.size) throw new Error('Missing HIR call');
	const mir = hir.mirFunctions.find(item => item.declarationNodeId === fn.id);
	if (!mir && !fn.expressionBody) throw new Error('Missing checked control flow');
	for (const { id, instructions, terminator: t } of mir?.blocks ?? []) {
		const locate = tree => {
			if (!tree) throw new Error('Missing MIR expression');
			forCalls(tree, site => site.blocks.add(id));
		};
		for (const instruction of instructions) {
			const statement = nodes.get(instruction.nodeId);
			if (!statement) throw new Error('Missing HIR instruction');
			// ForStatement evaluates the iterable here. The body has its own blocks.
			locate(statement.kind === 'ForStatement' ? statement.iterable : statement);
		}
		if (t.kind === 'return' && t.valueNodeId !== undefined) locate(nodes.get(t.valueNodeId));
		if (t.kind === 'branch' && conditions.has(t.conditionNodeId)) locate(conditions.get(t.conditionNodeId));
	}
	return { hir, fn, mir, conditions, sites: [...sites.values()].sort((a, b) => a.start - b.start || a.end - b.end) };
}

function reachable({ mir, conditions }, read, decisions) {
	const blocks = new Set();
	if (!mir) return blocks;
	blocks.add(mir.entry);
	for (const id of blocks) {
		const t = mir.blocks[id].terminator;
		if (t.kind === 'goto') blocks.add(t.target);
		if (t.kind !== 'branch') continue;
		// The iterable in a for loop is not a Boolean test.
		const condition = conditions.get(t.conditionNodeId);
		const value = condition && read(condition);
		if (value !== false) blocks.add(t.thenTarget);
		if (value !== true) blocks.add(t.elseTarget);
		if (typeof value === 'boolean') decisions?.push({ block: id, condition: condition.span.start.offset, value });
	}
	return blocks;
}

// Keep one query session local to one fresh project. Never carry the
// node IDs, argument facts or branch decisions into another build.
// Offsets are UTF-16. selectedArm is zero-based. Block explanations
// refer to the existing MIR and the reachable branch decisions below.
export function createConditionedQuery(project) {
	const index = indexCalls(project);
	const modules = new Map();
	for (const module of project.modules) {
		const path = relative(project.root, module.source.path).split(sep).join('/');
		modules.set(path, module);
	}
	const lowered = new Map();
	const plans = new Map();
	return (caller, assumptions = new Map(), { explain = false } = {}) => {
		if (!index.has(caller)) throw new Error('Function outside the checked project');
		if (!(assumptions instanceof Map)) throw new TypeError('Expected assumptions by parameter name');
		if (!plans.has(caller)) {
			const split = caller.lastIndexOf('#');
			const module = modules.get(caller.slice(0, split));
			if (!lowered.has(module)) lowered.set(module, lowerToHir(module.ast, module.semantic));
			const hir = lowered.get(module);
			const name = caller.slice(split + 1);
			const fn = hir.module.declarations.find(d => d.kind === 'FunctionDeclaration' && d.name === name);
			plans.set(caller, plan(hir, fn, index.get(caller).outgoing));
		}
		const data = plans.get(caller);
		const read = inputValues(data.hir, data.fn, assumptions);
		const decisions = explain ? [] : undefined;
		const seen = reachable(data, read, decisions);
		const candidates = [];
		const excluded = [];
		const unplaced = [];
		for (const { start, end, target, blocks, guards } of data.sites) {
			const site = { start, end, target };
			if (data.mir && !blocks.size) unplaced.push(site);
			if (blocks.size && [...blocks].every(id => !seen.has(id))) {
				if (explain) excluded.push({ ...site, blocks: [...blocks] });
				continue;
			}
			const reason = rejection(guards, read);
			if (reason) {
				if (explain) excluded.push({ ...site, ...reason });
				continue;
			}
			candidates.push(site);
		}
		return {
			scope: 'Partial. Named direct calls under supplied inputs. A candidate need not execute.',
			caller, assumptions: [...assumptions], candidates, omitted: data.sites.length - candidates.length,
			unplaced, unknown: index.get(caller).unknown.map(site => ({ ...site })),
			...(explain ? { decisions, excluded } : {}),
		};
	};
}
