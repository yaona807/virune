// Evidence for one public source function, on fresh results from the same
// compiler. The existing checked call index supplies all named-source paths.
import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { indexCalls, queryCalls } from './semantic-intelligence/call-query.mjs';

function range(node) {
	return { start: node.span.start.offset, end: node.span.end.offset + 1 };
}

function visit(node, observe) {
	if (!node || typeof node !== 'object' || node.kind === 'LambdaExpression') return;
	observe(node);
	for (const [key, child] of Object.entries(node)) if (key !== 'span') visit(child, observe);
}

function byName(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

function siteKey({ caller, start, end }) {
	return JSON.stringify([caller, start, end]);
}

// A checked builtin name explains a gap. It does not resolve callbacks or
// runtime behavior. Preserve every unknown site, including unlabeled ones.
function builtinLabels(unknownCalls, bySite) {
	const labels = [...new Set(bySite.values())].sort();
	const indices = new Map(labels.map((label, i) => [label, i]));
	return {
		labels: labels.map(label => JSON.parse(label)),
		byUnknownCall: unknownCalls.map(site => indices.get(bySite.get(site)) ?? null),
	};
}

function externs(ast) {
	const result = new Map();
	for (const declaration of ast.declarations) {
		if (declaration.kind !== 'ExternDeclaration') continue;
		for (const fn of declaration.functions) {
			if (fn.symbolId === undefined || result.has(fn.symbolId)) throw new Error('Missing or ambiguous extern binding');
			result.set(fn.symbolId, { declaration, fn });
		}
	}
	return result;
}

// Retain one shortest predecessor per required function, even for diamonds
// and recursion. No enumeration of all possible paths through the program.
function witnesses(root, reached, observations) {
	const needed = new Set();
	for (const { caller } of observations) {
		let current = caller;
		while (current !== root && !needed.has(current)) {
			needed.add(current);
			current = reached.get(current).via;
		}
	}
	return [...needed].sort().map(id => reached.get(id));
}

export function observeExperimentalBoundaryRoutes(project, root) {
	if (project.stats.reusedCheckedModules !== 0) throw new Error('Boundary evidence requires a fresh project check');
	const calls = queryCalls(indexCalls(project), root, 'outgoing');
	const reached = new Map(calls.matches.filter(row => row.id !== root).map(row => [row.id, row]));
	const pending = new Map(calls.unknown.map(site => [siteKey(site), site]));
	if (pending.size !== calls.unknown.length) throw new Error('Ambiguous call anchor');
	const facts = [];
	const sources = [];
	const builtinBySite = new Map();
	let publicRoot = false;
	for (const { source, ast, semantic } of project.modules) {
		const path = relative(project.root, source.path).split(sep).join('/');
		if (!path || path.includes('\\')) throw new Error('Expected a project-relative source');
		sources.push([path, createHash('sha256').update(source.text).digest('hex')]);
		const external = externs(ast);
		for (const fn of ast.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			const caller = path + '#' + fn.name;
			if (caller !== root && !reached.has(caller)) continue;
			if (caller === root) publicRoot = fn.public;
			const hops = caller === root ? 0 : reached.get(caller).distance;
			visit(fn.body, node => {
				if (node.kind === 'DiscardStatement') {
					facts.push({ kind: 'discard', caller, hops, ...range(node.expression) });
					return;
				}
				const field = node.kind === 'FieldExpression';
				const identifier = field ? node.target : node;
				if (identifier.kind !== 'IdentifierExpression') return;
				// Join an actual call site in this caller to the checked local
				// binding. An extern mentioned as a value is not a direct call.
				const site = { caller, hops, ...range(node) };
				const key = siteKey(site);
				const pendingCall = pending.get(key);
				if (!pendingCall) return;
				const symbol = semantic.symbols.get(identifier.symbolId);
				if (pendingCall.reason === (field ? 'FieldExpression' : 'builtin') && symbol?.kind === 'builtin') {
					const type = semantic.arena.get(node.inferredTypeId);
					if (type.kind !== 'function') return;
					if (!field && symbol.name === 'panic') {
						facts.push({ kind: 'panic', ...site });
						pending.delete(key);
					} else {
						const name = field ? symbol.name + '.' + node.field : symbol.name;
						builtinBySite.set(pendingCall, JSON.stringify({ name, effects: [...type.effects].sort() }));
					}
					return;
				}
				if (field || pendingCall.reason !== 'extern' || symbol?.kind !== 'extern') return;
				const binding = external.get(symbol.id);
				const type = semantic.arena.get(symbol.typeId);
				if (!binding || symbol.span !== binding.fn.span || type.kind !== 'function' || type.effects.includes('*')) {
					pending.set(key, { ...pendingCall, reason: 'unresolved-extern-contract' });
					return;
				}
				facts.push({
					kind: 'extern', ...site, localName: symbol.name, implementation: 'opaque',
					declarationAnchor: range(binding.fn),
					contract: {
						module: path, specifier: binding.declaration.module, jsName: binding.fn.jsName,
						unsafe: binding.declaration.unsafe, async: binding.fn.async, effects: [...type.effects].sort(),
					},
				});
				pending.delete(key);
			});
		}
	}
	if (!publicRoot) throw new Error('Expected a checked public source function');
	const order = (a, b) => byName(a.caller, b.caller) || a.start - b.start || a.end - b.end || byName(a.kind, b.kind);
	const unknownCalls = [...pending.values()].sort(order);
	const { platform, target, languageVersion } = project.config;
	return {
		root, status: 'partial', profile: { platform, target, languageVersion },
		scope: 'Static named function paths and checked extern calls only. Branches can be untaken. '
			+ 'Lambda bodies, implicit failures, other roots and dynamic targets are outside the model. JavaScript bodies are opaque.',
		checkedSources: sources.sort(([a], [b]) => byName(a, b)),
		callCoverage: unknownCalls.length ? 'partial' : 'modeled',
		facts: facts.sort(order), unknownCalls,
		witnesses: witnesses(root, reached, [...facts, ...unknownCalls]),
		checkedBuiltins: builtinLabels(unknownCalls, builtinBySite),
	};
}

function contracts(observation) {
	const rows = new Map();
	for (const fact of observation.facts) {
		if (fact.kind !== 'extern') continue;
		const key = JSON.stringify(fact.contract);
		const row = rows.get(key) ?? { sites: 0, minimumHops: fact.hops };
		row.sites++;
		row.minimumHops = Math.min(row.minimumHops, fact.hops);
		rows.set(key, row);
	}
	return rows;
}

export function compareExperimentalBoundaryRoutes(base, head, root) {
	if (typeof base.config.platform !== 'string' || base.config.platform !== head.config.platform
		|| base.config.languageVersion !== head.config.languageVersion || base.config.target !== head.config.target) {
		throw new Error('Incompatible boundary analysis profiles');
	}
	const before = observeExperimentalBoundaryRoutes(base, root);
	const after = observeExperimentalBoundaryRoutes(head, root);
	const left = contracts(before);
	const right = contracts(after);
	const counts = (table, key, side) => table.get(key) ?? (side.callCoverage === 'modeled' ? { sites: 0, minimumHops: null } : null);
	const observed = [...new Set([...left.keys(), ...right.keys()])].sort().map(key => ({
		contract: JSON.parse(key), base: counts(left, key, before), head: counts(right, key, after),
	}));
	return {
		experimental: true, root, base: before, head: after,
		scope: 'Sites are static observations. Zero is limited to the named-call model. Null means unknown. '
			+ 'Hops count source calls before the extern. Contract identity includes the declaring module. '
			+ 'Specifiers are source literals. JavaScript resolution and execution are outside this comparison.',
		observed,
	};
}
