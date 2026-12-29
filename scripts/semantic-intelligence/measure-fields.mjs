// From the repository root after npm run build. Optional argument: trusted
// local copy of selfhost/mvp at 58ebdc9, to measure the two transport records.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createProjectSemanticIndex } from '../../packages/language-server/dist/src/analysis/semantic-index.js';
import { positionToOffset } from '../../packages/language-server/dist/src/analysis/position.js';
import { realCases } from './call-cases.mjs';
import { checkLocalProject } from './call-query.mjs';
import { applicationRoles, fieldFixture, fixtureRoles, transport } from './field-cases.mjs';
import { indexFieldUses, queryFieldUses } from './field-uses.mjs';
import { checkFixture } from './measure-calls.mjs';

const file = (project, path) => relative(project.root, path).split(sep).join('/');
const pair = (caller, field) => caller + ' -> ' + field;
const operations = ['select', 'init', 'override', 'carry', 'pattern'];

// Give text the function inventory. Interpolations, comments, lambda
// bodies and ordinary strings are all searchable. No owner information.
function textPairs(project, fields, functions) {
	const names = Object.groupBy(fields, f => f.slice(f.lastIndexOf('.') + 1));
	const found = new Set();
	const seen = new Set();
	for (const { source } of project.modules) {
		const path = file(project, source.path);
		const starts = [...source.text.matchAll(/(?:^|\n)(?:pub |internal )?(?:async )?fn (\w+)/gu)];
		for (const [i, start] of starts.entries()) {
			const caller = path + '#' + start[1];
			if (!functions.has(caller)) continue;
			seen.add(caller);
			const body = source.text.slice(start.index, starts[i + 1]?.index);
			for (const [, name] of body.matchAll(/\.\s*(\w+)/gu)) {
				for (const field of names[name] ?? []) found.add(pair(caller, field));
			}
		}
	}
	assert.deepEqual(seen, functions, 'Text baseline missed a function boundary');
	return found;
}

// Include a stronger projection baseline: require a dot before the editor's
// reported location. The editor itself offers references, not operations.
async function editorPairs(project, fields, functions) {
	const { root, modules } = project;
	const editor = await createProjectSemanticIndex({
		root, modulesByPath: new Map(modules.map(m => [m.source.path, m])),
		sourcesById: new Map(modules.map(m => [m.source.id, m.source])),
	});
	const named = s => file(project, s.modulePath) + '#' + s.name;
	const refs = new Set();
	const dotted = new Set();
	for (const symbol of editor.symbols.values()) {
		if (symbol.kind !== 'field') continue;
		const field = named(editor.symbols.get(symbol.containerKey)) + '.' + symbol.name;
		if (!fields.has(field)) continue;
		for (const hit of editor.references(symbol.key, false)) {
			const caller = editor.symbols.get(hit.containerKey);
			if (caller?.kind !== 'function' || !functions.has(named(caller))) continue;
			const key = pair(named(caller), field);
			refs.add(key);
			const { source } = editor.moduleForUri(hit.uri);
			const start = positionToOffset(source, hit.range.start);
			if (/\.\s*$/u.test(source.text.slice(0, start))) dotted.add(key);
		}
	}
	return { refs, dotted };
}

function score(expected, found) {
	const tp = expected.intersection(found).size;
	return {
		tp, fp: found.size - tp, fn: expected.size - tp,
		precision: found.size ? tp / found.size : null,
		recall: expected.size ? tp / expected.size : null,
		missed: [...expected.difference(found)].sort(), extra: [...found.difference(expected)].sort(),
	};
}

export async function measureFields(project, labels, { files, owner = '', subset, prefix = '' } = {}) {
	const index = indexFieldUses(project);
	let functions = index.functions;
	if (files) {
		const actual = {};
		for (const { source } of project.modules) {
			const path = file(project, source.path);
			if (Object.hasOwn(files, path)) actual[path] = createHash('sha256').update(source.text).digest('hex');
		}
		assert.deepEqual(actual, files, 'Use pinned field sources');
		functions = new Set([...functions].filter(id => Object.hasOwn(files, id.slice(0, id.lastIndexOf('#')))));
	}
	const fields = new Set(subset ? subset.map(f => owner + f) : index.fields.keys());
	const text = textPairs(project, fields, functions);
	const { refs, dotted } = await editorPairs(project, fields, functions);
	const roles = {};
	const mentions = new Set();
	const explicit = new Set();
	for (const operation of operations) {
		const expected = new Set();
		for (const [caller, row] of Object.entries(labels)) {
			assert.ok(functions.has(prefix + caller));
			for (const field of row[operation] ?? []) {
				assert.ok(fields.has(owner + field));
				expected.add(pair(prefix + caller, owner + field));
			}
		}
		const found = new Set();
		for (const field of fields) {
			for (const { caller } of queryFieldUses(index, field, operation).matches) {
				if (functions.has(caller)) found.add(pair(caller, field));
			}
		}
		if (operation !== 'carry') {
			for (const key of expected) mentions.add(key);
			for (const key of found) explicit.add(key);
		}
		roles[operation] = operation === 'select'
			? { text: score(expected, text), references: score(expected, refs), dotted: score(expected, dotted), checked: score(expected, found) }
			: score(expected, found);
	}
	const gaps = index.unknown.filter(g => functions.has(g.caller));
	const uncertain = new Set(gaps.map(g => g.caller));
	return {
		functions: functions.size, fields: fields.size, functionsWithGaps: uncertain.size,
		gapRate: uncertain.size / functions.size, gaps, roles,
		explicit: { references: score(mentions, refs), checked: score(mentions, explicit) },
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const result = { synthetic: await measureFields(await checkFixture(fieldFixture), fixtureRoles) };
	for (const { directory, sha256 } of realCases) {
		const project = await checkLocalProject(directory);
		assert.equal(project.modules.length, 1);
		result[directory] = await measureFields(project, applicationRoles[directory], {
			files: { 'src/main.virune': sha256 }, owner: 'src/main.virune#', prefix: 'src/main.virune#',
		});
	}
	if (process.argv[2]) result.transport = await measureFields(await checkLocalProject(process.argv[2]), transport.roles, {
		files: transport.files, owner: transport.owner, subset: transport.fields,
	});
	process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
