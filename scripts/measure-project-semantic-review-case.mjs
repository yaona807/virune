import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compareExperimentalProjectReview } from './probe-project-semantic-review.mjs';
import { compiledJsTreeSha256 } from './semantic-compiled-identity.mjs';
import { createLocalProjectReader } from './semantic-local-project-reader.mjs';

const corpusUrl = new URL('./fixtures/semantic-evidence/project-review-cases-v1.json', import.meta.url);
const probeUrl = new URL('./probe-project-semantic-review.mjs', import.meta.url);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const root = fileURLToPath(new URL('../', import.meta.url));
const identityHelperUrl = new URL('./semantic-compiled-identity.mjs', import.meta.url);

// Scope is observed local .js build files. It is not proof of the bytes loaded
// by the process, integrity of installed dependencies, immutability or authority.
function localBuildIdentity() {
	return {
		scope: 'Local repository-relative .js build inventory plus measurement and identity helper source hashes; not a loaded-module, dependency-byte or trusted analyzer attestation.',
		compilerJsTreeSha256: compiledJsTreeSha256(root, 'packages/compiler/dist/src'),
		runtimeJsTreeSha256: compiledJsTreeSha256(root, 'packages/runtime/dist/src'),
		stdlibJsTreeSha256: compiledJsTreeSha256(root, 'packages/stdlib/dist'),
		runnerSha256: sha256(readFileSync(new URL(import.meta.url))),
		identityHelperSha256: sha256(readFileSync(identityHelperUrl)),
		projectReaderSha256: sha256(readFileSync(new URL('./semantic-local-project-reader.mjs', import.meta.url))),
	};
}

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
export async function measureProjectReviewCase(caseId, baseDir, headDir, { includeLocalBuildIdentity = false } = {}) {
	const corpusBytes = readFileSync(corpusUrl);
	const corpus = JSON.parse(corpusBytes);
	assert.equal(corpus.schemaVersion, 1);
	const cases = corpus.cases.filter(item => item.id === caseId);
	assert.equal(cases.length, 1, 'Unknown or duplicate project review case');
	const entry = cases[0];
	const readBase = await createLocalProjectReader(baseDir);
	const readHead = await createLocalProjectReader(headDir);
	const manifests = {
		base: sha256(await readBase(resolve(baseDir, 'virune.json'))),
		head: sha256(await readHead(resolve(headDir, 'virune.json'))),
	};
	assert.deepEqual(manifests, entry.manifestSha256, 'Project manifests differ from the recorded case');
	const buildIdentity = includeLocalBuildIdentity === true ? localBuildIdentity() : undefined;
	const report = await compareExperimentalProjectReview(baseDir, headDir, {
		includeObservedCallSiteCounts: true, includeUnresolvedCallSiteCounts: true, includeProjectConfiguration: true,
	});
	// The initial checks reject unrelated projects before building; the
	// compiler-read hashes bind the actual inputs to the recorded case.
	const { base, head } = report.experimentalProjectConfiguration;
	assert.deepEqual({ base: base.manifestSha256, head: head.manifestSha256 }, manifests,
		'Compiler-read project manifests differ from the recorded case');
	if (buildIdentity !== undefined) assert.deepEqual(localBuildIdentity(), buildIdentity, 'Local build inventory changed during measurement');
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
		...(buildIdentity !== undefined ? { experimentalLocalBuildIdentity: buildIdentity } : {}),
		manifestSha256: manifests, sourceSha256: report.sourceSha256,
		checks, matched: checks.every(check => check.matches),
	};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	const [caseId, baseDir, headDir, ...flags] = process.argv.slice(2);
	assert(caseId !== undefined && baseDir !== undefined && headDir !== undefined
		&& (flags.length === 0 || (flags.length === 1 && flags[0] === '--local-build-identity')),
	'Usage: node scripts/measure-project-semantic-review-case.mjs <case-id> <trusted-base-project> <trusted-head-project> [--local-build-identity]');
	const result = await measureProjectReviewCase(caseId, baseDir, headDir, { includeLocalBuildIdentity: flags.length === 1 });
	process.stdout.write(JSON.stringify(result, null, 2) + '\n');
	if (!result.matched) process.exitCode = 1;
}
