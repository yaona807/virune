// Rebuild the bounded reviewer displays from only the pinned Git blobs,
// predictions and observed probe. No omission labels or model answers.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pairs, sha, corpusSha256 } from './inputs.mjs';
import { git } from './local-git.mjs';

export function assignments() {
	const study = pairs.filter(row => row.group === 'reserved').sort((a, b) => a.edits.length - b.edits.length);
	const id = row => sha('packet-2026:' + row.pr).slice(0, 10);
	const key = row => sha('presentation-2026:' + row.id);
	const plan = [];
	for (let i = 0; i < study.length; i += 2) {
		const coin = parseInt(sha('arm-2026:' + id(study[i]) + id(study[i + 1])).slice(0, 2), 16) % 2;
		for (const j of [0, 1]) {
			const row = study[i + j];
			plan.push({ id: id(row), pr: row.pr, block: i / 2 + 1, m: row.edits.length, arm: j === coin ? 'E' : 'C' });
		}
	}
	return plan.sort((a, b) => key(a) < key(b) ? -1 : 1);
}

function changes(pair, path) {
	const flags = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color',
		'--diff-algorithm=myers', '--indent-heuristic', '--inter-hunk-context=0', '-U0',
		pair.base, pair.head, '--', 'selfhost/mvp/' + path];
	const lines = [];
	let old, next;
	for (const line of git(['diff', ...flags]).toString().split('\n')) {
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
		if (hunk) {
			old = Number(hunk[1]);
			next = Number(hunk[2]);
		} else if (old !== undefined && line && !line.startsWith('\\')) {
			assert(line[0] === '+' || line[0] === '-');
			const text = line.slice(1).replace(/\r+$/u, '').replaceAll('\t', '  ')
				.replace(/[\p{C}\p{Z}]/gu, ch => ch === ' ' ? ch : '�');
			lines.push(line[0] + (line[0] === '-' ? old++ : next++) + ' ' + text);
		}
	}
	const [added, removed] = git(['diff', '--numstat', ...flags]).toString().split('\t');
	assert.equal(lines.length, Number(added) + Number(removed));
	return lines;
}

export function excerpt(lines, cap, alternate) {
	const kept = new Set();
	for (let i = 0; i < lines.length; i++) {
		const j = alternate ? (i % 2 === 0 ? i / 2 : lines.length - (i + 1) / 2) : i;
		const size = Buffer.byteLength(lines[j]) + 1;
		if (size <= cap) {
			kept.add(j);
			cap -= size;
		}
	}
	return lines.filter((_, i) => kept.has(i));
}

function supplement(pair, record, directory) {
	const bytes = readFileSync(join(directory, pair.pr + '-probe.json'));
	assert.equal(sha(bytes), record.observations.probe.sha256);
	const result = JSON.parse(bytes);
	if (result.status !== 'observed') return ['Checked observations unavailable.'];
	const paths = pair.edits.map(([path]) => path);
	const details = [];
	for (const row of result.facts.probe.observedDirectTargetChanges) {
		const [source, caller] = row.caller.split('#');
		const i = paths.indexOf(source);
		if (i < 0) continue;
		for (const [op, sign] of [['added', '+'], ['removed', '-']]) {
			for (const target of row[op]) {
				const [path, callee] = target.split('#');
				const j = paths.indexOf(path);
				if (j >= 0 && i !== j) details.push(`F${i + 1} ${caller} ${sign}> F${j + 1} ${callee}`);
			}
		}
	}
	const shown = excerpt(details.sort(), 1200, false);
	return [`Checked target changes (${details.length - shown.length} hidden)`, ...shown];
}

function render({ id, pr, m, arm }, record, directory) {
	const pair = pairs.find(item => item.pr === pr);
	const keys = arm === 'E' ? ['A', 'I', 'L', 'S'] : ['A', 'I', 'L'];
	const lines = [
		`Case ${id} | one independent omission per file, all other proposed edits stay. Both ordinary entry checks clean.`,
		'Predict chance of any new compiler error from each omission, percent. First maximum is the one check.',
		'A public API change, I changed imports, L count changed for a named import between edited files (either endpoint). ? unavailable.',
	];
	if (arm === 'E') lines.push('S observed checked target added/removed across edited files (either endpoint, common callers only). Partial. No signal does not mean safe.');
	lines.push('These flags are not labels. Only configured entry is checked. No behavior claim. Inert partial diff follows.');
	assert.equal(record.candidates.length, m);
	for (const [i, row] of record.candidates.entries()) {
		const { path, kind } = row;
		assert.deepEqual(pair.edits[i], [path, row.lines]);
		const flags = keys.map(key => key + (row[key] ?? '?')).join(' ');
		const patch = changes(pair, path);
		const shown = excerpt(patch, Math.floor(4800 / m), true);
		lines.push(`F${i + 1} ${path} ${kind} churn ${row.lines} ${flags} | -U0 excerpt ${shown.length}/${patch.length} lines, ${patch.length - shown.length} hidden`, ...shown);
	}
	if (arm === 'E') lines.push(...supplement(pair, record, directory));
	return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [signals, directory, output, ...extra] = process.argv.slice(2);
	assert(output && !extra.length);
	const data = JSON.parse(readFileSync(signals));
	assert.equal(data.corpusSha256, corpusSha256);
	assert.equal(data.phase, 'signals');
	const plan = assignments();
	assert.equal(plan.length, data.records.length);
	mkdirSync(output, { mode: 0o700 });
	const write = (name, value) => writeFileSync(join(output, name), value, { flag: 'wx', mode: 0o600 });
	for (const row of plan) {
		const record = data.records.find(item => item.pr === row.pr);
		row.available = record.eligible;
		if (!row.available) continue;
		const packet = render(row, record, directory);
		write(row.id + '.txt', packet);
		row.bytes = Buffer.byteLength(packet);
		row.sha256 = sha(packet);
	}
	write('index.json', JSON.stringify(plan) + '\n');
}
