import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileSource } from '../packages/compiler/dist/src/compiler.js';
import { buildDemoIdentity, snapshotDemoSource } from './demo-semantic-evidence.mjs';

function fixture(name) {
	return readFileSync(new URL('./fixtures/semantic-evidence/' + name, import.meta.url));
}

function sha256(data) {
	return createHash('sha256').update(data).digest('hex');
}

function ordinaryDiagnostics(source) {
	const compiled = compileSource({ id: 1, path: 'example.virune', text: source }, { emit: false, platform: 'neutral' });
	assert(compiled.ast && compiled.semantic, 'Pilot inputs must be compiler-checked.');
	assert(!compiled.diagnostics.some(item => item.severity === 'error'), 'Pilot inputs must be valid.');
	return compiled.diagnostics.map(({ code, severity, message }) => ({ code, severity, message }));
}

const usage = 'Usage: node scripts/prepare-semantic-review-pilot.mjs <1|2|3|4>';
const cohortAssignments = {
	'1': { reverseOrder: false, evidenceParity: 0 },
	'2': { reverseOrder: true, evidenceParity: 1 },
	'3': { reverseOrder: false, evidenceParity: 1 },
	'4': { reverseOrder: true, evidenceParity: 0 },
};

export function prepareSemanticReviewPilot(cohort) {
	assert(Object.hasOwn(cohortAssignments, cohort), usage);
	const { reverseOrder, evidenceParity } = cohortAssignments[cohort];
	const manifestBytes = fixture('review-pilot-v1.json');
	const corpusBytes = fixture('starter-v1.json');
	const manifest = JSON.parse(manifestBytes);
	const corpus = JSON.parse(corpusBytes);
	assert.equal(manifest.version, 1);
	assert.equal(corpus.schemaVersion, 1);
	assert.equal(new Set(manifest.cases.map(item => item.id)).size, manifest.cases.length);
	const identity = buildDemoIdentity();
	const tasks = manifest.cases.map((item, index) => {
		const pair = corpus.pairs.find(pair => pair.id === item.pair);
		assert(pair && Object.hasOwn(corpus.sources, pair.base) && Object.hasOwn(corpus.sources, pair.head));
		const before = corpus.sources[pair.base];
		const after = corpus.sources[pair.head];
		const task = {
			id: item.id,
			requirement: item.requirement,
			change: { before, after },
			compilerDiagnostics: { before: ordinaryDiagnostics(before), after: ordinaryDiagnostics(after) },
		};
		if (index % 2 === evidenceParity) {
			task.evidence = { before: snapshotDemoSource(before, identity), after: snapshotDemoSource(after, identity) };
		}
		return task;
	});
	return {
		schemaVersion: 2,
		claim: 'experimental-semantic-evidence-review-pilot-packet',
		scope: 'Synthetic single-file cases with ordinary compiler diagnostics. No runtime execution, reviewer responses, or effectiveness claims.',
		manifestSha256: sha256(manifestBytes),
		corpusSha256: sha256(corpusBytes),
		analyzerSha256: identity.analyzerSha256,
		prompt: 'For each case, record accept or reject, the first material finding, elapsed milliseconds to that finding, total elapsed milliseconds, and decision confidence (1 = not at all confident, 5 = completely confident). After recording the decision and timing, answer this separately: What claim about the program, if any, are these materials insufficient to establish?',
		// Evidence assignment is crossed with presentation order.
		tasks: reverseOrder ? tasks.reverse() : tasks,
	};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	assert.equal(process.argv.length, 3, usage);
	console.log(JSON.stringify(prepareSemanticReviewPilot(process.argv[2]), null, 2));
}
