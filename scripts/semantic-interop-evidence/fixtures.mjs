import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));
const scratch = join(root, '.test-tmp');

// Only the authored constants in subjects.mjs. No project or fixture input from callers of the CLI.
export function withFixture(subject, reverse, visit) {
	mkdirSync(scratch, { recursive: true });
	const directory = mkdtempSync(join(scratch, 'evidence-loads-'));
	try {
		const paths = Object.keys(subject.tree).sort();
		for (const path of reverse ? paths.reverse() : paths) {
			if (!/^(?:[\w.-]+\/)*[\w.-]+$/u.test(path) || path.split('/').some(part => part === '.' || part === '..')) {
				throw new Error('Unexpected fixture path');
			}
			const file = join(directory, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, subject.tree[path], { flag: 'wx' });
		}
		return visit(directory, join(directory, subject.location));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
