// File-level screening signals. These never see an omission check.
import assert from 'node:assert/strict';
import { posix } from 'node:path';

const differs = (left, right) => JSON.stringify(left) !== JSON.stringify(right);
export const changed = pair => pair.edits.map(([path]) => path);

export function changedApi(pair, old, proposed) {
	const map = snapshot => new Map(snapshot.modules.map(row => ['src/' + row.path, row.declarations]));
	const before = map(old);
	const after = map(proposed);
	return changed(pair).filter(path => differs(before.get(path) ?? [], after.get(path) ?? []));
}

export async function lexical(pair, before, after) {
	const { parseSource, lex } = await import('@virune/compiler/experimental');
	const paths = new Set(changed(pair));
	const imports = new Set();
	const tokens = new Set();

	function inspect(files, path) {
		if (!files.has(path)) return { declarations: [], counts: new Map(), links: new Set() };
		const text = files.get(path);
		const parsed = parseSource({ id: 1, path, text });
		assert(parsed.ast && !parsed.diagnostics.some(item => item.severity === 'error'));
		const links = new Set();
		const declarations = parsed.ast.imports.map(item => {
			// A textual file pair on the flat corpus, not a resolved binding.
			if (item.sourceKind === 'virune' && item.source.startsWith('.')) {
				const target = posix.join(posix.dirname(path), item.source);
				if (target !== path && paths.has(target)) {
					for (const binding of item.items) links.add(target + '#' + binding.local);
				}
			}
			return JSON.stringify([
				item.source, item.sourceKind, item.typeOnly, item.public, item.internal === true,
				item.defaultImport ?? null, item.namespaceImport ?? null,
				item.items.map(binding => [binding.imported, binding.local]),
			]);
		}).sort();
		const counts = new Map();
		for (const token of lex(text).tokens) {
			if (token.tokenType.name === 'Identifier') counts.set(token.image, (counts.get(token.image) ?? 0) + 1);
		}
		return { declarations, counts, links };
	}

	for (const path of paths) {
		const a = inspect(before, path);
		const b = inspect(after, path);
		if (differs(a.declarations, b.declarations)) imports.add(path);
		for (const link of new Set([...a.links, ...b.links])) {
			const [target, local] = link.split('#');
			if ((a.counts.get(local) ?? 0) !== (b.counts.get(local) ?? 0)) {
				tokens.add(path);
				tokens.add(target);
			}
		}
	}
	return { imports: [...imports].sort(), tokens: [...tokens].sort() };
}

// The existing probe reports target-set changes only for common callers.
// Count each file once. A missing signal never asserts an absence of impact.
export function linked(pair, probe) {
	const paths = new Set(changed(pair));
	const hits = new Set();
	for (const item of probe.observedDirectTargetChanges) {
		const [caller] = item.caller.split('#');
		if (!paths.has(caller)) continue;
		for (const key of [...item.added, ...item.removed]) {
			const [target] = key.split('#');
			if (target !== caller && paths.has(target)) {
				hits.add(caller);
				hits.add(target);
			}
		}
	}
	return [...hits].sort();
}
