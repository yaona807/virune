// One trial per criterion per direction. Pool (criterion, site) pairs,
// so longer functions have more weight. A target always includes itself.
// The hand labels describe the source at 666d3ac9cb701151508c4c947169fad7380b4a30.
// From the built repository root, extract only the trusted source project:
//   pinned=$(mktemp -d)
//   git archive 666d3ac9cb701151508c4c947169fad7380b4a30 selfhost/mvp | tar -x -C "$pinned"
//   node scripts/semantic-intelligence/measure-sites.mjs "$pinned/selfhost/mvp"
// Never implicitly score the moving checkout against these fixed labels.
import assert from 'node:assert/strict';
import { checkedReturns, score } from './measure-returns.mjs';
import { sliceAt } from './return-slice.mjs';
import { siteCases } from './site-cases.mjs';

function trials(modules, direction) {
	const rows = [];
	for (const { file, sha256, name, needs } of siteCases) {
		const module = modules.find(m => m.file === file);
		assert.equal(module?.sha256, sha256, 'Source differs from hand labels for ' + file);
		const result = module.results.find(row => row.name === name);
		assert.equal(result?.status, 'normal-returns', result?.reason);
		const lines = Object.keys(needs).map(Number);
		assert.deepEqual(result.facts.map(site => site.line), lines);
		for (const criterion of result.facts) {
			const { line, kind } = criterion;
			assert.ok(needs[line].every(n => n !== line && lines.includes(n)));
			const required = lines.filter(n => n === line ||
				(direction === 'backward' ? needs[line].includes(n) : needs[n].includes(line)));
			function query(includeControl) {
				return { lines: sliceAt(result, criterion, direction, { includeControl }).sites.map(site => site.line) };
			}
			rows.push({
				name, line, kind, required, whole: { lines },
				position: { lines: lines.filter(n => direction === 'backward' ? n <= line : n >= line) },
				data: query(false), dataAndControl: query(true),
			});
		}
	}
	return rows;
}

function report(rows) {
	const strategies = ['whole', 'position', 'data', 'dataAndControl'];
	return Object.fromEntries(strategies.map(mode => [mode, score(rows, mode, 'lines', 'required')]));
}

// Include even one-site functions here. Each supported function contributes
// one equally weighted reduction, regardless of how many criteria it has.
function sizes(functions, onlyReturns) {
	let trials = 0, total = 0, selected = 0, unchanged = 0, sum = 0;
	for (const result of functions) {
		const criteria = result.facts.filter(site => !onlyReturns || site.kind === 'return');
		const before = criteria.length * result.facts.length;
		const after = criteria.reduce((n, site) => n + sliceAt(result, site, 'backward').sites.length, 0);
		trials += criteria.length;
		total += before;
		selected += after;
		if (before === after) unchanged++;
		sum += (before - after) / before;
	}
	return { trials, total, selected, unchanged, meanFunctionReduction: sum / functions.length };
}

const args = process.argv.slice(2);
if (args.length !== 1) {
	throw new Error('Expected the pinned selfhost/mvp directory from 666d3ac9cb701151508c4c947169fad7380b4a30');
}
const modules = await checkedReturns(args[0]);
const results = modules.flatMap(m => m.results);
const supported = results.filter(f => f.status !== 'unknown');
const backward = trials(modules, 'backward');
const forward = trials(modules, 'forward');
const returns = backward.filter(row => row.kind === 'return');
process.stdout.write(JSON.stringify({
	functions: results.length, unknown: results.length - supported.length,
	supportedSites: supported.reduce((n, f) => n + f.facts.length, 0),
	labeledFunctions: siteCases.length, labeledSites: backward.length, labeledReturns: returns.length,
	backward: report(backward), forward: report(forward), singleReturn: report(returns),
	allSupported: { backward: sizes(supported, false), singleReturn: sizes(supported, true) },
	trials: { backward, forward },
}, null, 2) + '\n');
