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
	const dependents = new Map<string, string[]>();
	const visited = new Set<string>();
	const finished: string[] = [];
	// Iterative postorder keeps long chains off the JavaScript call stack.
	const pending: (string | { finish: string })[] = [...declarations.keys()].reverse();
	while (pending.length > 0) {
		const item = pending.pop()!;
		if (typeof item !== 'string') {
			finished.push(item.finish);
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
				const users = dependents.get(name);
				if (users === undefined) dependents.set(name, [item]);
				else users.push(item);
			}
		}
		pending.push({ finish: item });
		for (let i = dependencies.length - 1; i >= 0; i--) pending.push(dependencies[i]!);
	}

	// Walk the reverse graph in decreasing finish order (Kosaraju). A
	// recursive component still needs all its external dependencies first.
	const components: TypeDeclaration[][] = [];
	const componentOf = new Map<string, TypeDeclaration[]>();
	while (finished.length > 0) {
		const root = finished.pop()!;
		if (componentOf.has(root)) continue;
		const component: TypeDeclaration[] = [];
		components.push(component);
		const work = [root];
		while (work.length > 0) {
			const name = work.pop()!;
			if (componentOf.has(name)) continue;
			componentOf.set(name, component);
			for (const user of dependents.get(name) ?? []) work.push(user);
		}
	}
	// Preserve the original order inside each cycle.
	for (const [name, declaration] of declarations) componentOf.get(name)!.push(declaration);
	return components.reverse().flat();
}
