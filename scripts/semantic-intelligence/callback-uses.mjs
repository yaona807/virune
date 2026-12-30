// Given a named function value, where is it bound, passed and called?
// Partial, context-insensitive flow on a fresh checked project. Never
// replace an unresolved call with a guaranteed target.
import { relative, sep } from 'node:path';
import { lowerToHir } from '../../packages/compiler/dist/src/hir/lower.js';
import { indexCalls } from './call-query.mjs';

function visit(node, parent, nested, observe) {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const item of node) visit(item, parent, nested, observe);
		return;
	}
	if (node.kind === 'IdentifierExpression') return observe(node, parent, nested);
	for (const [key, child] of Object.entries(node)) {
		if (key !== 'span') visit(child, node, nested || node.kind === 'LambdaExpression', observe);
	}
}

const anchor = node => node.span.start.offset + ':' + (node.span.end.offset + 1);
const functionId = (project, source, fn) => relative(project.root, source.path).split(sep).join('/') + '#' + fn.name;

function binding(semantic, id) {
	const symbol = semantic.symbols.get(id);
	if (!symbol || semantic.arena.get(symbol.typeId).kind !== 'function') return;
	return symbol.kind === 'variable' || symbol.kind === 'parameter' ? symbol : undefined;
}

// h(named) can transfer named to a slot of each possible h. Keep the
// original gap too. Extending this to h(g) by crossing two independent
// sets would combine values from different invocations of the caller.
function followFixed(origins, formals, steps, pending) {
	const names = new Map([...origins].map(([id, span]) => [span, id]));
	const queue = [];
	const seen = new Map();
	function reach(target, key) {
		if (!key) return;
		if (!seen.has(key)) seen.set(key, new Set());
		if (seen.get(key).has(target)) return;
		seen.get(key).add(target);
		queue.push([target, key]);
	}
	for (const [name, span] of origins) reach(name, span);
	for (const [target, key] of queue) {
		for (const { to } of steps.get(key) ?? []) reach(target, to);
		for (const { value, site } of pending.get(key) ?? []) {
			const to = formals.get(target)[site.slot];
			if (!to) continue;
			steps.get(value).push({ site: { ...site, target }, to });
			// This edge always starts at a named origin. Only that
			// origin needs to propagate over the new edge.
			reach(names.get(value), to);
		}
	}
}

export function indexCallbacks(project, { followFixedArguments = true } = {}) {
	const calls = indexCalls(project);
	const origins = new Map();
	const formals = new Map();
	const steps = new Map();
	const pending = new Map();
	for (const { source, ast, semantic } of project.modules) {
		for (const fn of ast.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			const id = functionId(project, source, fn);
			origins.set(id, fn.span);
			formals.set(id, fn.parameters.map(p => binding(semantic, p.symbolId)));
		}
	}

	// Use the exact declaration span for imported function values, as in
	// indexCalls. Local bindings are module-local compiler symbol objects.
	const known = new Set(origins.values());
	for (const { source, ast, semantic } of project.modules) {
		const hir = lowerToHir(ast, semantic);
		for (const fn of hir.module.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			const caller = functionId(project, source, fn);
			const linked = new Map();
			for (const [target, sites] of calls.get(caller).outgoing) {
				for (const site of sites) linked.set(site.start + ':' + site.end, target);
			}
			visit(fn.body, null, false, (node, parent, nested) => {
				const symbol = semantic.symbols.get(hir.symbolReferences.get(node.id));
				if (!symbol) return;
				const named = symbol.kind === 'function';
				const key = named ? symbol.span : binding(semantic, symbol.id);
				if (!key) return;
				if (named && !known.has(key)) throw new Error('Missing function origin. Use a fresh project.');
				const site = { caller, start: node.span.start.offset, end: node.span.end.offset + 1 };
				function add(event, to) {
					if (!steps.has(key)) steps.set(key, []);
					steps.get(key).push({ site: { ...site, ...event }, to });
				}
				const gap = reason => add({ kind: 'unknown', reason });
				if (nested) return gap('nested-lambda');
				if (parent?.kind === 'CallExpression') {
					if (parent.callee === node) {
						// Direct named calls already have a separate index.
						if (!named) add({ kind: 'invoke' });
						return;
					}
					const slot = parent.arguments.indexOf(node);
					const target = linked.get(anchor(parent.callee));
					if (!target) {
						gap('unlinked-call');
						const callee = parent.callee;
						if (!followFixedArguments || !named || parent.foreignCall || parent.foreignConstruct
							|| callee.kind !== 'IdentifierExpression') return;
						const local = binding(semantic, hir.symbolReferences.get(callee.id));
						if (!local) return;
						if (!pending.has(local)) pending.set(local, []);
						pending.get(local).push({ value: key, site: {
							...site, kind: 'argument', slot,
							indirectStart: callee.span.start.offset, indirectEnd: callee.span.end.offset + 1,
						} });
						return;
					}
					const parameter = formals.get(target)[slot];
					if (!parameter) return gap('unsupported-formal');
					return add({ kind: 'argument', target, slot }, parameter);
				}
				if (parent?.kind === 'LetStatement' && parent.value === node) {
					const local = binding(semantic, parent.symbolId);
					if (parent.mutable || local?.mutable) return gap('mutable');
					if (!local) return gap('unsupported-binding');
					return add({ kind: 'bind', name: local.name }, local);
				}
				gap('other-value-use');
			});
		}
	}
	if (pending.size) followFixed(origins, formals, steps, pending);
	const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;
	for (const next of steps.values()) next.sort(({ site: a }, { site: b }) =>
		compare(a.caller, b.caller) || a.start - b.start || compare(a.kind, b.kind) || compare(a.target, b.target));
	return { calls, origins, steps };
}

// One shortest predecessor per binding. Each use keeps a separate site,
// including transfers that never reach a call. Cycles terminate by identity.
export function traceCallbacks({ origins, steps }, root) {
	const start = origins.get(root);
	if (!start) throw new Error('Function outside the checked scope');
	const seen = new Map([[start, null]]);
	const events = [];
	for (const [key, via] of seen) {
		for (const { site, to } of steps.get(key) ?? []) {
			if (to && !seen.has(to)) seen.set(to, events.length);
			events.push({ ...site, via });
		}
	}
	return {
		root, events,
		scope: 'Static uses through immutable identifiers and checked argument slots. Multiple origins may reach one call, including indirect transfers of fixed named arguments. No runtime or completeness guarantee.',
	};
}
