// An opt-in experiment for the configured entry. The controller supplies
// logical paths and file bytes. No directory walks or ambient project reads.
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import { buildProject } from '@virune/compiler/experimental';

const manifest = 'virune.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const maxBytes = 16 * 1024 * 1024;
const maxFiles = 1024;
const maxReads = 4096;

function validate(path) {
	if (typeof path !== 'string' || path.length > 1024 || path.split('/').length > 64
		|| !path.isWellFormed() || path.normalize() !== path
		|| Buffer.byteLength(path) > 1024 || /[\\:<>"|?*\u0000-\u001f\u007f]/u.test(path)
		|| path.split('/').some(part => !part || /[ .]$/u.test(part)
			|| /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
		throw new Error('Expected a canonical relative input path');
	}
	return path;
}

// Copy before yielding. Reject aliases of directories as well as files and
// reserve the spelling of the optional manifest, even when it is absent.
function capture(entries) {
	const files = new Map();
	const names = new Map([[manifest.toUpperCase(), manifest]]);
	let remaining = maxBytes;
	for (const [path, bytes] of entries) {
		validate(path);
		if (files.has(path)) throw new Error('Duplicate input');
		if (!(bytes instanceof Uint8Array) || files.size >= maxFiles || bytes.byteLength > remaining) {
			throw new Error('Expected bounded project file bytes');
		}
		remaining -= bytes.byteLength;
		let prefix = '';
		for (const part of path.split('/')) {
			prefix += part;
			const spelling = prefix === path ? prefix : prefix + '/';
			const key = prefix.toUpperCase();
			if (names.has(key) && names.get(key) !== spelling) throw new Error('Ambiguous input path');
			names.set(key, spelling);
			prefix += '/';
		}
		files.set(path, Buffer.from(bytes));
	}
	return files;
}

function local(root, path) {
	const key = validate(relative(root, path).split(sep).join('/'));
	if (resolve(root, key) !== path) throw new Error('Non-local project read');
	return key;
}

// Return the fresh checked objects for observations in this process and a
// separate portable inventory. Only serialize the latter, never the project.
export async function checkExperimentalEntryInputs(entries) {
	const files = capture(entries);
	// A synthetic path namespace. Resolving a file must never consult cwd
	// contents or make the checkout directory part of a type identity.
	const root = resolve(sep, 'virune-evidence-input');
	const reads = new Map();
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	let remaining = maxBytes;
	let requests = maxReads;
	let failure;
	function read(path) {
		const key = local(root, path);
		const bytes = files.get(key);
		if (--requests < 0 || (bytes?.length ?? 0) > remaining) throw new Error('Input read budget exceeded');
		if (bytes === undefined) {
			if (key !== manifest) throw new Error('Unavailable project input');
			reads.set(key, null);
			throw Object.assign(new Error('Default configuration'), { code: 'ENOENT' });
		}
		remaining -= bytes.length;
		const text = decoder.decode(bytes);
		if (!reads.has(key)) reads.set(key, digest(bytes));
		return text;
	}
	const project = await buildProject(root, { write: false, host: { async readFile(path) {
		try {
			return read(path);
		} catch (error) {
			// Package resolution may translate read failures into a generic
			// unresolved import. Preserve the first host failure separately.
			if (error.code !== 'ENOENT') failure ??= error;
			throw error;
		}
	} } });
	if (failure) throw failure;
	const error = project.diagnostics.find(d => d.severity === 'error');
	if (error) throw new Error('Cannot record invalid project (' + error.code + ')');
	const { platform, target, languageVersion, entry, sourceDir, outDir } = project.config;
	if (!project.modules.length || !reads.has(manifest) || typeof platform !== 'string'
		|| [entry, sourceDir, outDir].some(path => isAbsolute(path) || win32.isAbsolute(path) || /[\\:]/u.test(path))) {
		throw new Error('Unsupported entry configuration');
	}
	for (const path of [entry, sourceDir, outDir]) {
		const full = resolve(root, path);
		if (full !== root) local(root, full);
	}
	const checked = new Set();
	for (const { source, ast, semantic } of project.modules) {
		const key = local(root, source.path);
		if (!ast || !semantic || checked.has(key) || reads.get(key) !== digest(source.text)) {
			throw new Error('Missing or inconsistent checked source');
		}
		checked.add(key);
	}
	const materials = [...reads.keys()].sort().map(path => ({
		path, kind: path === manifest ? 'project' : checked.has(path) ? 'source' : 'resolution',
		sha256: reads.get(path),
	}));
	const profile = { entry: local(root, resolve(root, entry)), languageVersion, platform, target };
	return {
		project,
		inventory: {
			profile, materials, projectInputSha256: digest(JSON.stringify({ profile, materials })),
		},
	};
}

export async function compareExperimentalEntryInputs(baseFiles, headFiles) {
	const [base, head] = await Promise.all([baseFiles, headFiles].map(checkExperimentalEntryInputs));
	const byPath = side => new Map(side.inventory.materials.map(row => [row.path, row]));
	const left = byPath(base);
	const right = byPath(head);
	const changes = [];
	for (const path of [...new Set([...left.keys(), ...right.keys()])].sort()) {
		const before = left.get(path);
		const after = right.get(path);
		if (!before || !after || before.sha256 !== after.sha256 || before.kind !== after.kind) changes.push(path);
	}
	return {
		experimental: true,
		scope: 'Configured entry and project host reads only. Absent rows mean unread. '
			+ 'A null manifest digest records the missing file used for defaults. '
			+ 'Dependency semantics, unopened files, analyzer, installed runtime and external JS are outside this inventory. '
			+ 'A material change alone does not establish a change in behavior.',
		base: base.inventory, head: head.inventory, changes,
	};
}
