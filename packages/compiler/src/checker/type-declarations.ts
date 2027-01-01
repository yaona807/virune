import type * as A from '../ast/nodes.js';

export type TypeDeclaration = A.RecordDeclaration | A.EnumDeclaration | A.NewtypeDeclaration | A.TypeAliasDeclaration;

export function referencedTypeNames(
	declaration: A.Declaration,
	bindings?: ReadonlyMap<number, string | null>,
): ReadonlySet<string> {
	const result = new Set<string>();
	const addReference = (reference: A.TypeReferenceNode, typeParameters: ReadonlySet<string>): void => {
		if (reference.functionType !== undefined) {
			for (const parameter of reference.functionType.parameters) addReference(parameter, typeParameters);
			addReference(reference.functionType.result, typeParameters);
			return;
		}
		// A cloned signature may bind a spelling to a declaration even if a
		// type parameter has the same local name. A missing owner stays missing.
		const binding = bindings?.get(reference.id);
		if (binding === null) return;
		if (binding !== undefined) result.add(binding);
		else if (reference.name !== '$Tuple' && !typeParameters.has(reference.name)) result.add(reference.name);
		for (const argument of reference.arguments) addReference(argument, typeParameters);
	};
	if (declaration.kind === 'FunctionDeclaration') {
		const parameters = new Set(declaration.typeParameters.map(item => item.name));
		for (const parameter of declaration.parameters) addReference(parameter.type, parameters);
		if (declaration.returnType !== undefined) addReference(declaration.returnType, parameters);
	} else if (declaration.kind === 'ComponentDeclaration') {
		for (const parameter of declaration.parameters) addReference(parameter.type, new Set());
	} else if (declaration.kind === 'RecordDeclaration') {
		const parameters = new Set(declaration.typeParameters.map(item => item.name));
		for (const field of declaration.fields) addReference(field.type, parameters);
	} else if (declaration.kind === 'EnumDeclaration') {
		const parameters = new Set(declaration.typeParameters.map(item => item.name));
		for (const variant of declaration.variants) for (const value of variant.values) addReference(value, parameters);
	} else if (declaration.kind === 'TypeAliasDeclaration') {
		// Alias targets resolve in module scope, just as in finalizeType.
		addReference(declaration.target, new Set());
	} else if (declaration.kind === 'NewtypeDeclaration') addReference(declaration.underlying, new Set());
	else if (declaration.kind === 'TopLevelLetDeclaration' && declaration.annotation !== undefined) addReference(declaration.annotation, new Set());
	return result;
}

/**
 * All nominal identities have already been registered. A bare nominal reference
 * can use that identity immediately. An alias needs its target, and an applied
 * record or enum copies the declaration's members during substitution.
 */
export function typesInDependencyOrder(
	declarations: ReadonlyMap<string, TypeDeclaration>,
	bindings?: ReadonlyMap<number, string | null>,
): readonly TypeDeclaration[] {
	const dependencies = new Map<string, string[]>();
	const dependents = new Map<string, string[]>([...declarations.keys()].map(name => [name, []]));
	for (const [name, declaration] of declarations) {
		const edges: string[] = [];
		for (const reference of referencedTypeNames(declaration, bindings)) {
			const target = declarations.get(reference);
			if (target?.kind === 'TypeAliasDeclaration'
				|| ((target?.kind === 'RecordDeclaration' || target?.kind === 'EnumDeclaration') && target.typeParameters.length > 0)) {
				edges.push(reference);
				dependents.get(reference)!.push(name);
			}
		}
		dependencies.set(name, edges);
	}

	// Iterative Kosaraju: a recursive component may still depend on a
	// different component. Finalize that dependency first, while keeping
	// members of the recursive component in their original declaration order.
	const visited = new Set<string>();
	const finished: string[] = [];
	const pending: (string | { name: string })[] = [...declarations.keys()].reverse();
	while (pending.length > 0) {
		const item = pending.pop()!;
		if (typeof item !== 'string') {
			finished.push(item.name);
			continue;
		}
		if (visited.has(item)) continue;
		visited.add(item);
		pending.push({ name: item });
		const edges = dependencies.get(item)!;
		for (let i = edges.length - 1; i >= 0; i--) pending.push(edges[i]!);
	}
	const componentOf = new Map<string, number>();
	const components: TypeDeclaration[][] = [];
	for (let i = finished.length - 1; i >= 0; i--) {
		const root = finished[i]!;
		if (componentOf.has(root)) continue;
		const component = components.length;
		components.push([]);
		const pending = [root];
		componentOf.set(root, component);
		while (pending.length > 0) {
			for (const name of dependents.get(pending.pop()!)!) {
				if (componentOf.has(name)) continue;
				componentOf.set(name, component);
				pending.push(name);
			}
		}
	}
	for (const [name, declaration] of declarations) components[componentOf.get(name)!]!.push(declaration);
	// The reverse-graph pass finds dependent components before their dependencies.
	// Reversing the component order does not resolve any edge within a cycle.
	return components.reverse().flat();
}
