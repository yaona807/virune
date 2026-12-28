// Experimental candidate-only, unmeasured static Node ESM startup provenance.
// This entry is intentionally independent of the benchmark and esbuild.
// It does not run the measured compiler functions or attest their runtime inputs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isBuiltin, registerHooks } from 'node:module';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const entries = ['packages/compiler/dist/src/project/project.js', 'packages/compiler/dist/src/project/incremental.js'];
assert.equal(process.argv.length, 3, 'expected one Legacy compiler root');
assert.deepEqual(process.execArgv, [], 'unexpected Legacy provenance probe flags');
const root = resolve(process.argv[2]);
const files = new Map();
const edges = new Map();

function filePath(url) {
	const file = new URL(url);
	assert(file.protocol === 'file:' && !file.search && !file.hash, 'unsupported Legacy module URL: ' + url);
	const path = relative(root, fileURLToPath(file));
	assert(path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path), 'Legacy module outside repository: ' + url);
	return path.replaceAll('\\', '/');
}

function targetPath(url) {
	// The probe installs its own hook before loading any compiler module.
	// Compiler use of the module-loader builtin would exceed this static scope.
	assert(url !== 'node:module' && url !== 'module', 'unsupported Legacy module-loader builtin in static ESM scope');
	if (url.startsWith('node:')) {
		assert(isBuiltin(url), 'unknown Legacy builtin: ' + url);
		return url;
	}
	return filePath(url);
}

function sourceBytes(source) {
	if (typeof source === 'string') return Buffer.from(source, 'utf8');
	if (ArrayBuffer.isView(source)) return Buffer.from(source.buffer, source.byteOffset, source.byteLength);
	if (source instanceof ArrayBuffer) return Buffer.from(source);
	throw new Error('unsupported missing or non-byte Legacy ESM source');
}

function sourceSpecifier(specifier) {
	if (specifier.startsWith('file:')) return filePath(specifier);
	if (isAbsolute(specifier)) return filePath(pathToFileURL(specifier).href);
	return specifier;
}

const hook = registerHooks({
	resolve(specifier, context, nextResolve) {
		const resolution = nextResolve(specifier, context);
		const target = targetPath(resolution.url);
		const anchor = context.parentURL === import.meta.url;
		if (anchor) assert(entries.includes(target), 'unexpected Legacy compiler entry');
		const edge = {
			importer: anchor ? '$entry' : filePath(context.parentURL),
			specifier: anchor ? target : sourceSpecifier(specifier),
			resolved: target,
			conditions: [...context.conditions].sort(),
		};
		edges.set(JSON.stringify(edge), edge);
		return resolution;
	},
	load(url, context, nextLoad) {
		const loaded = nextLoad(url, context);
		const path = targetPath(url);
		if (url.startsWith('node:')) return loaded;
		assert.equal(loaded.format, 'module', 'unsupported Legacy non-ESM module: ' + path);
		const bytes = sourceBytes(loaded.source);
		const file = { path, format: loaded.format, bytes: bytes.byteLength, sha256: sha(bytes) };
		if (files.has(path)) assert.deepEqual(files.get(path), file, 'Legacy source changed during probe');
		files.set(path, file);
		return loaded;
	},
});
try {
	// The benchmark loads both modules. Their transitive imports must be
	// entirely static and enumerated by the independent coordinator guard.
	await Promise.all(entries.map(entry => import(pathToFileURL(resolve(root, entry)).href)));
} finally {
	hook.deregister();
}
for (const entry of entries) assert(files.has(entry), 'Legacy compiler entry was not loaded');
const orderedFiles = [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const orderedEdges = [...edges.keys()].sort().map(key => edges.get(key));
console.log(JSON.stringify({
	version: 1, claim: 'legacy-incremental-candidate-static-node-esm-startup-v1', entries,
	nodeVersion: process.version, platform: process.platform + '-' + process.arch,
	nodeOptionsSha256: sha(process.env.NODE_OPTIONS ?? ''),
	files: orderedFiles, edges: orderedEdges,
}));
