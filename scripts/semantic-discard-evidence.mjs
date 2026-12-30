// Opt-in side table for the experimental discard dimension. A trusted
// controller supplies two fresh in-process checks with the same analyzer.
// A v1 yes/no discard observation alone cannot express a change of operand.
import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';
import { TypeOperations } from '../packages/compiler/dist/src/checker/type-operations.js';
import { DiagnosticBag } from '../packages/compiler/dist/src/diagnostics/diagnostic.js';
import { syntaxStartOf } from '../packages/compiler/dist/src/syntax/syntax-metadata.js';

function operand(node, arena, operations) {
	const id = node.expression.inferredTypeId;
	const type = arena.get(id);
	if (!Number.isSafeInteger(id) || (type.kind === 'primitive' && type.name === 'InvalidType')) {
		return { typeKind: null, checkedMustUse: 'unknown', reason: 'missing-checked-operand' };
	}
	if (type.kind === 'foreign' && type.snapshot.mustUse === undefined) {
		return { typeKind: type.kind, checkedMustUse: 'unknown', reason: 'missing-foreign-annotation' };
	}
	return { typeKind: type.kind, checkedMustUse: operations.isMustUse(id) ? 'yes' : 'no' };
}

function sitesFor(body, source, arena, operations) {
	const sites = [];
	const stack = [{ node: body, nested: false }];
	const seen = new Set();
	while (stack.length) {
		const { node, nested } = stack.pop();
		if (!node || typeof node !== 'object' || seen.has(node)) continue;
		seen.add(node);
		if (node.kind === 'DiscardStatement') {
			const startOffset = syntaxStartOf(node);
			const endOffset = startOffset + 'discard'.length;
			if (!Number.isSafeInteger(startOffset) || startOffset < 0 || node.span.fileId !== source.id
				|| source.text.slice(startOffset, endOffset) !== 'discard') {
				throw new Error('Missing checked discard keyword anchor');
			}
			sites.push({ startOffset, endOffset, nestedInLambda: nested, ...operand(node, arena, operations) });
		}
		for (const [key, child] of Object.entries(node)) {
			if (key !== 'span' && typeof child === 'object') {
				stack.push({ node: child, nested: nested || node.kind === 'LambdaExpression' });
			}
		}
	}
	sites.sort((a, b) => a.startOffset - b.startOffset);
	if (new Set(sites.map(item => item.startOffset)).size !== sites.length) throw new Error('Ambiguous discard site');
	return sites;
}

function observe(project) {
	if (!project.modules.length || project.stats.checkedModules !== project.modules.length
		|| project.stats.reusedParsedModules !== 0 || project.stats.reusedCheckedModules !== 0
		|| project.diagnostics.some(d => d.severity === 'error')) {
		throw new Error('Expected a fresh successful project check');
	}
	const functions = new Map();
	const sources = new Map();
	for (const { ast, semantic, source } of project.modules) {
		const path = relative(project.root, source.path).split(sep).join('/');
		if (!ast || !semantic || !path || path === '..' || path.startsWith('../') || isAbsolute(path)
			|| path.includes('\\') || !path.isWellFormed() || sources.has(path) || !source.text.isWellFormed()) {
			throw new Error('Expected unique checked project sources');
		}
		sources.set(path, createHash('sha256').update(source.text).digest('hex'));
		const operations = new TypeOperations({ arena: semantic.arena, diagnostics: new DiagnosticBag() });
		for (const fn of ast.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			const key = path + '#' + fn.name;
			const symbol = semantic.symbols.get(fn.symbolId);
			if (functions.has(key) || symbol?.kind !== 'function' || symbol.span !== fn.span || symbol.name !== fn.name) {
				throw new Error('Missing or ambiguous checked function');
			}
			const sites = sitesFor(fn.body, source, semantic.arena, operations);
			functions.set(key, {
				required: sites.filter(site => site.checkedMustUse === 'yes').length,
				unknown: sites.filter(site => site.checkedMustUse === 'unknown').length,
				sites,
			});
		}
	}
	return { functions, sources: [...sources.keys()].sort().map(path => ({ path, sha256: sources.get(path) })) };
}

// Compare counts, not identities of individual sites. The site ranges refer
// to the exact keyword (half-open UTF-16) in the respective source. No match
// by ordinal or offset across edits. One-sided membership stays unpaired.
export function compareExperimentalDiscardCounts(base, head) {
	const { languageVersion, target, platform } = base.config;
	if (typeof platform !== 'string' || platform !== head.config.platform
		|| languageVersion !== head.config.languageVersion || target !== head.config.target) {
		throw new Error('Incompatible discard analysis profiles');
	}
	const left = observe(base);
	const right = observe(head);
	const keys = new Set([...left.functions.keys(), ...right.functions.keys()]);
	const rows = [...keys].sort().map(key => {
		const before = left.functions.get(key) ?? null;
		const after = right.functions.get(key) ?? null;
		const change = !before || !after ? 'unpaired'
			: after.required > before.required + before.unknown ? 'increase'
			: before.required > after.required + after.unknown ? 'decrease'
			: before.unknown || after.unknown ? 'unknown' : 'same-count';
		return { key, before, after, change };
	});
	return {
		experimental: true, languageVersion, platform, target,
		scope: 'Partial. Explicit discard keywords in checked named functions, including nested lambdas and untaken branches. '
			+ 'Must-use is the checker predicate at the checked operand type. '
			+ 'Counts cannot establish execution, correct handling or behavior. No statement matching across revisions.',
		baseSources: left.sources, headSources: right.sources, rows,
	};
}
