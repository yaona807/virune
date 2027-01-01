// Opt-in evidence on one controller-selected Virune module in a fresh,
// unmodified buildProject result. No filesystem reads or module resolver.
import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';

const classes = new Map([
	['FunctionDeclaration', 'function'], ['TopLevelLetDeclaration', 'variable'],
	['EnumDeclaration', 'type'], ['RecordDeclaration', 'type'],
	['NewtypeDeclaration', 'type'], ['TypeAliasDeclaration', 'type'],
]);

function supported(path) {
	return typeof path === 'string' && !isAbsolute(path) && path.endsWith('.virune')
		&& path.split('/').every(part => /^[A-Za-z0-9_@][A-Za-z0-9_@.-]*$/u.test(part));
}

// Half-open UTF-16 compiler anchors. An import item can point at the
// original spelling. A declaration span need not include the whole header.
function anchor(source, span) {
	const start = span?.start?.offset;
	const last = span?.end?.offset;
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(last)
		|| start < 0 || start > last || last >= source.text.length) return null;
	return [start, last + 1];
}

/**
 * The caller selects a project-relative path and supplies input and model
 * identities separately. Compare (origin path, original name, kind, typeOnly)
 * only for known bindings at the same public name. Keep source hashes and
 * anchors separate. These rows do not establish package visibility, signature
 * compatibility, JS linkage, or the behavior of any particular client.
 */
export function observeExperimentalEntryExports(project, entry) {
	const incomplete = (reason, codes = []) => ({ scope: 'partial', status: 'incomplete', reason, codes });
	if (!supported(entry)) return incomplete('unsupported-entry-path');
	const errors = project.diagnostics.filter(item => item.severity === 'error');
	if (errors.length) return incomplete('project-errors', errors.map(item => item.code).sort());
	const { stats } = project;
	if (stats?.reusedParsedModules !== 0 || stats.reusedCheckedModules !== 0 || stats.reusedEmittedModules !== 0)
		return incomplete('fresh-build-required');

	const files = new Map();
	const folded = new Set();
	const owners = new Map();
	for (const module of project.modules) {
		const { source, ast, semantic } = module;
		if (!ast || !semantic) return incomplete('missing-checked-module');
		const path = relative(project.root, source.path).split(sep).join('/');
		if (!supported(path)) return incomplete('unsupported-source-path');
		if (folded.has(path.toLowerCase())) return incomplete('ambiguous-source-path');
		folded.add(path.toLowerCase());
		files.set(path, module);
		for (const declaration of ast.declarations) {
			if (!declaration.public || !classes.has(declaration.kind)) continue;
			// Cloned signatures retain the span object of their declaration.
			// IDs and source coordinates alone do not identify it across modules.
			const { span } = declaration;
			owners.set(span, owners.has(span) ? null : { path, declaration });
		}
	}
	const selected = files.get(entry);
	if (!selected) return incomplete('entry-not-checked');
	const { source, ast, semantic } = selected;
	const occurrences = new Map();
	for (const line of ast.imports) {
		for (const { local } of line.items)
			occurrences.set(local, (occurrences.get(local) ?? 0) + 1);
	}
	const bindings = new Map();
	for (const declaration of ast.declarations) {
		if (!declaration.public) continue;
		if (typeof declaration.name !== 'string') return incomplete('unnamed-public-declaration');
		if (bindings.has(declaration.name)) return incomplete('ambiguous-public-name');
		bindings.set(declaration.name, inspect(declaration.name, declaration, null));
	}
	for (const line of ast.imports) {
		if (!line.public) continue;
		if (line.sourceKind !== 'virune' || !line.items.length) return incomplete('unsupported-public-import');
		for (const item of line.items) {
			if (bindings.has(item.local)) return incomplete('ambiguous-public-name');
			const via = { imported: item.imported, declaredTypeOnly: line.typeOnly };
			bindings.set(item.local, inspect(item.local, item, via));
		}
	}
	return {
		scope: 'partial', status: 'observed', entry,
		checkedSources: [...files.keys()].sort().map(path =>
			[path, createHash('sha256').update(files.get(path).source.text).digest('hex')]),
		bindings: [...bindings.keys()].sort().map(name => bindings.get(name)),
	};

	function inspect(name, syntax, via) {
		const base = { name, site: anchor(source, syntax.span), via };
		const unknown = reason => ({ ...base, status: 'unknown', reason });
		if (!base.site) return unknown('missing-site');
		if (!via && !classes.has(syntax.kind)) return unknown('unsupported-declaration');
		// A private import can share a symbol with a public import. In that
		// case the local typeOnly bit can describe the first import instead.
		if (via && occurrences.get(name) !== 1) return unknown('repeated-local-import');
		const symbol = semantic.globalScope.lookupCurrent(name);
		if (!symbol || symbol.name !== name || semantic.symbols.get(symbol.id) !== symbol)
			return unknown('missing-symbol');
		const origin = owners.get(symbol.span);
		if (!origin) return unknown('no-unique-origin');
		const { path, declaration } = origin;
		const { kind } = declaration;
		if (classes.get(kind) !== symbol.kind || symbol.declaration?.kind !== kind
			|| symbol.declaration.span !== declaration.span || typeof symbol.typeOnly !== 'boolean'
			|| (!via && declaration !== syntax) || (via?.declaredTypeOnly && !symbol.typeOnly))
			return unknown('inconsistent-binding');
		if (via && symbol.kind === 'type' && symbol.declaration.definitionId !== 'project:' + path + '#' + declaration.name)
			return unknown('inconsistent-type-origin');
		const at = anchor(files.get(path).source, declaration.span);
		if (!at) return unknown('missing-definition-site');
		return {
			...base, status: 'known', typeOnly: symbol.typeOnly,
			origin: { path, name: declaration.name, kind, anchor: at },
		};
	}
}
