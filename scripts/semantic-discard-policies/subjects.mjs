// Trusted test inputs only. A digest detects accidental drift. It cannot
// establish trust in a checkout, analyzer or the code of this experiment.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const programsSha256 = 'a525e9aa8f83102ac878e34296b5ede5643118a029bffa0996189cbd8d708a18';

export function verifyProgramDocument(document) {
	assert.equal(digest(JSON.stringify(document)), programsSha256, 'Review fixture changes before running');
	assert.equal(document.schemaVersion, 1);
	assert.equal(new Set(document.programs.map(p => p.id)).size, document.programs.length);
}

const data = JSON.parse(readFileSync(new URL('./programs-v1.json', import.meta.url)));
verifyProgramDocument(data);
export const stem = data.stem;
export const programs = Object.freeze(data.programs.map(p => Object.freeze(p)));

// Preserve initial trials, then add unseen outcomes. 33 is a separate
// witness outside the small integer range. null instructs the stub to throw.
const initial = [0, 1, 27, null];
const range = Array.from({ length: 65 }, (_, i) => i - 32).filter(value => !initial.includes(value));
export const inputs = Object.freeze([...initial, ...range, 33]);
