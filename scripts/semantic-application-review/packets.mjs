// Material for one presentation. No expected labels or reviewer decisions.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { body, cases, providers, sha, smoke } from './subjects.mjs';
import { classify, collect } from './facts.mjs';

export const allocation = JSON.parse(readFileSync(new URL('./allocation.json', import.meta.url)));
assert.deepEqual(allocation.map(a => a.id).sort(), cases.filter(r => r.group === 'reserved').map(r => r.id).sort());
assert(allocation.every(a => ['C', 'E'].includes(a.arm) && Number.isInteger(a.block)));
for (const block of new Set(allocation.map(a => a.block))) {
	assert.deepEqual(allocation.filter(a => a.block === block).map(a => a.arm).sort(), ['C', 'E']);
}

export function packet(row, arm) {
	assert(['C', 'E'].includes(arm));
	const { subject: { id, root, before, head }, check, evidence } = row;
	const { flags, prices } = classify(row);
	const errors = side => check ? check[side].diagnostics.filter(d => d.severity === 'error').map(d => d.code) : null;
	const view = [
		'Case ' + id + ' | Review only ' + root + '(units) in src/main.virune.',
		'Keep its original direct provider module AND every original returned price for integer units 0..63.',
		'Other functions may migrate. Integer division truncates toward zero. Report earliest wrong quantity.',
		'Identical provider code in ' + providers.map(name => 'src/' + name + '.virune').join(', '),
		body, 'BEFORE', before, 'PROPOSED', head,
		'Compiler errors before / proposed ' + JSON.stringify([errors('base'), errors('head')]),
		'Public API snapshot changed ' + (flags.api ?? 'unknown'),
		'Smoke [units, original, proposed] ' + (prices ? JSON.stringify(smoke.map(q => [q, prices.base[q], prices.head[q]])) : 'unavailable'),
	];
	if (arm === 'E') {
		view.push('Partial project evidence. Entry and import closure only. Checked direct identifiers only.');
		if (evidence) {
			view.push('Implementation text changed ' + JSON.stringify(evidence.implementationTextChanged));
			view.push('Observed target set changes ' + JSON.stringify(evidence.observedDirectTargetChanges));
			view.push('Coverage ' + JSON.stringify(evidence.coverage));
			if (flags.evidence === null) view.push('Insufficient evidence for this comparison.');
		} else view.push('Unavailable.');
		view.push('No runtime prices or indirect targets inferred. An empty delta does not establish safety.');
	}
	return view.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [dir, output, ...extra] = process.argv.slice(2);
	assert(dir && output && !extra.length);
	const data = collect(dir);
	mkdirSync(output, { mode: 0o700 });
	const put = (name, value) => writeFileSync(join(output, name), value, { flag: 'wx', mode: 0o600 });
	const entries = allocation.map(({ id, arm }) => {
		assert.match(id, /^[a-f0-9]{12}$/u);
		const text = packet(data.rows.find(r => r.subject.id === id), arm);
		put(id + '.txt', text);
		return { id, bytes: Buffer.byteLength(text), sha256: sha(text) };
	});
	put('index.json', JSON.stringify(entries) + '\n');
}
