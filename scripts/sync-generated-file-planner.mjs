import { readFile, writeFile } from 'node:fs/promises';

const source = new URL('../packages/compiler/src/project/generated-files.ts', import.meta.url);
const header = '// Generated from packages/compiler/src/project/generated-files.ts; run node scripts/sync-generated-file-planner.mjs.\n';
const text = header + await readFile(source, 'utf8');
for (const name of ['js-interop', 'cli']) {
	await writeFile(new URL(`../packages/${name}/src/generated-files.ts`, import.meta.url), text);
}
