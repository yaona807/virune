// Independent intervention. Never import the query, execute the target or
// write edits to disk. These fixtures use one-line derives clauses.
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { buildProject } from '@virune/compiler/experimental';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { example } from './equality-cases.mjs';

export const local = (project, source) => relative(project.root, source.path).split(sep).join('/');

export async function equalityInput(group) {
	assert.ok(['example', 'kernel', 'mvp'].includes(group));
	const root = resolve('selfhost', group);
	const files = new Map();
	const additionalEntries = [];
	if (group === 'example') {
		const config = { sourceDir: '.', entry: 'main.virune' };
		for (const [p, text] of Object.entries({ ...example, 'virune.json': JSON.stringify(config) })) {
			files.set(join(root, p), text);
		}
	} else {
		const read = await createLocalProjectReader(root);
		const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
		const names = await readdir(join(root, 'src'));
		for (const name of ['virune.json', ...names.filter(n => n.endsWith('.virune')).sort().map(n => 'src/' + n)]) {
			const path = join(root, name);
			files.set(path, decoder.decode(await read(path)));
			if (name.endsWith('.spec.virune')) additionalEntries.push(path);
		}
	}
	const build = (modified, replacement) => buildProject(root, {
		write: false, additionalEntries,
		host: { async readFile(path) {
			if (!files.has(path)) throw new Error('File outside fixture');
			return path === modified ? replacement : files.get(path);
		} },
	});
	const project = await build();
	assert.deepEqual(project.diagnostics.map(d => d.code), []);
	return { project, build };
}

function withoutEq(text, span) {
	const start = span.start.offset;
	const end = span.end.offset + 1;
	const before = text.slice(start, end);
	assert.match(before, /^derives +\w+(?: *, *\w+)*$/);
	const after = before.replace(/^(?:derives +Eq)$|\bEq *, *|, *Eq$/, match => ' '.repeat(match.length));
	assert.notEqual(after, before);
	assert.doesNotMatch(after, /\bEq\b/);
	return text.slice(0, start) + after + text.slice(end);
}

export async function* checkLoss({ project, build }) {
	for (const { source, ast } of project.modules) {
		for (const d of ast.declarations) {
			if (!d.derives?.includes('Eq')) continue;
			const id = local(project, source) + '#' + d.name;
			const next = await build(source.path, withoutEq(source.text, d.span));
			const files = new Map(next.modules.map(m => [m.source.id, local(next, m.source)]));
			const diagnostics = next.diagnostics.map(({ code, span }) => {
				const path = files.get(span.fileId);
				assert.ok(path, code);
				return { code, path, start: span.start.offset, line: span.start.line };
			});
			const missing = next.modules.filter(m => !m.semantic).map(m => local(next, m.source));
			// DiagnosticBag stops collecting at 100. Even an exact fill is inconclusive.
			const limited = next.modules.filter(m => m.diagnostics.length >= 100).map(m => local(next, m.source));
			assert.deepEqual(new Set(files.values()), new Set(project.modules.map(m => local(project, m.source))));
			yield { id, diagnostics, missing, limited };
		}
	}
}
