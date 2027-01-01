// How far might adding a concrete effect to a named function's signature
// propagate under an annotation-only strategy? Never edit the program.
import { relative, sep } from 'node:path';
import { compileSource } from '@virune/compiler/experimental';
import { indexCalls, queryCalls } from './call-query.mjs';

export function indexEffectImpact(project) {
	const calls = indexCalls(project);
	const declarations = new Map();
	for (const { ast, semantic, source } of project.modules) {
		const path = relative(project.root, source.path).split(sep).join('/');
		for (const fn of ast.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			const symbol = semantic.symbols.get(fn.symbolId);
			const type = semantic.arena.get(symbol.typeId);
			if (type.kind !== 'function') throw new Error('Missing checked signature');
			declarations.set(path + '#' + fn.name, new Set(type.effects));
		}
	}
	return { calls, declarations };
}

// A checked input might not mention the requested effect at all. Ask
// the checker about the name instead of copying its internal registry.
export function effectImpact({ calls, declarations }, seed, effect) {
	if (typeof effect !== 'string' || !/^[A-Za-z_]\w*$/u.test(effect)) throw new Error('Expected a concrete effect name');
	if (!calls.has(seed)) throw new Error('Seed outside the checked scope');
	const text = 'fn probe() -> Unit uses ' + effect + ' => Unit\n';
	const { diagnostics } = compileSource({ id: 1, path: 'probe.virune', text }, { emit: false });
	if (diagnostics.some(d => d.severity === 'error')) throw new Error('Expected a concrete effect name');
	const covered = new Set();
	const view = new Map(calls);
	for (const [id, effects] of declarations) {
		if (!effects.has(effect) && !effects.has('*')) continue;
		covered.add(id);
		// A caller already allowing this effect needs no annotation.
		// Cut only its incoming edges for this reverse query. A separate
		// path can still reach the same ancestor without crossing it.
		view.set(id, { ...calls.get(id), incoming: new Map() });
	}
	if (covered.has(seed)) throw new Error('Seed already permits effect');
	const { matches, unknown } = queryCalls(view, seed, 'incoming');
	return {
		seed, effect,
		changes: matches.filter(m => m.id !== seed && !covered.has(m.id)),
		stops: matches.filter(m => covered.has(m.id)),
		unknown,
		scope: 'Partial. Named calls only. Diagnostic limits can delay a caller beyond its distance. All unlinked calls are retained. Function values, implicit operations and code outside the checked graph can require additional or different edits.',
	};
}
