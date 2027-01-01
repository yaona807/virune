// Which records participate in a direct JSON conversion? Restrict the
// experiment to named function declarations in fresh checked modules.
// A type path does not imply execution, propagation of field attributes,
// or compatibility with any external client.
import { relative, isAbsolute, sep } from 'node:path';
import { TypeOperations } from '../../packages/compiler/dist/src/checker/type-operations.js';
import { lowerToHir } from '../../packages/compiler/dist/src/hir/lower.js';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';

function trace(operations, arena, root) {
	const records = new Map();
	const gaps = new Set();
	const pending = new Map();
	function inspect(id, via, edges) {
		// Let the checker walk aliases, wrappers and containers. A successful
		// check stops at derived aggregates. Open their checked fields and
		// variant payloads in turn, without performing any type substitution.
		const seen = new Set();
		if (!operations.supportsJson(id, seen) || !seen.has(id)) {
			gaps.add('unconfirmed-type');
			return;
		}
		for (const member of seen) {
			const type = arena.get(member);
			if (type.kind === 'primitive' && type.name === 'Unknown') gaps.add('opaque-value');
			if (type.kind !== 'named' || !['record', 'enum'].includes(type.declarationKind)) continue;
			if (!type.definitionId) {
				gaps.add('missing-identity');
				continue;
			}
			edges?.add(member);
			if (!pending.has(member)) pending.set(member, { type, via, edges: new Set() });
		}
	}
	inspect(root, []);
	// Visit each module-local instance once. Retain the first shortest
	// sequence of aggregate members for each nominal record at this site.
	for (const { type, via, edges } of pending.values()) {
		const owner = type.definitionId;
		if (type.declarationKind === 'record') {
			if (!owner.startsWith('std:') && !records.has(owner)) records.set(owner, via);
			if (!type.fields) {
				gaps.add('missing-fields');
				continue;
			}
			for (const [field, id] of type.fields) inspect(id, [...via, { owner, field }], edges);
		} else if (type.variants) {
			for (const [variant, slots] of type.variants) {
				slots.forEach((id, slot) => inspect(id, [...via, { owner, variant, slot }], edges));
			}
		} else gaps.add('missing-variants');
	}

	// A shared child is not necessarily a cycle. Recursive descriptors can
	// contain an unknown tail even if a nominal identity was already seen.
	const incoming = new Map([...pending.keys()].map(id => [id, 0]));
	for (const { edges } of pending.values()) {
		for (const id of edges) incoming.set(id, incoming.get(id) + 1);
	}
	const ready = new Set([...pending.keys()].filter(id => !incoming.get(id)));
	for (const id of ready) {
		for (const next of pending.get(id).edges) {
			incoming.set(next, incoming.get(next) - 1);
			if (!incoming.get(next)) ready.add(next);
		}
	}
	if (ready.size !== pending.size) gaps.add('recursive-shape');
	return { records: [...records].map(([definition, via]) => ({ definition, via })), unknown: [...gaps].sort() };
}

export function jsonRecords(project) {
	if (!project.modules.length || project.diagnostics.some(d => d.severity === 'error')) {
		throw new Error('Expected a valid checked project');
	}
	const sites = [];
	for (const { source, ast, semantic } of project.modules) {
		const path = relative(project.root, source.path).split(sep).join('/');
		if (!ast || !semantic || isAbsolute(path) || path === '..' || path.startsWith('../')) {
			throw new Error('Expected a local checked module');
		}
		const hir = lowerToHir(ast, semantic);
		const operations = new TypeOperations(semantic);
		for (const fn of hir.module.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			walkAst({ ...hir.module, imports: [], declarations: [fn] }, node => {
				if (node.kind !== 'CallExpression' || node.callee.kind !== 'FieldExpression') return;
				const { target, field, span } = node.callee;
				if (target.kind !== 'IdentifierExpression' || target.name !== 'Json'
					|| (field !== 'encode' && field !== 'decode')) return;
				const site = { path, fn: fn.name, operation: field, line: span.start.line,
					start: span.start.offset, end: span.end.offset + 1 };
				const symbol = semantic.symbols.get(hir.symbolReferences.get(target.id));
				if (symbol?.kind !== 'builtin' || symbol.name !== 'Json' || node.arguments.length !== 1) {
					sites.push({ ...site, records: [], unknown: ['unconfirmed-builtin'] });
					return;
				}
				const { arena } = semantic;
				const resultId = hir.nodeTypes.get(node.id);
				const result = resultId === undefined ? undefined : arena.get(resultId);
				const root = field === 'encode' ? hir.nodeTypes.get(node.arguments[0].id)
					: result?.kind === 'result' ? result.value : undefined;
				const observation = root === undefined ? { records: [], unknown: ['missing-target'] }
					: trace(operations, arena, root);
				sites.push({ ...site, ...observation });
			});
		}
	}
	return sites.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.start - b.start);
}
