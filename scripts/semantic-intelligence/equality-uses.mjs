// Direct clients of explicitly derived Eq in a fresh checked project.
// No assumptions about Hash, collection operations or runtime equality.
import { isAbsolute, relative, sep } from 'node:path';
import { TypeOperations } from '../../packages/compiler/dist/src/checker/type-operations.js';
import { walkAst } from '../../packages/language-server/dist/src/analysis/ast.js';

function location(path, span) {
	return { path, start: span.start.offset, end: span.end.offset + 1, line: span.start.line };
}

export function equalityUses(project) {
	if (project.diagnostics.some(d => d.severity === 'error') || !project.modules.length) {
		throw new Error('Expected a valid checked project');
	}
	const providers = new Map();
	const unknown = [];
	const modules = project.modules.map(({ source, ast, semantic }) => {
		const path = relative(project.root, source.path).split(sep).join('/');
		if (isAbsolute(path) || path === '..' || path.startsWith('../') || !ast || !semantic) {
			throw new Error('Expected a local checked module');
		}
		return { path, ast, semantic, owners: [] };
	}).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

	for (const { path, ast, semantic, owners } of modules) {
		for (const d of ast.declarations) {
			if (!d.derives?.includes('Eq')) continue;
			const id = semantic.namedTypes.get(d.name);
			const type = id === undefined ? undefined : semantic.arena.get(id);
			if (type?.kind !== 'named' || !type.derives?.has('Eq')
				|| !type.definitionId || providers.has(type.definitionId)) {
				throw new Error('Missing or ambiguous equality provider');
			}
			const site = { ...location(path, d.span), name: d.name };
			providers.set(type.definitionId, { ...site, uses: [] });
			owners.push({ id, type, site });
		}
	}

	for (const { path, ast, semantic, owners } of modules) {
		const operations = new TypeOperations(semantic);
		function observe(id, site, owner) {
			if (id === undefined) {
				unknown.push({ ...site, reason: 'missing-type' });
				return;
			}
			// Reuse the checker's own relation. The recursion set is local
			// to one operand or component. A visit alone cannot establish
			// that a future edit will change the result of the check.
			const seen = new Set();
			const valid = owner === undefined
				? operations.supportsEq(id, seen) : operations.supportsDerivedEq(id, owner, seen);
			if (!valid || (id !== owner && !seen.has(id))) {
				unknown.push({ ...site, reason: 'unconfirmed-check' });
				return;
			}
			const linked = new Set();
			for (const visited of seen) {
				const type = semantic.arena.get(visited);
				if (type.kind !== 'named' || !type.derives?.has('Eq')) continue;
				const key = type.definitionId;
				if (linked.has(key) || key.startsWith('std:')) continue;
				linked.add(key);
				const provider = providers.get(key);
				if (provider) provider.uses.push({ ...site, outer: visited === id });
				else unknown.push({ ...site, reason: 'missing-provider' });
			}
		}

		for (const { type, id, site } of owners) {
			if (type.fields) {
				for (const [field, member] of type.fields) observe(member, { ...site, field }, id);
			} else if (type.variants) {
				for (const [variant, slots] of type.variants) {
					slots.forEach((member, slot) => observe(member, { ...site, variant, slot }, id));
				}
			} else unknown.push({ ...site, reason: 'missing-components' });
		}
		walkAst(ast, node => {
			if (node.kind !== 'BinaryExpression' || !['==', '!='].includes(node.operator)) return;
			observe(node.left.inferredTypeId, { ...location(path, node.span), operator: node.operator });
		});
	}
	return { providers, unknown };
}
