import assert from 'node:assert/strict';
import { relative, resolve, sep } from 'node:path';
import { compileSource } from '@virune/compiler';
import { buildProject } from '@virune/compiler/experimental';
import { compareExperimentalDiscardCounts } from '../semantic-discard-evidence.mjs';
import { digest, programs, stem } from './subjects.mjs';

const entry = 'src/main.virune';
const root = resolve(sep, 'fixed-repairs');
const codes = check => check.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
const compile = text => compileSource({ id: 1, path: entry, text }, { platform: 'neutral', emit: false });

export function inspectSuggestion() {
	const rejected = compile(stem);
	assert.deepEqual(codes(rejected), ['L2097']);
	const diagnostic = rejected.diagnostics.find(d => d.code === 'L2097');
	assert.equal(diagnostic.fixes.length, 1);
	const [fix] = diagnostic.fixes;
	assert.equal(fix.kind, 'insert');
	assert.equal(fix.id, 'discard-must-use-value');
	const offset = fix.span.start.offset;
	const after = stem.slice(0, offset) + fix.text + stem.slice(offset);
	assert.equal(after, programs.find(p => p.id === 'insert').text);
	assert.deepEqual(codes(compile(after)), []);
	return {
		base: 'rejected', code: diagnostic.code, id: fix.id, offset, text: fix.text,
		beforeSha256: digest(stem), afterSha256: digest(after),
	};
}

function checkedHeader(module) {
	const { ast, semantic } = module;
	const fn = ast.declarations.find(d => d.kind === 'FunctionDeclaration' && d.public && d.name === 'finish');
	if (!fn) return false;
	const type = semantic.arena.get(semantic.symbols.get(fn.symbolId).typeId);
	return type.kind === 'function' && !type.async && !type.typeParameters.length && !type.parameters.length
		&& type.result === semantic.arena.int && type.effects.length === 1 && type.effects[0] === 'JavaScript';
}

export async function observeCandidate({ group, id, text }) {
	const tree = { [entry]: text, 'virune.json': '{"platform":"neutral"}' };
	const project = await buildProject(root, { write: false, host: { async readFile(path) {
		const key = relative(root, path).split(sep).join('/');
		assert.ok(Object.hasOwn(tree, key), 'Expected fixed in-memory files');
		return tree[key];
	} } });
	const errors = codes(project);
	const row = { group, id, sha256: digest(text), errors };
	if (errors.length) return { ...row, unavailable: 'check' };
	assert.equal(project.modules.length, 1);
	// The rejected stem is never compared. Read the candidate alone by
	// supplying it twice to the side-table observer. No change is inferred.
	const observation = compareExperimentalDiscardCounts(project, project);
	const sites = observation.rows.flatMap(r => r.before.sites);
	const finish = observation.rows.find(r => r.key === entry + '#finish');
	return {
		...row, header: checkedHeader(project.modules[0]),
		all: sites.length, required: sites.filter(s => s.checkedMustUse === 'yes').length,
		inFinish: finish?.before.required ?? null,
		unknown: sites.filter(s => s.checkedMustUse === 'unknown').length,
		recordSha256: digest(JSON.stringify(observation)),
	};
}
