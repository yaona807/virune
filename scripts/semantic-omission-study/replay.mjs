// Re-score one finished experiment offline. There is no path from this file
// into observe.mjs, and no need to trust these labels to regenerate them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pairs, corpusSha256, sha } from './inputs.mjs';
import { evaluate } from './score.mjs';
import { summarizeCosts, summarizeReviewer } from './secondary.mjs';

export const reference = JSON.parse(readFileSync(new URL('./reference.json', import.meta.url)));
const study = pairs.filter(item => item.group === 'reserved');

export function replay(ref) {
	assert.equal(ref.schemaVersion, 1);
	assert.equal(ref.corpusSha256, corpusSha256);
	const { modelSha256, signalsSha256, omissionsSha256 } = ref;
	const closure = index => {
		assert(Number.isSafeInteger(index) && index >= 0 && index < ref.closures.length);
		return ref.closures[index];
	};
	const signals = ref.signals.map(({ pr, head, flags }, i) => {
		const candidates = flags.map(([kind, outside, A, I, L, S], j) => {
			const [path, lines] = study[i].edits[j];
			const C = [A, I, L].includes(null) ? null : A + I + L;
			const E = C === null || S === null ? null : C + S;
			return { path, lines, kind, outside, D: 1, A, I, L, S, C, E };
		});
		const eligible = head !== null;
		return { pr, eligible, candidates, headReached: eligible ? closure(head) : [],
			baseErrors: eligible ? 0 : null, headErrors: eligible ? 0 : null };
	});
	const omissions = ref.omissions.map(({ pr, checks }, i) => ({
		pr, outcomes: checks.map((item, j) => item === null ? null : {
			path: study[i].edits[j][0], errorCount: item[0], reached: closure(item[1]),
		}),
	}));
	const report = {
		schemaVersion: 1, experimental: true, scope: 'configured-entry omission study',
		corpusSha256, modelSha256, signalsSha256, omissionsSha256, ...evaluate(study, signals, omissions),
	};
	assert.equal(sha(JSON.stringify(report) + '\n'), ref.scoreSha256);
	return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	assert.equal(process.argv.length, 2);
	const { cases, ...report } = replay(reference);
	console.log(JSON.stringify({
		...report, costs: summarizeCosts(cases, reference.processes),
		singleReviewer: summarizeReviewer(cases, reference.responses),
	}));
}
