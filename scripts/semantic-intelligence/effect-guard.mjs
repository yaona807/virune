// Opt-in observation of checked call types. This does not infer the
// effects of a function body or say which capabilities run at runtime.
import { lowerToHir } from '../../packages/compiler/dist/src/hir/lower.js';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';

function inspect(fn, hir, pipelineTypes) {
	const { arena, symbols } = hir.semantic;
	const signature = arena.get(symbols.get(fn.symbolId)?.typeId);
	if (signature.kind !== 'function') throw new Error('Missing checked signature');
	const sites = [];
	const unknown = [];
	const nested = new Set();
	const anchor = node => ({ line: node.span.start.line, offset: node.span.start.offset });
	const gap = (node, reason) => unknown.push({ ...anchor(node), reason });

	function observe(node, role) {
		let type = arena.get(hir.nodeTypes.get(node.id) ?? pipelineTypes.get(node.id));
		// The checker may leave a transparent alias in the arena, depending
		// on declaration order. Follow only the checked target, never a
		// newtype's representation, a field or a container's arguments.
		const aliases = new Set();
		while (type.kind === 'named' && type.declarationKind === 'alias') {
			if (aliases.has(type)) return gap(node, 'cyclic-alias');
			aliases.add(type);
			if (type.underlying === undefined) return gap(node, 'missing-alias-target');
			type = arena.get(type.underlying);
		}
		if (type.kind === 'foreign') return gap(node, 'foreign-' + role);
		if (type.kind === 'primitive' && type.name === 'InvalidType') return gap(node, 'missing-' + role + '-type');
		if (type.kind !== 'function') {
			if (role === 'callee') gap(node, 'untyped-callee');
			return;
		}
		for (const effect of new Set(type.effects)) {
			if (effect === '*') gap(node, 'open-' + role);
			else sites.push({ ...anchor(node), role, effect });
		}
	}

	walkAst(fn.body, node => {
		if (nested.has(node)) return;
		// Keep lexical external references visible even through local aliases.
		if (node.kind === 'IdentifierExpression' && symbols.get(hir.symbolReferences.get(node.id))?.kind === 'extern') {
			gap(node, 'external-boundary');
		}
		if (node.kind === 'LambdaExpression') {
			// The lambda value can itself be an argument. Calls inside it
			// have a different enclosing function.
			gap(node, 'nested-lambda');
			walkAst(node.body, child => nested.add(child));
		}
		if (node.kind !== 'CallExpression') return;
		observe(node.callee, 'callee');
		for (const argument of node.arguments) observe(argument, 'argument');
	});
	const byOffset = (a, b) => a.offset - b.offset;
	return {
		declared: [...new Set(signature.effects)].sort(),
		sites: sites.sort(byOffset), unknown: unknown.sort(byOffset),
	};
}

export function callEffects(module) {
	if (!module.source || !module.ast || !module.semantic || module.diagnostics.some(d => d.severity === 'error')) {
		throw new Error('Expected a checked module without errors');
	}
	const hir = lowerToHir(module.ast, module.semantic);
	// For x |> f(...), HIR retains the right call's ID but the checker
	// recorded the result type on the original pipeline. An outer call can
	// consume that result as an argument. Reuse only this checked type.
	const pipelineTypes = new Map();
	walkAst(module.ast, node => {
		if (node.kind === 'PipelineExpression' && node.right.kind === 'CallExpression') {
			pipelineTypes.set(node.right.id, node.inferredTypeId);
		}
	});
	const functions = new Map();
	for (const fn of hir.module.declarations) {
		if (fn.kind !== 'FunctionDeclaration') continue;
		if (functions.has(fn.name)) throw new Error('Ambiguous function');
		functions.set(fn.name, inspect(fn, hir, pipelineTypes));
	}
	return { path: module.source.path, functions };
}

// One sample policy, no enforcement. Compare a fixed path/name slot in
// two checks. An unresolved baseline might already have used a candidate.
// A partial head can still supply a positive witness against a known base.
export function noNewCallEffects(before, after, name) {
	if (before.path !== after.path) throw new Error('Expected the same module path');
	const base = before.functions.get(name);
	const head = after.functions.get(name);
	if (!base || !head) return { decision: 'unknown', reason: 'missing-function' };
	const previous = new Set(base.sites.map(site => site.effect));
	const candidates = head.sites.filter(site => !previous.has(site.effect));
	if (base.unknown.length) return { decision: 'unknown', reason: 'partial-base', candidates };
	if (candidates.length) return { decision: 'added', witnesses: candidates };
	if (head.unknown.length) return { decision: 'unknown', reason: 'partial-head' };
	return { decision: 'no-new-call-type-effect' };
}
