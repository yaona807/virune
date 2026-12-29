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
	const visited = new Set<string>();
	const ordered = new Set<string>();
	// Iterative postorder keeps long chains off the JavaScript call stack.
	const pending: (string | { name: string; dependencies: string[] })[] = [...declarations.keys()].reverse();
	while (pending.length > 0) {
		const item = pending.pop()!;
		if (typeof item !== 'string') {
			if (item.dependencies.every(name => ordered.has(name))) ordered.add(item.name);
			continue;
		}
		if (visited.has(item)) continue;
		visited.add(item);
		const dependencies: string[] = [];
		for (const name of referencedTypeNames(declarations.get(item)!, bindings)) {
			const target = declarations.get(name);
			if (target?.kind === 'TypeAliasDeclaration'
				|| ((target?.kind === 'RecordDeclaration' || target?.kind === 'EnumDeclaration') && target.typeParameters.length > 0)) {
				dependencies.push(name);
			}
		}
		pending.push({ name: item, dependencies });
		for (let i = dependencies.length - 1; i >= 0; i--) pending.push(dependencies[i]!);
	}
	// Keep recursive components and their dependents in their original slots.
	// Ordering a declaration never provides a proof about a cyclic reference.
	const names = ordered.values();
	return [...declarations].map(([name, declaration]) => ordered.has(name) ? declarations.get(names.next().value!)! : declaration);
}
