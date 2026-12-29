// Opt-in research on checked compiler results. No package entry point.
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject } from '@virune/compiler/experimental';
import { lowerToHir } from '../../packages/compiler/dist/src/hir/lower.js';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { checkedBinding } from './call-bindings.mjs';

// Use only on a trusted, stationary local tree. The host contains reads but
// provides no sandbox for the compiler. Generated project code is never run.
export async function checkLocalProject(directory) {
	const read = await createLocalProjectReader(directory);
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	return buildProject(directory, {
		write: false,
		host: { readFile: async path => decoder.decode(await read(path)) },
	});
}

function visitCalls(node, visit, nested = false) {
	if (node === null || typeof node !== 'object') return;
	if (node.kind === 'CallExpression') visit(node, nested);
	for (const [key, child] of Object.entries(node)) {
		if (key !== 'span') visitCalls(child, visit, nested || node.kind === 'LambdaExpression');
	}
}

function compareSites(a, b) {
	return a.start - b.start || a.end - b.end;
}

// The compiler lowers both pipeline forms to calls. Retain each callee
// anchor as a half-open UTF-16 offset range in the caller's source.
function observations({ ast, semantic }, declarations, bindings) {
	const hir = lowerToHir(ast, semantic);
	const sites = [];
	for (const fn of hir.module.declarations) {
		if (fn.kind !== 'FunctionDeclaration') continue;
		const caller = declarations.get(fn.span);
		visitCalls(fn.body, (call, nested) => {
			const { callee } = call;
			const start = callee.span.start.offset;
			const end = callee.span.end.offset + 1;
			const symbol = callee.kind === 'IdentifierExpression'
				? semantic.symbols.get(hir.symbolReferences.get(callee.id)) : undefined;
			const target = symbol?.kind === 'function' ? declarations.get(symbol.span) : undefined;
			const foreign = call.foreignCall || call.foreignConstruct;
			if (nested || foreign || !target) {
				const reason = nested ? 'nested-lambda' : foreign ? 'foreign'
					: symbol?.kind === 'function' ? 'missing-origin' : symbol?.kind ?? callee.kind;
				const details = bindings && !nested && !foreign ? checkedBinding(hir, call) : undefined;
				sites.push({ caller, start, end, reason, ...details });
			} else {
				sites.push({ caller, start, end, target });
			}
		});
	}
	return sites;
}

export function indexCalls(project) {
	return assemble(project);
}

// One instance per trusted IncrementalProjectBuilder stream, starting
// with the first build. Only the exact checked caller can reuse a row.
// In particular, a re-export can change without editing its consumer.
export function createCallIndexer({ bindings = false } = {}) {
	const cache = new WeakMap();
	return project => assemble(project, cache, bindings);
}

function assemble(project, cache, bindings) {
	const error = project.diagnostics.find(item => item.severity === 'error');
	if (error) throw new Error(`Cannot query invalid project (${error.code})`);
	if (project.modules.length === 0) throw new Error('No checked modules');

	// cloneValueSignature retains the exact source span object, even for
	// aliases. Symbol IDs are module-local. Never join on spelling or on
	// coordinates from a different build.
	const declarations = new Map();
	const functions = new Map();
	for (const { source, ast, semantic } of project.modules) {
		if (!ast || !semantic) throw new Error('Missing checked module');
		const path = relative(project.root, source.path).split(sep).join('/');
		if (isAbsolute(path) || path === '..' || path.startsWith('../')) throw new Error('Non-local module');
		for (const fn of ast.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			const id = path + '#' + fn.name;
			const symbol = semantic.symbols.get(fn.symbolId);
			if (symbol?.kind !== 'function' || symbol.span !== fn.span) throw new Error('Missing checked function');
			if (declarations.has(fn.span) || functions.has(id)) throw new Error('Duplicate function');
			declarations.set(fn.span, id);
			functions.set(id, { outgoing: new Map(), incoming: new Map(), unknown: [] });
		}
	}

	// Always rebuild both directions. A changed caller can add a new
	// incoming edge to an unchanged target. Do not expose cache objects.
	for (const module of project.modules) {
		const saved = cache?.get(module);
		const reuse = saved?.root === project.root;
		const records = reuse ? saved.records : observations(module, declarations, bindings);
		for (const { caller, target, start, end, reason, binding, callback } of records) {
			const row = functions.get(caller);
			if (cache && (reason === 'missing-origin' || (target && !functions.has(target)))) {
				throw new Error('Call origin unavailable. Start with a fresh project build.');
			}
			if (reason) {
				row.unknown.push({ caller, start, end, reason, ...(binding ? { binding, callback } : {}) });
				continue;
			}
			if (!row.outgoing.has(target)) {
				const sites = [];
				row.outgoing.set(target, sites);
				functions.get(target).incoming.set(caller, sites);
			}
			row.outgoing.get(target).push({ start, end });
		}
		if (cache && !reuse) cache.set(module, { root: project.root, records });
	}
	for (const row of functions.values()) {
		for (const sites of row.outgoing.values()) sites.sort(compareSites);
		row.unknown.sort(compareSites);
	}
	return functions;
}

// One shortest witness per destination, with all sites on its final hop.
// A positive-length path can return to the root. Do not expand it twice.
export function queryCalls(functions, root, direction, depth = 'transitive') {
	if (!functions.has(root)) throw new Error('Function outside the checked scope');
	if (!['incoming', 'outgoing'].includes(direction)) throw new Error('Unknown direction');
	if (!['direct', 'transitive'].includes(depth)) throw new Error('Unknown depth');
	const matches = new Map();
	const queue = [root];
	for (let i = 0; i < queue.length; i++) {
		const via = queue[i];
		const edges = functions.get(via)[direction];
		const distance = i === 0 ? 1 : matches.get(via).distance + 1;
		for (const id of [...edges.keys()].sort()) {
			if (matches.has(id)) continue;
			matches.set(id, { id, distance, via, sites: edges.get(id) });
			if (depth === 'transitive' && id !== root) queue.push(id);
		}
	}

	// An indirect caller might occur anywhere, even outside the reverse
	// traversal. Forward uncertainty only needs the expanded callers.
	const reverse = direction === 'incoming';
	const callers = reverse ? [...functions.keys()].sort() : queue;
	return {
		scope: 'Partial. Static calls between named source functions in checked modules only. Lambda bodies, top-level code, tests and components are outside the relation. Missing paths do not rule out runtime calls.',
		root, direction, depth, matches: [...matches.values()],
		unknownScope: reverse ? 'all checked functions' : 'expanded callers',
		unknown: callers.flatMap(id => functions.get(id).unknown),
	};
}

// Optional display reduction. Keep the full query and scope available.
export function summarizeUnknown({ unknown, ...result }) {
	const unknownByReason = Object.entries(Object.groupBy(unknown, site => site.reason))
		.map(([reason, sites]) => ({ reason, count: sites.length, example: sites[0] }));
	return { ...result, unknownByReason };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const args = process.argv.slice(2);
	const summary = args.at(-1) === '--summarize-unknown';
	if (summary) args.pop();
	const [directory, root, direction, depth, ...extra] = args;
	if (!['incoming', 'outgoing'].includes(direction)
		|| (depth !== undefined && !['direct', 'transitive'].includes(depth)) || extra.length > 0) {
		throw new Error('Usage: node scripts/semantic-intelligence/call-query.mjs <trusted-dir> <path#function> incoming|outgoing [direct|transitive] [--summarize-unknown]');
	}
	const functions = indexCalls(await checkLocalProject(directory));
	const result = queryCalls(functions, root, direction, depth);
	process.stdout.write(JSON.stringify(summary ? summarizeUnknown(result) : result) + '\n');
}
