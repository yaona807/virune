import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const sha256 = value => createHash('sha256').update(value).digest('hex');

// Local build inventory, not an attestation of loaded code or dependency bytes.
// Keep repository-relative paths and canonical ordering across working directories.
export function compiledJsTreeSha256(root, directory) {
	const files = readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
		.filter(entry => entry.isFile() && entry.name.endsWith('.js'))
		.map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/')).sort();
	if (files.length === 0) throw new Error(`No build output in ${directory}; run npm run build`);
	return sha256(JSON.stringify(files.map(path => [path, sha256(readFileSync(join(root, path)))])));
}
