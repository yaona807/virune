// Only the fixed AI-authored projects belong to this study. A digest is a
// reproducibility check, not authorization to execute a contributor's checkout.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const sha = value => createHash('sha256').update(value).digest('hex');
export const subjectsSha256 = '58edcd20003327753ad49816389fe07bda1301776f5c0e89be78c88136b74a8c';
export function readSubjects(bytes) {
	assert.equal(sha(bytes), subjectsSha256, 'Unexpected application fixtures');
	const { schemaVersion, providers, body, cases } = JSON.parse(bytes);
	assert.equal(schemaVersion, 1);
	assert.deepEqual(providers, ['alder', 'beech', 'cedar', 'maple']);
	assert.equal(new Set(cases.map(row => row.id)).size, cases.length);
	return { providers, body, cases };
}
export const { providers, body, cases } = readSubjects(readFileSync(new URL('./subjects.json', import.meta.url)));
export const manifest = JSON.stringify({
	languageVersion: '1.0', entry: 'src/main.virune', sourceDir: 'src', outDir: 'dist',
	target: 'es2022', platform: 'neutral', sourceMap: false, sourcesContent: false,
});
export const methods = ['check', 'api', 'editor', 'evidence', 'local'];
export const domain = Array.from({ length: 64 }, (_, i) => i);
export const smoke = [0, 1, 63];
export const supplier = name => 'src/' + name + '.virune#settle';
export const caller = row => 'src/main.virune#' + row.root;
export const paths = ['main', ...providers].map(name => 'src/' + name + '.virune').sort();
