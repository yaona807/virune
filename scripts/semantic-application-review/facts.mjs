import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { body, caller, cases, domain, manifest, methods, paths, providers, sha, subjectsSha256, supplier } from './subjects.mjs';

export function collect(dir) {
	const digests = {};
	let modelSha256;
	const rows = cases.map(subject => ({ subject }));
	for (const method of methods) {
		const bytes = readFileSync(join(dir, method + '.json'));
		const data = JSON.parse(bytes);
		assert(data.schemaVersion === 1 && data.experimental === true && data.method === method);
		assert.equal(data.subjectsSha256, subjectsSha256);
		assert.match(data.modelSha256, /^[a-f0-9]{64}$/u);
		modelSha256 ??= data.modelSha256;
		assert.equal(modelSha256, data.modelSha256);
		assert.deepEqual(data.rows.map(r => r.id), cases.map(r => r.id));
		data.rows.forEach(({ observation }, i) => { rows[i][method] = observation; });
		digests[method] = sha(bytes);
	}
	return { subjectsSha256, modelSha256, digests, rows };
}

// This is a deliberately weak baseline on the generator's fixed grammar.
// No attempt to resolve the alias by spelling.
export function spelling(source, root) {
	const part = source.split('pub fn ' + root + '(');
	if (part.length !== 2) return null;
	return /^  return ([a-z]+)\(amount\)$/mu.exec(part[1].split('\n}')[0])?.[1] ?? null;
}

// Supplemental syntax-only control. Literal matching on this one grammar
// cannot handle shadowing, re-exports or general Virune source.
export function importLine(source, root) {
	const alias = spelling(source, root);
	if (!alias) return null;
	const lines = source.split('\n');
	const found = providers.filter(name => lines.includes('import { settle as ' + alias + ' } from "./' + name + '.virune"'));
	return found.length === 1 ? found[0] : null;
}

const known = targets => Array.isArray(targets) && targets.length === 1 && providers.some(name => supplier(name) === targets[0]);
const difference = (a, b) => a === null || b === null ? null : !equal(a, b);
export function checkedTarget(row, evidence) {
	if (!evidence || evidence.prototype !== 'checked-project-review-probe-v1') return null;
	// Absence of a delta is meaningful here only for this fixed shape with
	// exactly one checked call per entry function and no provider calls.
	for (const [side, entry] of [['base', row.before], ['head', row.head]]) {
		const closure = paths.map(path => [path, sha(path === 'src/main.virune' ? entry : body)]);
		if (!equal(evidence.experimentalCheckedSourceClosure?.[side], closure) ||
			evidence.sourceSha256?.[side] !== sha(JSON.stringify(closure)) ||
			evidence.experimentalProjectConfiguration?.[side]?.manifestSha256 !== sha(manifest) ||
			!equal(evidence.coverage?.[side], { functions: 8, knownDistinctEdges: 4, unresolvedCallSites: {} })) return null;
	}
	if (!equal(evidence.added, []) || !equal(evidence.removed, []) || !Array.isArray(evidence.observedDirectTargetChanges)) return null;
	const changes = evidence.observedDirectTargetChanges.filter(item => item.caller === caller(row));
	if (!changes.length) return false;
	if (changes.length !== 1 || !known(changes[0].removed) || !known(changes[0].added)) return null;
	return equal(changes[0].removed, changes[0].added) ? null : true;
}

export function valuesValid(values) {
	return Array.isArray(values) && values.length === domain.length && values.every(Number.isSafeInteger);
}

export function classify({ subject, check, editor, api, evidence, local }) {
	const { id, root, before, head } = subject;
	const diagnostic = check && ['base', 'head'].every(side => equal(check[side]?.reached, paths))
		? check.head.diagnostics.some(d => d.severity === 'error') : null;
	const ready = diagnostic === false && !check.base.diagnostics.some(d => d.severity === 'error');
	const apiReady = api && [api.base, api.head].every(x => x?.schemaVersion === 1 &&
		equal(x.modules.map(m => 'src/' + m.path).sort(), paths));
	const flags = {
		source: before !== head,
		spelling: difference(spelling(before, root), spelling(head, root)),
		importLine: difference(importLine(before, root), importLine(head, root)),
		diagnostic,
		api: apiReady ? difference(api.base, api.head) : null,
		editor: ready && known(editor?.base) && known(editor?.head) ? difference(editor.base, editor.head) : null,
		evidence: ready ? checkedTarget(subject, evidence) : null,
		implementation: ready && evidence ? evidence.implementationTextChanged.includes(caller(subject)) : null,
	};
	const prices = ready && valuesValid(local?.base?.values) && valuesValid(local?.head?.values)
		? { base: local.base.values, head: local.head.values } : null;
	return { id, flags, prices };
}
