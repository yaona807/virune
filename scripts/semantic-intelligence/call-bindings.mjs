// Inspect the checked immediate callee, not the spelling of its namespace.
// Do not resolve an alias here. In particular, an opaque callable argument
// must not be treated as a proven non-callable value.
function valueShape(type) {
	switch (type.kind) {
		case 'primitive': return !['Unknown', 'InvalidType'].includes(type.name);
		case 'named': return ['enum', 'record', 'newtype'].includes(type.declarationKind);
		case 'list': case 'map': case 'set': case 'option': case 'result': case 'tuple': case 'future':
			return true;
		default: return false;
	}
}

// Only the top-level formal and actual types are in scope. Type variables
// on a generic builtin require concrete evidence from the actual argument.
function callbacks(hir, call, type) {
	const read = id => hir.semantic.arena.get(id);
	if (type.kind !== 'function' || type.parameters.length !== call.arguments.length) return 'unknown';
	const formal = type.parameters.map(read);
	const actual = call.arguments.map(arg => read(hir.nodeTypes.get(arg.id)));
	if (formal.some(t => t.kind === 'function') || actual.some(t => t.kind === 'function')) return 'callable';
	if (type.effects.includes('*') || !actual.every(valueShape)) return 'unknown';
	return formal.every(t => t.kind === 'typeVariable' || valueShape(t)) ? 'no-direct-callback' : 'unknown';
}

export function checkedBinding(hir, call) {
	const { callee } = call;
	const field = callee.kind === 'FieldExpression';
	const receiver = field ? callee.target : callee;
	if (receiver.kind !== 'IdentifierExpression') return;
	const { arena, symbols } = hir.semantic;
	const symbol = symbols.get(hir.symbolReferences.get(receiver.id));
	let binding;
	if (symbol?.kind === 'builtin') {
		binding = field ? 'builtin-member' : 'builtin';
	} else if (field && symbol?.kind === 'type') {
		const named = arena.get(symbol.typeId);
		if (named.kind === 'named' && ['enum', 'newtype'].includes(named.declarationKind)) {
			binding = 'constructor';
		}
	}
	if (!binding) return;
	return { binding, callback: callbacks(hir, call, arena.get(hir.nodeTypes.get(callee.id))) };
}

// Keep both partitions with source anchors. Do not discard unresolved calls
// or change the conservative default of the existing query and guards.
export function partitionCalls(sites) {
	const outside = [], unresolved = [];
	for (const site of sites) {
		if (site.binding && site.callback === 'no-direct-callback') outside.push(site);
		else unresolved.push(site);
	}
	return { outside, unresolved };
}
