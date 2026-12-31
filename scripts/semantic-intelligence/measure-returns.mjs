// Run from the built repository root. Only the three trusted checkouts
// below are read. Do not evaluate any generated Virune code.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject, compileSource } from '@virune/compiler/experimental';
import { createLocalProjectReader } from '../semantic-local-project-reader.mjs';
import { returnCases } from './return-cases.mjs';
import { returnDependencies, sliceReturns } from './return-slice.mjs';

const ratio = (n, d) => d ? n / d : null;

export function score(rows, mode, field, truth) {
	let tp = 0, fp = 0, fn = 0, total = 0;
	for (const row of rows) {
		const found = new Set(row[mode][field]);
		const expected = new Set(row[truth]);
		tp += found.intersection(expected).size;
		fp += found.difference(expected).size;
		fn += expected.difference(found).size;
		total += row.whole[field].length;
	}
	return {
		total, tp, fp, fn, precision: ratio(tp, tp + fp), retention: ratio(tp, tp + fn),
		reduction: ratio(total - tp - fp, total),
	};
}

function authored() {
	const rows = returnCases.map(({ name, source, all, required, inputs }) => {
		const module = compileSource({ id: 1, path: name + '.virune', text: source + '\n' }, { emit: false });
		const [result] = returnDependencies(module);
		if (result.status === 'unknown') return result;
		assert.deepEqual(result.facts.map(site => site.line), all);
		function select(includeControl) {
			const slice = sliceReturns(result, { includeControl });
			return { lines: slice.sites.map(site => site.line), parameters: slice.parameters };
		}
		return {
			name, required, inputs, whole: { lines: all, parameters: result.parameters },
			data: select(false), dataAndControl: select(true),
		};
	});
	const known = rows.filter(row => row.status !== 'unknown');
	const scores = {};
	for (const mode of ['whole', 'data', 'dataAndControl']) {
		scores[mode] = {
			sites: score(known, mode, 'lines', 'required'),
			parameters: score(known, mode, 'parameters', 'inputs'),
		};
	}
	return { unknown: rows.length - known.length, scores, rows };
}

export async function checkedReturns(directory) {
	const read = await createLocalProjectReader(directory);
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const project = await buildProject(directory, {
		write: false, host: { readFile: async path => decoder.decode(await read(path)) },
	});
	const error = project.diagnostics.find(d => d.severity === 'error');
	if (error || !project.modules.length) throw new Error('Invalid project ' + directory + ' ' + (error?.code ?? ''));
	return project.modules.map(module => ({
		file: relative(project.root, module.source.path).split(sep).join('/'),
		sha256: createHash('sha256').update(module.source.text).digest('hex'),
		results: returnDependencies(module),
	}));
}

// Project totals are a coverage and size experiment. No precision claim
// for unlabeled functions. Count the first reason for each abstention.
async function observe(directory) {
	const firstReasons = {};
	const checked = [];
	const sources = [];
	let unknown = 0, total = 0, retained = 0;
	for (const { file, sha256, results } of await checkedReturns(directory)) {
		sources.push([file, sha256]);
		for (const result of results) {
			if (result.status === 'unknown') {
				firstReasons[result.reason] = (firstReasons[result.reason] ?? 0) + 1;
				unknown++;
				continue;
			}
			const { name, parameters, sites } = sliceReturns(result);
			total += result.facts.length;
			retained += sites.length;
			checked.push({ file, name, parameters, total: result.facts.length, lines: sites.map(site => site.line) });
		}
	}
	return {
		functions: unknown + checked.length, unknown, unknownRate: ratio(unknown, unknown + checked.length),
		firstReasons, total, retained, reduction: ratio(total - retained, total), sources, checked,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const report = { authored: authored() };
	for (const directory of ['examples/user-directory', 'selfhost/kernel', 'selfhost/mvp']) {
		report[directory] = await observe(directory);
	}
	process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}
