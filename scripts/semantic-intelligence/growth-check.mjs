// A controlled intervention on trusted sources, separate from prediction.
// Add just the field name with type Int. The historical type can itself
// depend on a declaration introduced later. Never run the program.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { recordDeclarationSpanOf, syntaxStartOf } from '../../packages/compiler/dist/src/syntax/syntax-metadata.js';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { checkFixture } from './measure-calls.mjs';

export const pathOf = (project, source) => relative(project.root, source.path).split(sep).join('/');

export function records(project) {
	const result = new Map();
	for (const { source, ast } of project.modules) {
		for (const declaration of ast.declarations) {
			if (declaration.kind !== 'RecordDeclaration') continue;
			const id = pathOf(project, source) + '#' + declaration.name;
			assert.ok(!result.has(id), 'Ambiguous record');
			result.set(id, { source, declaration });
		}
	}
	return result;
}

// Attribute a diagnostic to the enclosing top-level declaration. Reject
// missing metadata rather than guessing from an earlier named function.
function enclosing(module, offset) {
	const declarations = module.ast?.declarations;
	if (!declarations || declarations.some(d => syntaxStartOf(d) === undefined)) return;
	const owner = declarations.findLast(d => syntaxStartOf(d) <= offset);
	if (owner?.kind === 'FunctionDeclaration') return owner.name;
}

export async function checkAddition(project, owner, field) {
	assert.match(field, /^[A-Za-z_][A-Za-z0-9_]*$/u, 'Expected a field identifier');
	assert.ok(!project.diagnostics.some(d => d.severity === 'error'), 'Expected a checked baseline');
	const record = records(project).get(owner);
	assert.ok(record, 'Unknown record');
	const { source, declaration } = record;
	assert.ok(!declaration.fields.some(f => f.name === field), 'Field already present');
	const end = recordDeclarationSpanOf(declaration).end.offset;
	assert.equal(source.text[end], '}', 'Expected a complete declaration range');
	const files = { 'virune.json': JSON.stringify(project.config) };
	for (const module of project.modules) files[pathOf(project, module.source)] = module.source.text;
	files[pathOf(project, source)] = source.text.slice(0, end) + '\n' + field + ': Int\n' + source.text.slice(end);

	const changed = await checkFixture(files, project.root);
	const modules = new Map(changed.modules.map(m => [m.source.id, m]));
	const errors = changed.diagnostics.filter(d => d.severity === 'error');
	const sites = [];
	for (const { code, span, message } of errors) {
		const module = modules.get(span.fileId);
		const offset = span.start.offset;
		const fn = module && enclosing(module, offset);
		if (code !== 'L2027' || message !== 'Missing record field ' + field || !fn) {
			return { status: 'unknown', reason: 'unattributed-or-other-error', code, offset };
		}
		sites.push({ caller: pathOf(changed, module.source) + '#' + fn, offset });
	}
	if (changed.diagnostics.length >= 100 || changed.modules.some(m => m.diagnostics.length >= 100)) {
		return { status: 'unknown', reason: 'possible-diagnostic-limit' };
	}
	const after = records(changed).get(owner)?.declaration;
	assert.deepEqual(after?.fields.map(f => f.name), [...declaration.fields.map(f => f.name), field]);
	return { status: 'checked', sites, functions: [...new Set(sites.map(s => s.caller))].sort() };
}

// Reproduction uses a local, trusted export of the selected parent.
// Verify the complete input set before handing any text to the compiler.
export async function historicalProject(directory, expected) {
	const read = await createLocalProjectReader(directory);
	const names = (await readdir(resolve(directory, 'src'))).filter(f => f.endsWith('.virune')).map(f => 'src/' + f);
	const hash = value => createHash('sha256').update(value).digest('hex');
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const files = {};
	const digests = [];
	for (const file of [...names, 'virune.json'].sort()) {
		const bytes = await read(resolve(directory, file));
		digests.push([file, hash(bytes)]);
		files[file] = decoder.decode(bytes);
	}
	assert.equal(hash(JSON.stringify(digests)), expected, 'Use the pinned parent sources');
	return checkFixture(files, resolve(directory));
}
