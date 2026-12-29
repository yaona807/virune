import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareExperimentalProjectReview } from './probe-project-semantic-review.mjs';

const corpusUrl = new URL('./fixtures/semantic-evidence/project-review-cases-v1.json', import.meta.url);
const probeUrl = new URL('./probe-project-semantic-review.mjs', import.meta.url);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function scoreProjectReviewObservations(expected, observed) {
	assert(expected && !Array.isArray(expected) && typeof expected === 'object' && Object.keys(expected).length > 0,
		'At least one recorded observation is required');
	return Object.entries(expected).map(([fact, value]) => ({
		fact, expected: value, observed: Object.hasOwn(observed, fact) ? observed[fact] : null,
		matches: Object.hasOwn(observed, fact) && isDeepStrictEqual(value, observed[fact]),
	}));
}

// Inputs must be trusted local project directories. The recorded commit names
// describe the source of the corpus; the reader does not attest repository identity.
export async function measureProjectReviewCase(caseId, baseDir, headDir) {
	const corpusBytes = readFileSync(corpusUrl);
	const corpus = JSON.parse(corpusBytes);
	assert.equal(corpus.schemaVersion, 1);
	const cases = corpus.cases.filter(item => item.id === caseId);
	assert.equal(cases.length, 1, 'Unknown or duplicate project review case');
	const entry = cases[0];
	const manifests = {
		base: sha256(readFileSync(resolve(baseDir, 'virune.json'))),
		head: sha256(readFileSync(resolve(headDir, 'virune.json'))),
	};
	assert.deepEqual(manifests, entry.manifestSha256, 'Project manifests differ from the recorded case');
	const report = await compareExperimentalProjectReview(baseDir, headDir, {
		includeObservedCallSiteCounts: true, includeUnresolvedCallSiteCounts: true,
	});
	assert.deepEqual(report.sourceSha256, entry.sourceSha256, 'Checked source closure differs from the recorded case');
	const checks = scoreProjectReviewObservations(entry.expected, report);
	return {
		schemaVersion: 1,
		claim: 'experimental-project-review-corpus-case',
		scope: 'Trusted local case, checked entry/import closure and project manifest only. Commit IDs and probe hash are provenance metadata, not attested analyzer or repository identities. No runtime, equivalence or review efficacy claim; recorded observations are not a release gate.',
		caseId, baseCommit: entry.baseCommit, headCommit: entry.headCommit,
		groundTruth: entry.groundTruth,
		corpusSha256: sha256(corpusBytes), probeSha256: sha256(readFileSync(probeUrl)),
		lockfileSha256: sha256(readFileSync(new URL('../package-lock.json', import.meta.url))), node: process.version,
		manifestSha256: manifests, sourceSha256: report.sourceSha256,
		checks, matched: checks.every(check => check.matches),
	};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	assert.equal(process.argv.length, 5, 'Usage: node scripts/measure-project-semantic-review-case.mjs <case-id> <trusted-base-project> <trusted-head-project>');
	const result = await measureProjectReviewCase(...process.argv.slice(2));
	process.stdout.write(JSON.stringify(result, null, 2) + '\n');
	if (!result.matched) process.exitCode = 1;
}
