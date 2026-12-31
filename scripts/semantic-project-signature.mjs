// Internal to the experimental entry snapshot. Project one checked callable.
// Never compare arena indices between analyses. Visit children in slot order
// and share identical subtrees by value, even across separate arena entries.
class Unsupported extends Error {}

function knownDefinition(id, sources) {
	if (id.startsWith('std:')) return true;
	const prefix = 'project:';
	const split = id.lastIndexOf('#');
	return id.startsWith(prefix) && split > prefix.length && split < id.length - 1
		&& sources.has(id.slice(prefix.length, split)) && id[split + 1] !== '$';
}

export function projectCheckedCallable(arena, typeId, sourcePaths) {
	const top = arena.get(typeId);
	if (top.kind !== 'function') throw new Error('Expected a checked callable');
	const binders = new Map(top.typeParameters.map((name, index) => [name, index]));
	if (binders.size !== top.typeParameters.length) return { reason: 'ambiguous-type-parameter' };

	const nodes = [];
	const byValue = new Map();
	const memo = new Map();
	const active = new Set();
	let visits = 0;
	function visit(id) {
		if (++visits > 16384 || active.size >= 128) throw new Unsupported('signature-limit');
		if (memo.has(id)) return memo.get(id);
		if (active.has(id)) throw new Unsupported('cyclic-signature');
		active.add(id);
		const type = arena.get(id);
		let index;
		if (type.kind === 'named' && type.declarationKind === 'alias') {
			if (type.underlying === undefined) throw new Unsupported('unresolved-alias');
			index = visit(type.underlying);
		} else {
			const node = project(type);
			const key = JSON.stringify(node);
			if (!byValue.has(key)) {
				byValue.set(key, nodes.length);
				nodes.push(node);
			}
			index = byValue.get(key);
		}
		active.delete(id);
		memo.set(id, index);
		return index;
	}

	function project(type) {
		const { kind } = type;
		switch (kind) {
			case 'primitive':
				if (type.name === 'InvalidType') throw new Unsupported('invalid-type');
				return { kind, name: type.name };
			case 'typeVariable':
				if (!binders.has(type.name)) throw new Unsupported('unbound-type-parameter');
				return { kind, position: binders.get(type.name) };
			case 'function':
				if (type !== top && type.typeParameters.length) throw new Unsupported('nested-binders');
				return {
					kind, async: type.async, arity: type.typeParameters.length,
					parameters: type.parameters.map(visit), result: visit(type.result),
					effects: [...new Set(type.effects)].sort(),
				};
			case 'named': {
				const { definitionId, declarationKind } = type;
				if (!knownDefinition(definitionId, sourcePaths)) throw new Unsupported('unbound-definition');
				return { kind, declarationKind, definitionId, arguments: type.arguments.map(visit) };
			}
			case 'list': case 'set': return { kind, element: visit(type.element) };
			case 'map': return { kind, key: visit(type.key), value: visit(type.value) };
			case 'tuple': return { kind, items: type.items.map(visit) };
			case 'option': case 'future': return { kind, value: visit(type.value) };
			case 'result': return { kind, value: visit(type.value), error: visit(type.error) };
			case 'foreign': throw new Unsupported('foreign-type');
			default: throw new Unsupported('unsupported-type');
		}
	}

	try {
		const root = visit(typeId);
		return { signature: JSON.stringify({ root, nodes }) };
	} catch (error) {
		if (!(error instanceof Unsupported)) throw error;
		return { reason: error.message };
	}
}
