import type * as A from '../ast/nodes.js';
import { Scope, type SymbolInfo } from '../binder/symbols.js';
import type { SemanticModel } from '../checker/checker.js';
import type { FileId, SourceFile } from '../source.js';
import type { BuiltModule, ParsedModule } from './project.js';

// Rechecking a reused parse produces a new annotated tree. A parameter
// binding can move when a dependency adds a variant, even with identical
// provider text. Give each checked tree an identity without retaining it.
interface CheckedOrigin { readonly source: SourceFile; }
const checkedOrigins = new WeakMap<A.ModuleNode, CheckedOrigin>();

export class ImportOrigins {
	readonly sources = new Map<FileId, CheckedOrigin>();
	readonly #checked = new Map<A.Declaration, A.Declaration>();

	record(parsed: ParsedModule, built: BuiltModule): void {
		const ast = built.ast;
		if (!ast || !parsed.ast) return;
		let origin = checkedOrigins.get(ast);
		if (!origin) {
			origin = { source: built.source };
			checkedOrigins.set(ast, origin);
		}
		this.sources.set(built.source.id, origin);
		if (ast === parsed.ast) return;
		// Interfaces refer to the parse. syntaxForRecheck preserves
		// declaration order, node IDs and kinds.
		for (const [i, declaration] of parsed.ast.declarations.entries()) {
			this.#checked.set(declaration, ast.declarations[i]!);
		}
	}

	current<T extends A.Declaration>(declaration: T): T {
		return (this.#checked.get(declaration) ?? declaration) as T;
	}
}

interface ImportedSignatures {
	readonly declarations: readonly A.Declaration[];
	readonly sources: ReadonlyMap<FileId, CheckedOrigin>;
}

const signatures = new WeakMap<SemanticModel, ImportedSignatures>();

// An interface hash deliberately ignores trivia, documentation and body spans.
// Remember the exact sources of the imported clones, including origins behind
// re-exports. A failed build can have advanced just some of the cache entries.
export function rememberImports(semantic: SemanticModel, declarations: readonly A.Declaration[], sources: ReadonlyMap<FileId, CheckedOrigin>): void {
	// Even a module without imports needs evidence that it was checked here.
	const origins = new Map<FileId, CheckedOrigin>();
	for (const { span: { fileId } } of declarations) {
		const origin = sources.get(fileId);
		if (!origin) return;
		origins.set(fileId, origin);
	}
	signatures.set(semantic, { declarations, sources: origins });
}

type CloneImports = (initialId: number, paths?: ReadonlySet<string>) => readonly A.Declaration[] | undefined;

function currentDeclarations(previous: ImportedSignatures, moved: ReadonlySet<FileId>, clone: CloneImports): readonly A.Declaration[] | undefined {
	const all = previous.declarations;
	// Most body edits affect a single direct import. Share untouched clones
	// when the same import subset still owns the exact same synthetic IDs.
	const affected = all.filter(d => moved.has(d.span.fileId));
	if (affected.length > 0 && affected.length < all.length) {
		const paths = new Set([...moved].map(id => previous.sources.get(id)!.source.path));
		const replacements = clone(affected[0]!.id, paths);
		if (replacements?.length === affected.length && replacements.every((d, i) =>
			d.id === affected[i]!.id && d.span.fileId === affected[i]!.span.fileId)) {
			let i = 0;
			return all.map(d => moved.has(d.span.fileId) ? replacements[i++]! : d);
		}
	}
	// Re-exports, shared hidden dependencies and interleaved imports may
	// need the full import context. This still retains the checked arena.
	return clone(all[0]!.id);
}

// Refresh only the synthetic declarations visible through the importer's symbol
// table. Reuse its arena and checked type IDs. Never edit a previous snapshot.
export function refreshImports(
	built: BuiltModule, sources: ReadonlyMap<FileId, CheckedOrigin>, unchanged: ReadonlySet<FileId>,
	clone: CloneImports,
): BuiltModule | undefined {
	const semantic = built.semantic;
	if (semantic === undefined) return built;
	const previous = signatures.get(semantic);
	if (previous === undefined) return undefined;
	let moved: Set<FileId> | undefined;
	for (const [id, origin] of previous.sources) {
		const current = sources.get(id);
		if (current === origin) continue;
		// A supposedly unchanged file from a different revision means this
		// importer did not observe the last update. Re-check from scratch.
		if (!current || (unchanged.has(id) && current.source !== origin.source)) return undefined;
		(moved ??= new Set()).add(id);
	}
	if (!moved) return built;

	const declarations = currentDeclarations(previous, moved, clone);
	if (declarations === undefined || declarations.length !== previous.declarations.length) return undefined;
	const symbols = new Map(semantic.symbols);
	for (const [index, declaration] of declarations.entries()) {
		const old = previous.declarations[index]!;
		if (declaration === old) continue;
		if (old.kind === 'ExternDeclaration' || old.kind === 'TestDeclaration' || old.kind !== declaration.kind) return undefined;
		if (old.id !== declaration.id || old.span.fileId !== declaration.span.fileId
			|| old.symbolId === undefined || old.name !== declaration.name) return undefined;
		const symbol = symbols.get(old.symbolId);
		if (symbol?.declaration !== old || !copyResolvedTypes(old, declaration)) return undefined;
		declaration.symbolId = symbol.id;
		symbols.set(symbol.id, { ...symbol, span: declaration.span, declaration });
		if (old.kind === 'EnumDeclaration' && declaration.kind === 'EnumDeclaration') {
			if (old.variants.length !== declaration.variants.length) return undefined;
			for (const [i, variant] of declaration.variants.entries()) {
				const prior: A.EnumVariantNode | undefined = old.variants[i];
				if (prior?.name !== variant.name) return undefined;
				// Hidden enum dependencies have no variant bindings in this scope.
				const binding: SymbolInfo | undefined = prior.symbolId === undefined ? undefined : symbols.get(prior.symbolId);
				if (binding?.declaration !== old || binding.kind !== 'variant' || binding.name !== prior.name) continue;
				variant.symbolId = binding.id;
				symbols.set(binding.id, { ...binding, span: variant.span, declaration });
			}
		}
	}

	const globalScope = new Scope(semantic.globalScope.parent);
	for (const symbol of semantic.globalScope.values()) globalScope.defineAllowParent(symbols.get(symbol.id)!);
	const updated = { ...semantic, globalScope, symbols };
	rememberImports(updated, declarations, sources);
	return { ...built, semantic: updated };
}

function references(declaration: A.Declaration): A.TypeReferenceNode[] {
	const result: A.TypeReferenceNode[] = [];
	const add = (node: A.TypeReferenceNode): void => {
		result.push(node);
		node.arguments.forEach(add);
		if (node.functionType !== undefined) {
			node.functionType.parameters.forEach(add);
			add(node.functionType.result);
		}
	};
	switch (declaration.kind) {
		case 'FunctionDeclaration':
		case 'ComponentDeclaration':
			for (const parameter of declaration.parameters) add(parameter.type);
			if (declaration.kind === 'FunctionDeclaration' && declaration.returnType !== undefined) add(declaration.returnType);
			break;
		case 'RecordDeclaration': for (const field of declaration.fields) add(field.type); break;
		case 'EnumDeclaration': for (const variant of declaration.variants) variant.values.forEach(add); break;
		case 'NewtypeDeclaration': add(declaration.underlying); break;
		case 'TypeAliasDeclaration': add(declaration.target); break;
		case 'TopLevelLetDeclaration': if (declaration.annotation !== undefined) add(declaration.annotation); break;
	}
	return result;
}

function copyResolvedTypes(old: A.Declaration, declaration: A.Declaration): boolean {
	const before = references(old);
	const after = references(declaration);
	if (before.length !== after.length) return false;
	for (const [i, reference] of after.entries()) {
		const original = before[i]!;
		if (reference.id !== original.id || reference.name !== original.name
			|| reference.optional !== original.optional || reference.arguments.length !== original.arguments.length
			|| reference.functionType?.async !== original.functionType?.async
			|| reference.functionType?.parameters.length !== original.functionType?.parameters.length) return false;
		if (original.resolvedTypeId !== undefined) reference.resolvedTypeId = original.resolvedTypeId;
	}
	return true;
}
