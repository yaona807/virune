import type { TypeId } from '../source.js';
import type { Type, TypeArena } from './types.js';

type NamedType = Extract<Type, { readonly kind: 'named' }>;
export interface SignatureDisplayBinding { readonly definitionId: string; readonly displayName: string; }

type DisplayPart = string | TypeId;

function commaSeparated(items: readonly TypeId[]): DisplayPart[] {
	const parts: DisplayPart[] = [];
	for (const item of items) {
		if (parts.length > 0) parts.push(', ');
		parts.push(item);
	}
	return parts;
}

function displayParts(type: Type, displayNamed: (type: NamedType) => string): DisplayPart[] {
	switch (type.kind) {
		case 'primitive': return [type.name === 'InvalidType' ? '<invalid>' : type.name];
		case 'named': { const name = displayNamed(type); return type.arguments.length === 0 ? [name] : [name, '<', ...commaSeparated(type.arguments), '>']; }
		case 'function': return ['fn(', ...commaSeparated(type.parameters), ') -> ', type.result, ...(type.effects.length === 0 ? [] : [` uses ${type.effects.join(', ')}`])];
		case 'list': return ['List<', type.element, '>'];
		case 'map': return ['Map<', type.key, ', ', type.value, '>'];
		case 'set': return ['Set<', type.element, '>'];
		case 'tuple': return ['(', ...commaSeparated(type.items), ')'];
		case 'option': return ['Option<', type.value, '>'];
		case 'result': return ['Result<', type.value, ', ', type.error, '>'];
		case 'future': return ['Future<', type.value, '>'];
		case 'typeVariable': return [type.name];
		case 'foreign': return [`js ${type.snapshot.display}`];
	}
}

// Keep the recursion policy of the caller, including TypeArena.display overrides.
export function displayTypeNode(type: Type, display: (id: TypeId) => string, displayNamed: (type: NamedType) => string = item => item.name): string {
	return displayParts(type, displayNamed).map(part => typeof part === 'string' ? part : display(part)).join('');
}

// Canonical display is a depth-first token walk, not recursive string assembly.
export function displayTypeGraph(arena: TypeArena, root: TypeId, displayNamed: (type: NamedType) => string = item => item.name): string {
	const pending: (DisplayPart | { readonly exit: TypeId })[] = [root];
	const output: string[] = [];
	const active = new Set<TypeId>();
	while (pending.length > 0) {
		const part = pending.pop()!;
		if (typeof part === 'string') output.push(part);
		else if (typeof part === 'object') active.delete(part.exit);
		else {
			if (active.has(part)) throw new RangeError('Cyclic structural type display');
			active.add(part);
			pending.push({ exit: part });
			const children = displayParts(arena.get(part), displayNamed);
			for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]!);
		}
	}
	return output.join('');
}

// Render an entire diagnostic using the same projection decision for every type.
function displaySignature<T>(arena: TypeArena, hidden: ReadonlyMap<string, SignatureDisplayBinding>, renderDiagnostic: (display: (id: TypeId) => string) => T): T {
	if (hidden.size === 0) return renderDiagnostic(id => arena.display(id));
	let projected = false;
	const spelling = (type: NamedType): string => {
		const binding = hidden.get(type.name);
		if (binding === undefined || binding.definitionId !== type.definitionId) return type.name;
		projected = true;
		return binding.displayName;
	};
	const render = (id: TypeId): string => displayTypeGraph(arena, id, spelling);
	const diagnostic = renderDiagnostic(render);
	// Preserve source spelling parity even when different definitions share a name.
	// This projection affects diagnostic text only, never nominal identity.
	return projected ? diagnostic : renderDiagnostic(id => arena.display(id));
}

export function displaySignatureType(arena: TypeArena, type: TypeId, hidden: ReadonlyMap<string, SignatureDisplayBinding>): string {
	return displaySignature(arena, hidden, display => display(type));
}

export function displaySignatureMismatch(arena: TypeArena, actual: TypeId, expected: TypeId, hidden: ReadonlyMap<string, SignatureDisplayBinding>): readonly [string, string] {
	return displaySignature(arena, hidden, display => [display(actual), display(expected)] as const);
}
