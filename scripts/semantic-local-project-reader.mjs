import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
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
	// Nonblocking open avoids hanging on a FIFO; NOFOLLOW rejects a replaced
	// final component where supported. Neither pins intermediate directories.
	const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
	return async path => {
		const requested = resolve(path);
		if (!isWithin(root, requested)) throw new Error('Project read is outside the local root');
		const physicalPath = await realpath(requested);
		if (physicalPath !== physicalRoot && !physicalPath.startsWith(physicalPrefix)) throw new Error('Project read resolves outside the local root');
		// Check and read the same opened object, rather than stat then reopen
		// a filename that could have changed in between.
		const file = await open(physicalPath, flags).catch(error => {
			if (error.code === 'EISDIR') throw new Error('Project read is not a regular file', { cause: error });
			throw error;
		});
		try {
			if (!(await file.stat()).isFile()) throw new Error('Project read is not a regular file');
			return await file.readFile();
		} finally {
			await file.close();
		}
	};
}
