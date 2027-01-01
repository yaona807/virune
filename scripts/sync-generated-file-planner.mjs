import { readFile, writeFile } from 'node:fs/promises';

const source = new URL('../packages/compiler/src/project/generated-files.ts', import.meta.url);
const target = new URL('../packages/js-interop/src/generated-files.ts', import.meta.url);
const header = '// Generated from packages/compiler/src/project/generated-files.ts; run node scripts/sync-generated-file-planner.mjs.\n';
const text = header + await readFile(source, 'utf8');
await writeFile(target, text);
