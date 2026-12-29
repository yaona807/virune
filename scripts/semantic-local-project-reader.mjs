import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

function isWithin(root, path) {
	const rel = relative(root, path);
	return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

// Source/config reads for a stable trusted local tree. Resolving the physical
// path prevents accidental escapes through links, not races or arbitrary
// analyzer/FFI execution. This is not an untrusted-project sandbox.
export async function createLocalProjectReader(directory) {
	const root = resolve(directory);
	const physicalRoot = await realpath(root);
	// Compare canonical paths exactly: path.relative folds case on Windows,
	// including when the filesystem distinguishes case-only siblings.
	const physicalPrefix = physicalRoot.endsWith(sep) ? physicalRoot : physicalRoot + sep;
	return async path => {
		const requested = resolve(path);
		if (!isWithin(root, requested)) throw new Error('Project read is outside the local root');
		const physicalPath = await realpath(requested);
		if (physicalPath !== physicalRoot && !physicalPath.startsWith(physicalPrefix)) throw new Error('Project read resolves outside the local root');
		if (!(await stat(physicalPath)).isFile()) throw new Error('Project read is not a regular file');
		return readFile(physicalPath);
	};
}
