// Each invocation measures one method. No labels, allocations or review answers.
// Only --probe-local can execute the frozen local test programs.
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compiledJsTreeSha256 } from '../semantic-compiled-identity.mjs';
import { body, cases, domain, manifest, methods, paths, providers, sha, subjectsSha256 } from './subjects.mjs';

const [command, ...args] = process.argv.slice(2);
const method = command === '--probe-local' ? 'local' : command;
const reverse = args[0] === '--reverse';
assert(methods.includes(method) && command !== 'local' && args.length === Number(reverse));
const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = join(root, '.test-tmp');
const script = path => sha(readFileSync(new URL(path, import.meta.url)));
const modelSha256 = sha(JSON.stringify([
	process.version, ...['compiler', 'runtime', 'js-interop', 'language-server']
		.map(p => compiledJsTreeSha256(root, 'packages/' + p + '/dist/src')),
	compiledJsTreeSha256(root, 'packages/stdlib/dist'),
	...['../../package-lock.json', '../../packages/cli/dist/src/api.js', '../probe-project-semantic-review.mjs',
		'../semantic-compiled-identity.mjs', '../semantic-local-project-reader.mjs', './measure.mjs', './subjects.mjs'].map(script),
]));
const portable = (dir, path) => relative(dir, path).split(sep).join('/');
const write = (file, text) => writeFileSync(file, text, { flag: 'wx', mode: 0o600 });

function prepare(work, side, source) {
	const dir = join(work, side);
	mkdirSync(dir);
	mkdirSync(join(dir, 'src'));
	write(join(dir, 'virune.json'), manifest);
	write(join(dir, 'src', 'main.virune'), source);
	for (const name of providers) write(join(dir, 'src', name + '.virune'), body);
	return dir;
}

async function editor(project, name) {
	const { createProjectSemanticIndex } = await import('../../packages/language-server/dist/src/analysis/semantic-index.js');
	const index = await createProjectSemanticIndex({
		root: project.root,
		modulesByPath: new Map(project.modules.map(unit => [unit.source.path, unit])),
		sourcesById: new Map(project.modules.map(unit => [unit.source.id, unit.source])),
	});
	const symbols = [...index.symbols.values()].filter(symbol => symbol.kind === 'function' &&
		symbol.name === name && portable(project.root, symbol.modulePath) === 'src/main.virune');
	if (symbols.length !== 1) return null;
	return index.callsFrom(symbols[0].key).map(edge => {
		const target = index.symbols.get(edge.symbolKey);
		return target ? portable(project.root, target.modulePath) + '#' + target.name : null;
	});
}

// Only the four known pure providers and one entry may be emitted. A separate
// trusted, offline runner is required even though these fixtures are pinned.
async function local(project, name) {
	assert.equal(command, '--probe-local');
	const { root: dir, modules } = project;
	const outputs = modules.map(unit => {
		const source = portable(dir, unit.source.path);
		assert(unit.output && paths.includes(source));
		assert.equal(unit.outputPath, join(dir, 'dist', source.slice('src/'.length).replace(/\.virune$/u, '.js')));
		return [unit.outputPath, unit.output.code];
	});
	mkdirSync(join(dir, 'dist'));
	for (const [file, text] of outputs) write(file, text);
	const entry = await import(pathToFileURL(join(dir, 'dist', 'main.js')).href);
	assert.equal(typeof entry[name], 'function');
	return {
		emitted: outputs.map(([file, text]) => [portable(dir, file), sha(text)]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
		values: domain.map(q => {
			const value = entry[name](q);
			assert(Number.isSafeInteger(value));
			return value;
		}),
	};
}

async function observeSide(dir, name, output) {
	if (method === 'api') {
		const { createApiSnapshot } = await import('../../packages/cli/dist/src/api.js');
		return (await createApiSnapshot({ root: dir, output })).snapshot;
	}
	const { buildProject } = await import('@virune/compiler/experimental');
	const project = await buildProject(dir, { write: false });
	const diagnostics = project.diagnostics.map(({ code, severity }) => ({ code, severity }));
	const reached = project.modules.map(unit => portable(dir, unit.source.path)).sort();
	if (method === 'check') return { diagnostics, reached };
	assert(!diagnostics.some(d => d.severity === 'error'));
	assert.deepEqual(reached, paths);
	return method === 'editor' ? editor(project, name) : local(project, name);
}

async function observe(row) {
	const work = mkdtempSync(join(temp, 'application-'));
	try {
		const base = prepare(work, 'base', row.before);
		const head = prepare(work, 'head', row.head);
		if (method === 'evidence') {
			const { compareExperimentalProjectReview } = await import('../probe-project-semantic-review.mjs');
			return await compareExperimentalProjectReview(base, head, {
				includeCheckedSourceClosure: true, includeObservedCallSiteCounts: true,
				includeUnresolvedCallSiteCounts: true, includeProjectConfiguration: true,
			});
		}
		const side = dir => observeSide(dir, row.root, dir + '.json');
		const before = await side(base);
		return { base: before, head: await side(head) };
	} finally {
		rmSync(work, { recursive: true });
	}
}

mkdirSync(temp, { recursive: true, mode: 0o700 });
assert(lstatSync(temp).isDirectory());
const rows = [];
for (const row of reverse ? cases.toReversed() : cases) {
	try {
		rows.push({ id: row.id, observation: await observe(row) });
	} catch (error) {
		rows.push({ id: row.id, observation: null });
		console.error(row.id, error);
		process.exitCode = 1;
	}
}
if (reverse) rows.reverse();
console.log(JSON.stringify({ schemaVersion: 1, experimental: true, subjectsSha256, modelSha256, method, rows }));
