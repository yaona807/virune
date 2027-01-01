import { createRequire } from 'node:module';
import { dirname } from 'node:path';

export function nodeTypeRoots(configured: readonly string[] | undefined): string[] | undefined {
	const roots = new Set(configured ?? []);
	try {
		const packageJson = createRequire(import.meta.url).resolve('@types/node/package.json');
		roots.add(dirname(dirname(packageJson)));
	} catch { /* Node declarations may be supplied by the project instead. */ }
	return roots.size === 0 ? undefined : [...roots];
}
