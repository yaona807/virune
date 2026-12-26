import type { TypeId } from '../source.js';
import type { Type, TypeArena } from './types.js';

type NamedType = Extract<Type, { readonly kind: 'named' }>;
export interface SignatureDisplayBinding { readonly definitionId: string; readonly displayName: string; }

// Keep the recursion policy of the caller, including TypeArena.display overrides.
export function displayTypeNode(type: Type, display: (id: TypeId) => string, displayNamed: (type: NamedType) => string = item => item.name): string {
	switch (type.kind) {
		case 'primitive': return type.name === 'InvalidType' ? '<invalid>' : type.name;
		case 'named': { const name = displayNamed(type); return type.arguments.length === 0 ? name : `${name}<${type.arguments.map(item => display(item)).join(', ')}>`; }
		case 'function': return `fn(${type.parameters.map(item => display(item)).join(', ')}) -> ${display(type.result)}${type.effects.length === 0 ? '' : ` uses ${type.effects.join(', ')}`}`;
		case 'list': return `List<${display(type.element)}>`;
		case 'map': return `Map<${display(type.key)}, ${display(type.value)}>`;
		case 'set': return `Set<${display(type.element)}>`;
		case 'tuple': return `(${type.items.map(item => display(item)).join(', ')})`;
		case 'option': return `Option<${display(type.value)}>`;
		case 'result': return `Result<${display(type.value)}, ${display(type.error)}>`;
		case 'future': return `Future<${display(type.value)}>`;
		case 'typeVariable': return type.name;
		case 'foreign': return `js ${type.snapshot.display}`;
	}
}

export function displaySignatureMismatch(arena: TypeArena, actual: TypeId, expected: TypeId, hidden: ReadonlyMap<string, SignatureDisplayBinding>): readonly [string, string] {
	if (hidden.size === 0) return [arena.display(actual), arena.display(expected)];
	let projected = false;
	const spelling = (type: NamedType): string => {
		const binding = hidden.get(type.name);
		if (binding === undefined || binding.definitionId !== type.definitionId) return type.name;
		projected = true;
		return binding.displayName;
	};
	const render = (id: TypeId): string => displayTypeNode(arena.get(id), render, spelling);
	const pair = [render(actual), render(expected)] as const;
	// Preserve source spelling parity even when different definitions share a name.
	// This projection affects diagnostic text only, never nominal identity.
	return projected ? pair : [arena.display(actual), arena.display(expected)];
}
