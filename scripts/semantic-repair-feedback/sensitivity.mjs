// Post-hoc only. Expected counts under uniform sampling without replacement.
// Linearity of expectation does not require independent cases.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { score } from './score.mjs';

export function miss(n, failures, k) {
	assert([n, failures, k].every(Number.isSafeInteger));
	assert(0 <= failures && failures <= n && 0 <= k && k <= n);
	if (k > n - failures) return 0;
	let p = 1;
	for (let i = 0; i < k; i++) p *= (n - failures - i) / (n - i);
	return p;
}

export function sensitivity(cases) {
	const wrong = cases.filter(r => r.behavior === false);
	const correct = cases.filter(r => r.behavior === true);
	return {
		unavailable: cases.length - correct.length - wrong.length,
		correct: correct.length, wrong: wrong.length,
		correctWithFacts: correct.filter(r => r.facts === true).length,
		correctWithUnknown: correct.filter(r => r.facts === null).length,
		correctWithConflict: correct.filter(r => r.facts === false).length,
		expectedWrongAccepted: [1, 4, 16, 64, 256].map(k => {
			let values = 0, traces = 0, combined = 0;
			for (const { full, facts } of wrong) {
				values += miss(full.trials, full.value, k);
				const p = miss(full.trials, full.failed, k);
				traces += p;
				if (facts === true) combined += p;
			}
			return { k, values, traces, combined };
		}),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	assert.equal(process.argv.length, 3);
	const report = score(process.argv[2]);
	console.log(JSON.stringify(Object.fromEntries(Object.entries(report.groups)
		.map(([name, { cases }]) => [name, sensitivity(cases)]))));
}
