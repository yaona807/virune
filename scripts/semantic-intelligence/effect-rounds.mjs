// Measurement only. The oracle never imports the predictor, consults a
// dependency graph, executes a program or writes to the measured project.
import assert from 'node:assert/strict';
import { relative, sep } from 'node:path';
import { checkFixture } from './measure-calls.mjs';

export const file = (project, path) => relative(project.root, path).split(sep).join('/');

// The pinned inputs have one-line headers at column zero. Limit the source
// transformation to these fixtures. Validate the inventory against the AST.
const header = /(?:^|\n)((?:pub |internal )?(?:async )?fn (\w+)[^\n]*?)(?= => | \{\r?(?:\n|$))/gu;

function headers(path, text) {
	return [...text.matchAll(header)].map(m => ({
		id: path + '#' + m[2], offset: m.index + m[0].length, start: m.index + m[0].length - m[1].length,
	}));
}

export function inputs(project) {
	assert.ok(!project.diagnostics.some(d => d.severity === 'error'));
	const files = { 'virune.json': JSON.stringify(project.config) };
	const bodies = new Map();
	for (const { source, ast } of project.modules) {
		const path = file(project, source.path);
		files[path] = source.text;
		const starts = headers(path, source.text);
		assert.deepEqual(starts.map(h => h.id), ast.declarations.filter(d => d.kind === 'FunctionDeclaration')
			.map(d => path + '#' + d.name), 'Expected one-line fixture headers');
		for (const [i, h] of starts.entries()) {
			bodies.set(h.id, source.text.slice(h.offset, starts[i + 1]?.start));
		}
	}
	return { files, bodies };
}

export async function recheck(files, changed, effect) {
	const next = { ...files };
	const applied = new Set();
	for (const [path, text] of Object.entries(files)) {
		if (path === 'virune.json') continue;
		next[path] = text.replace(header, (match, declaration, name) => {
			const id = path + '#' + name;
			if (!changed.has(id)) return match;
			applied.add(id);
			return match + (/\buses [\w*, ]+$/u.test(declaration) ? ', ' : ' uses ') + effect;
		});
	}
	assert.deepEqual(applied, changed);
	const project = await checkFixture(next);
	const locations = new Map(project.modules.map(({ source }) => [
		source.id, headers(file(project, source.path), source.text),
	]));
	return project.diagnostics.filter(d => d.severity === 'error').map(({ code, span }) => ({
		code, id: locations.get(span.fileId)?.findLast(h => h.start <= span.start.offset)?.id ?? null,
		offset: span.start.offset,
	}));
}

// Rebuild from the original texts after each simultaneous round of edits.
// A closed callback mismatch or a diagnostic inside an already edited
// function cannot be fixed this way. Preserve it and stop that trial.
export async function diagnosticRounds(files, seed, effect) {
	const changed = new Set([seed]);
	const rounds = [];
	for (;;) {
		const errors = await recheck(files, changed, effect);
		if (!errors.length) return { status: 'checked', rounds };
		if (errors.some(d => d.code !== 'L2076' || !d.id || changed.has(d.id))) {
			return { status: 'unknown', rounds, errors };
		}
		const delta = [...new Set(errors.map(d => d.id))].sort();
		for (const id of delta) changed.add(id);
		rounds.push(delta);
	}
}
