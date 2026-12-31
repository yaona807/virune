// No supplied paths or source text. Hash the exact task and submission files
// before either method can run. Only a trusted, reviewed checkout may opt in.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { legacy, program, sha, tasks, tasksSha256 } from './programs.mjs';

export const groups = ['pilot', 'initial', 'revision', 'controls'];
const pins = JSON.parse(readFileSync(new URL('./pins.json', import.meta.url)));
export function verify(name, bytes) {
	assert(groups.includes(name));
	assert.equal(tasksSha256, pins.tasks, 'Unexpected task definitions');
	assert.equal(sha(bytes), pins[name], 'Unexpected fixture edits');
	const { schemaVersion, group, submissions } = JSON.parse(bytes);
	assert(group === name && schemaVersion === 1 && submissions.length > 0);
	assert.equal(new Set(submissions.map(item => item.id)).size, submissions.length);
	if (name !== 'controls') {
		const ids = tasks.filter(t => t.group === (name === 'pilot' ? 'pilot' : 'reserved')).map(t => t.id);
		assert.deepEqual(submissions.map(s => s.id), ids);
		assert(submissions.every(s => s.task === s.id));
	}
	return submissions.map(({ id, task, body }) => {
		const item = tasks.find(t => t.id === task);
		assert(item);
		return { id, task, base: program(item, legacy), head: program(item, body) };
	});
}

export function subjects(name) {
	assert(groups.includes(name));
	const bytes = readFileSync(new URL('./' + name + '.json', import.meta.url));
	const rows = verify(name, bytes);
	return { group: name, tasksSha256, editsSha256: sha(bytes), rows };
}
