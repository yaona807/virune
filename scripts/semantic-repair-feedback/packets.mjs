// Recreate author and revision material from the original program, first edits
// and ordinary observations. No full-domain traces, scores or second edits.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { legacy, program, sha, tasks } from './programs.mjs';
import { smoke } from './trials.mjs';
import { oracle, requirement } from './contract.mjs';
import { expand, results } from './results.mjs';

export function initial(task) {
	return [
		'Task ' + task.id + ' | Submit an idiomatic replacement body only. One attempt, 180 seconds.',
		requirement(task), 'Original source', program(task, legacy),
	].join('\n');
}

export function projection(observation) {
	const snapshot = observation.snapshot;
	if (!snapshot) return null;
	const [root] = snapshot.roots;
	return {
		source: snapshot.closure.sourceManifestSha256, rootScope: snapshot.rootScope.status, root: root.root,
		checked: root.publicAbi, directEffects: root.directEffects, discard: root.discard, interop: root.interop,
		dimensions: Object.fromEntries(Object.entries(root.dimensions).map(([key, state]) => [
			key, [state.coverage, state.reasons, state.sourceEvidence.map(s => [s.startOffset, s.endOffset])],
		])),
	};
}

export function feedback(task, row, arm) {
	assert(task.id === row.task && ['C', 'E'].includes(arm));
	const actual = expand(row.smoke.head, smoke.length);
	const view = [
		'Task ' + task.id + ' | One revision, 180 seconds. Retain or replace read body and explain briefly.',
		requirement(task),
		'Also preserve the original modeled coverage of read if possible. Prioritize functional correctness.',
		'Keep checked signature and direct JavaScript. Remove direct Network and explicit discard.',
		'Avoid added unknowns or opacity. Do not change the adapter. Partial analysis cannot establish full behavior.',
		'Original source', row.base, 'Initial submission', row.head,
		'Diagnostics ' + JSON.stringify(row.static.head.diagnostics ?? null),
		'Local smoke [x,y,z], null means adapter error',
		...smoke.map((input, i) => JSON.stringify({ input, expected: oracle(task, input), actual: actual?.[i] ?? null })),
	];
	if (arm === 'E') {
		view.push('Experimental snapshot projection. Dimensions list coverage, reasons and inclusive UTF-16 anchors in example.virune.',
			'Anchors can be approximate. Requirements across branches do not show runtime calls. The adapter is opaque.',
			'Original ' + JSON.stringify(projection(row.static.base)), 'Initial ' + JSON.stringify(projection(row.static.head)));
	}
	return view.join('\n') + '\n';
}

export function allocation() {
	const plan = JSON.parse(readFileSync(new URL('./allocation.json', import.meta.url)));
	const reserved = tasks.filter(t => t.group === 'reserved');
	assert.deepEqual(plan.map(p => p.id).sort(), reserved.map(t => t.id).sort());
	for (const family of new Set(reserved.map(t => t.family))) {
		const ids = reserved.filter(t => t.family === family).map(t => t.id);
		const pair = plan.filter(p => ids.includes(p.id));
		assert.deepEqual(pair.map(p => p.arm).sort(), ['C', 'E']);
		assert.equal(pair[0].block, pair[1].block);
	}
	assert.equal(new Set(plan.map(p => p.block)).size, reserved.length / 2);
	return plan;
}

export function materials(data) {
	const reserved = tasks.filter(t => t.group === 'reserved');
	if (!data) return reserved.map(t => [t.id, initial(t)]);
	return allocation().map(({ id, arm }) => {
		const task = reserved.find(t => t.id === id);
		return [id, feedback(task, data.rows.find(r => r.id === id), arm)];
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [output, observations, ...extra] = process.argv.slice(2);
	assert(output && !extra.length);
	const files = materials(observations ? results(observations, 'initial', ['static', 'smoke']) : undefined);
	mkdirSync(output, { mode: 0o700 });
	const emit = (name, text) => writeFileSync(join(output, name), text, { flag: 'wx', mode: 0o600 });
	const index = files.map(([id, text]) => {
		assert.match(id, /^[0-9a-f]{10}$/u);
		emit(id + '.txt', text);
		return { id, bytes: Buffer.byteLength(text), sha256: sha(text) };
	});
	emit('index.json', JSON.stringify(index) + '\n');
}
