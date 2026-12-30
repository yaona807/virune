// Trusted local observations only. Reconstruct both rounds before scoring.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { sha, tasks } from './programs.mjs';
import { domain } from './trials.mjs';
import { oracle } from './contract.mjs';
import { groups } from './subjects.mjs';
import { allocation, materials } from './packets.mjs';
import { expand, results } from './results.mjs';
import { measure, screen, transitions } from './measure.mjs';

export function edits(a, b) {
	const x = a.split('\n'), y = b.split('\n');
	let prev = Array(y.length + 1).fill(0);
	for (const line of x) {
		const here = [0];
		for (const [j, s] of y.entries()) {
			here.push(line === s ? prev[j] + 1 : Math.max(prev[j + 1], here[j]));
		}
		prev = here;
	}
	return x.length + y.length - 2 * prev.at(-1);
}

export function binomial(c, e) {
	const n = c + e;
	let count = 1, sum = 1;
	for (let i = 1; i <= Math.min(c, e); i++) {
		count = count * (n - i + 1) / i;
		sum += count;
	}
	return Math.min(1, 2 * sum / (2 ** n));
}

const sum = (rows, select) => rows.reduce((n, row) => n + Number(select(row)), 0);
const summary = rows => ({
	n: rows.length, unavailable: sum(rows, r => r.behavior === null), behavior: sum(rows, r => r.behavior === true),
	coverage: sum(rows, r => r.coverage === true), facts: sum(rows, r => r.facts === true),
	unknownFacts: sum(rows, r => r.facts === null), joint: sum(rows, r => r.joint),
});

function evaluate(data) {
	const { rows, ...meta } = data;
	const cases = rows.map(measure);
	const screens = Object.fromEntries(Object.keys(cases[0].screens).map(key => [key, screen(cases, key)]));
	return { ...meta, summary: summary(cases), screens, cases };
}

function decisions(raw, groups) {
	const responses = JSON.parse(readFileSync(new URL('./responses.json', import.meta.url)));
	const first = new Map(materials());
	const revision = new Map(materials(raw.initial));
	assert.deepEqual(responses.map(r => r.id), [...first.keys()]);
	const indexed = (list, id) => list.find(r => r.id === id);
	return allocation().map(({ id, block, arm }) => {
		const record = indexed(responses, id);
		const a = indexed(raw.initial.rows, id), b = indexed(raw.revision.rows, id);
		const before = indexed(groups.initial.cases, id), after = indexed(groups.revision.cases, id);
		const task = indexed(tasks, id);
		assert.deepEqual(a.base, b.base);
		assert.equal(record.action, a.head === b.head ? 'keep' : 'replace');
		for (const [key, text] of [['initial', first.get(id)], ['revision', revision.get(id)]]) {
			assert.equal(record[key].displaySha256, sha(text), 'Presentation changed for ' + id);
			assert(Number.isFinite(record[key].seconds) && record[key].seconds >= 0);
		}
		const onTime = record.initial.seconds <= 180 && record.revision.seconds <= 180;
		const v1 = expand(a.full.head, domain.length), v2 = expand(b.full.head, domain.length);
		const change = transitions(domain.map(input => oracle(task, input)), v1, v2);
		const lines = edits(a.head, b.head);
		const scopeOnly = lines > 0 && before.facts === null && after.facts === true
			&& before.behavior === true && after.behavior === true && same(v1, v2);
		return {
			id, block, arm, lines, onTime, scopeOnly, change,
			initialBytes: Buffer.byteLength(first.get(id)), feedbackBytes: Buffer.byteLength(revision.get(id)),
			initialSuccess: before.joint && record.initial.seconds <= 180, finalSuccess: after.joint && onTime,
			netBehavior: Number(after.behavior === true) - Number(before.behavior === true),
			regression: before.behavior === true && after.behavior !== true,
			unavailableOrLate: !onTime || after.behavior === null || after.facts === null,
		};
	});
}

export function compare(choices) {
	const arms = {};
	for (const arm of ['C', 'E']) {
		const rows = choices.filter(r => r.arm === arm);
		arms[arm] = { n: rows.length };
		for (const key of ['initialSuccess', 'finalSuccess', 'scopeOnly', 'lines', 'initialBytes', 'feedbackBytes',
			'netBehavior', 'regression', 'unavailableOrLate']) arms[arm][key] = sum(rows, r => r[key]);
	}
	let controlOnly = 0, evidenceOnly = 0;
	for (const block of new Set(choices.map(r => r.block))) {
		const winners = choices.filter(r => r.block === block && r.finalSuccess);
		if (winners.length === 1) {
			if (winners[0].arm === 'C') controlOnly++;
			else evidenceOnly++;
		}
	}
	const { C, E } = arms;
	return {
		arms, evidenceOnly, controlOnly, twoSided: binomial(controlOnly, evidenceOnly),
		positive: evidenceOnly > controlOnly && E.netBehavior > C.netBehavior
			&& E.regression <= C.regression && E.unavailableOrLate <= C.unavailableOrLate,
	};
}

export function score(dir) {
	const raw = {}, report = {};
	for (const name of groups) {
		raw[name] = results(dir, name, ['static', 'smoke', 'full']);
		assert.equal(raw[name].modelSha256, raw.pilot.modelSha256);
		assert.equal(raw[name].stubSha256, raw.pilot.stubSha256);
		report[name] = evaluate(raw[name]);
	}
	const choices = decisions(raw, report);
	const bothImproved = ['initial', 'revision'].every(name => {
		const { both, smoke } = report[name].screens;
		return !both.unavailableBehavior && both.wrongAccepted < smoke.wrongAccepted
			&& !both.correctRejected && !both.correctUnknown;
	});
	return { schemaVersion: 1, experimental: true, groups: report, choices, paired: compare(choices), bothImproved };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	assert.equal(process.argv.length, 3);
	console.log(JSON.stringify(score(process.argv[2])));
}
