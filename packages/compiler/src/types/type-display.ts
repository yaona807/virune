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
	const hiddenBinding = (type: NamedType): SignatureDisplayBinding | undefined => {
		const binding = hidden.get(type.name);
		return binding?.definitionId === type.definitionId ? binding : undefined;
	};
	const spelling = (type: NamedType): string => hiddenBinding(type)?.displayName ?? type.name;
	const groups = new Map<string, { ids: Set<string>; hasHidden: boolean }>();
	const collect = (type: NamedType): string => {
		const name = spelling(type);
		let group = groups.get(name);
		if (group === undefined) { group = { ids: new Set(), hasHidden: false }; groups.set(name, group); }
		group.ids.add(type.definitionId);
		group.hasHidden ||= hiddenBinding(type) !== undefined;
		return name;
	};
	const render = (id: TypeId, names: (type: NamedType) => string): string => displayTypeNode(arena.get(id), child => render(child, names), names);
	const pair = [render(actual, collect), render(expected, collect)] as const;
	if (![...groups.values()].some(group => group.hasHidden)) return [arena.display(actual), arena.display(expected)];
	if (![...groups.values()].some(group => group.hasHidden && group.ids.size > 1)) return pair;
	// Distinguish different declarations without printing identity hashes or
	// file paths. Number definitions locally in actual/expected traversal order.
	const qualify = (type: NamedType): string => {
		const name = spelling(type);
		const group = groups.get(name)!;
		return !group.hasHidden || group.ids.size < 2 ? name : `${name} (definition ${[...group.ids].indexOf(type.definitionId) + 1})`;
	};
	return [render(actual, qualify), render(expected, qualify)];
}
