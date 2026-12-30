// Observations use only the fixed input pair and the trusted compiler. No labels.
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import { buildProject } from '@virune/compiler/experimental';
import { createProjectSemanticIndex } from '../../packages/language-server/dist/src/analysis/semantic-index.js';
import { snapshotDemoSource } from '../demo-semantic-evidence.mjs';
import { compareExperimentalBoundaryRoutes } from '../semantic-boundary-evidence.mjs';
import { indexCalls, queryCalls } from '../semantic-intelligence/call-query.mjs';
import { sourceFor } from './cases.mjs';

const root = 'src/main.virune#read';
const send = name => name === 'send' || name === 'backup';
const answer = (present, gap) => present ? 'yes' : gap ? 'unknown' : 'no';
export const digest = text => createHash('sha256').update(text).digest('hex');

function check(text, side) {
	const dir = resolve('probe-' + side);
	const files = {
		'virune.json': '{"entry":"src/main.virune","sourceDir":"src","languageVersion":"1.0","platform":"neutral","target":"es2022"}',
		'src/main.virune': text,
	};
	return buildProject(dir, { write: false, host: { async readFile(path) {
		const key = relative(dir, path).split(sep).join('/');
		if (!Object.hasOwn(files, key)) throw new Error('Unexpected fixture input');
		return files[key];
	} } });
}

// A deliberately weak proxy. A good response needs a quote, so two extern
// sites might indicate a send. They could equally be two quotes.
function count(project) {
	const { unknown } = queryCalls(indexCalls(project), root, 'outgoing');
	const extern = unknown.filter(site => site.reason === 'extern').length;
	return { extern, other: unknown.length - extern };
}

// Single-module editor baseline. Follow source functions and map the local
// extern names to their declared exports. No links means no answer.
async function hierarchy(project) {
	const [unit] = project.modules;
	const index = await createProjectSemanticIndex({
		root: project.root,
		modulesByPath: new Map([[unit.source.path, unit]]),
		sourcesById: new Map([[unit.source.id, unit.source]]),
	});
	const entry = [...index.symbols.values()].find(s => s.name === 'read' && s.kind === 'function');
	const local = new Map(unit.ast.declarations.filter(d => d.kind === 'ExternDeclaration')
		.flatMap(d => d.functions.map(f => [f.name, f.jsName])));
	const exports = [];
	const seen = new Set([entry.key]);
	for (const key of seen) {
		for (const edge of index.callsFrom(key)) {
			const fn = index.symbols.get(edge.symbolKey);
			if (fn && local.has(fn.name)) exports.push(local.get(fn.name));
			else if (fn?.kind === 'function') seen.add(fn.key);
		}
	}
	return exports.sort();
}

function demo(source, identity) {
	try {
		const [fn] = snapshotDemoSource(source, identity).roots;
		return {
			signature: fn.publicAbi[0].signature,
			network: fn.directEffects.includes('Network'),
			coverage: fn.dimensions.directEffects.coverage,
		};
	} catch (error) {
		if (error.message.startsWith('The demo is scoped to one public,')) return null;
		throw error;
	}
}

export async function observe(id, binary, identity) {
	const sources = [sourceFor('direct', binary), sourceFor(id, binary)];
	const hashes = sources.map(digest);
	const hits = sources.map(source =>
		source.replace(/extern js [^{}]*\{[^{}]*\}/gu, '').match(/\b(?:send|backup)\s*\(/gu)?.length ?? 0);
	const projects = [await check(sources[0], 'base'), await check(sources[1], 'head')];
	const errors = projects.map(p => p.diagnostics.filter(d => d.severity === 'error').map(d => d.code));
	if (errors.flat().length) return { hashes, hits, errors, status: 'rejected' };
	const [base, head] = sources.map(source => demo(source, identity));
	const counts = projects.map(count);
	const editor = [await hierarchy(projects[0]), await hierarchy(projects[1])];
	const routes = compareExperimentalBoundaryRoutes(...projects, root);
	const { facts, unknownCalls } = routes.head;
	const observed = facts.filter(f => f.kind === 'extern').map(f => f.contract.jsName);
	const answers = {
		text: answer(hits[1] > 0),
		diagnostic: 'no-answer',
		demo: head ? answer(head.network, head.coverage !== 'modeled') : 'outside',
		count: answer(counts[1].extern >= 2, counts[1].other > 0),
		editor: editor[1].length ? answer(editor[1].some(send)) : 'no-answer',
		routes: answer(observed.some(send), unknownCalls.length > 0),
	};
	const json = JSON.stringify(routes);
	return {
		hashes, hits, errors, status: head ? 'observed' : 'outside', answers, counts, editor,
		demo: [base, head], signatureChanged: head ? base.signature !== head.signature : null,
		routes: {
			sha256: digest(json), bytes: Buffer.byteLength(json), observed,
			unknown: unknownCalls.map(site => site.reason),
		},
	};
}
