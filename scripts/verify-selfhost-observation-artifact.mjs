import { collectObservationAssemblyBounds, ObservationCollectionError } from './collect-selfhost-promotion-observations.mjs';
import { readSelfhostObservationArchive } from './read-selfhost-observation-archive.mjs';
import { downloadSelfhostObservationArchive } from './read-selfhost-observation-download.mjs';

/**
 * Bind a canonical report in an available, attempt-named GitHub archive to
 * its independently retrieved assembly job. This consumes a snapshot from
 * collectSelfhostPromotionObservations, not a caller-supplied artifact URL.
 * It does not decide gaps, calculate a freeze cutoff, or authorize publication.
 */
export async function verifySelfhostObservationArtifact({ run, attempt, token, fetchImpl = fetch } = {}) {
	const runId = run?.runId;
	const executionCommit = run?.executionCommit;
	if (!Number.isSafeInteger(attempt) || attempt < 1 || !Array.isArray(run?.attempts)) {
		throw new ObservationCollectionError('invalid-provider-data', 'Invalid requested observation attempt');
	}
	const collected = run.attempts[attempt - 1];
	const listed = collected?.artifact;
	if (collected?.attempt !== attempt || listed?.state !== 'available'
		|| listed.name !== 'selfhost-promotion-observation-' + runId + '-' + attempt) {
		throw new ObservationCollectionError('attempt-gap', 'No exact available observation artifact for this attempt');
	}
	const metadata = { state: listed.state, id: listed.id, name: listed.name,
		sizeInBytes: listed.sizeInBytes, providerDigest: listed.providerDigest };
	const expectedAttempt = { sequenceAt: run.sequenceAt, startedAt: collected.startedAt, providerConclusion: collected.providerConclusion };
	const assembly = await collectObservationAssemblyBounds({ runId, attempt, executionCommit, expectedAttempt, fetchImpl, token });
	const archive = await downloadSelfhostObservationArchive({ artifact: metadata, token, fetchImpl });
	const { validatePromotionObservationReportV2 } = await import('../packages/compiler/dist/src/selfhost/promotion-history-ledger-v2.js');
	try {
		const { reportBytes, archiveSha256 } = await readSelfhostObservationArchive(archive, metadata);
		const { bytesSha256, observation } = validatePromotionObservationReportV2(reportBytes, {
			runId, executionCommit, startedAt: assembly.startedAt, completedAt: assembly.reportLatestAt,
		});
		return { runId, attempt, executionCommit, artifactId: metadata.id, assemblyJobId: assembly.jobId,
			archiveSha256, bytesSha256, observation };
	} catch (error) {
		throw new ObservationCollectionError('invalid-evidence', error.message);
	}
}
