import { validateRetainedSelfhostPromotionLedger } from './validate-retained-selfhost-promotion-ledger.mjs';

// Read-only provider inventory. Artifact metadata is not validated observation evidence.
const repository = 'yaona807/virune';
const repositoryId = 1306100028;
const observationWorkflow = '.github/workflows/selfhost-promotion-observation.yml';
const api = 'https://api.github.com';
const actions = '/repos/' + repository + '/actions';
const pageSize = 100;
const maxPages = 10;
const maxAttempts = 51;
const maxRequests = 2000;
const conclusions = new Set([
	'success', 'failure', 'cancelled', 'skipped', 'timed_out',
	'action_required', 'neutral', 'stale', 'startup_failure',
]);
const pendingStatuses = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending']);

export class ObservationCollectionError extends Error {
	name = 'ObservationCollectionError';

	constructor(kind, message) {
		super(message);
		this.kind = kind;
	}
}

function reject(kind, message) {
	throw new ObservationCollectionError(kind, message);
}

function positiveId(value) {
	return Number.isSafeInteger(value) && value > 0;
}

function isoTime(value, label) {
	if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(value)) {
		reject('invalid-provider-data', label + ' is not a UTC timestamp');
	}
	const withMilliseconds = value.includes('.') ? value : value.slice(0, -1) + '.000Z';
	const date = new Date(value);
	if (!Number.isFinite(date.valueOf()) || date.toISOString() !== withMilliseconds) {
		reject('invalid-provider-data', label + ' is not a real UTC timestamp');
	}
	return withMilliseconds;
}

function canonicalRepository(value) {
	return value?.id === repositoryId && value.full_name === repository && value.fork === false;
}

function parseFormalRun(value, workflowId) {
	if (!positiveId(value?.id) || !positiveId(value.run_attempt) || value.run_attempt > maxAttempts
		|| value.workflow_id !== workflowId
		|| ![observationWorkflow, observationWorkflow + '@main', observationWorkflow + '@refs/heads/main'].includes(value.path)
		|| value.event !== 'schedule' || value.head_branch !== 'main'
		|| !canonicalRepository(value.repository) || !canonicalRepository(value.head_repository)
		|| typeof value.head_sha !== 'string' || !/^[0-9a-f]{40}$/u.test(value.head_sha)) {
		reject('invalid-provider-data', 'Workflow run has unknown or noncanonical source');
	}
	if (value.status === 'completed') {
		if (!conclusions.has(value.conclusion)) reject('invalid-provider-data', 'Unknown workflow conclusion');
	} else if (!pendingStatuses.has(value.status) || value.conclusion !== null) {
		reject('invalid-provider-data', 'Unknown or inconsistent workflow status');
	}
	return {
		id: value.id,
		attempt: value.run_attempt,
		executionCommit: value.head_sha,
		sequenceAt: isoTime(value.created_at, 'run creation time'),
		status: value.status,
		conclusion: value.conclusion,
	};
}

function compareRuns(left, right) {
	return left.sequenceAt.localeCompare(right.sequenceAt) || left.id - right.id;
}

function parseArtifact(value, run, ids) {
	if (!positiveId(value?.id) || typeof value.name !== 'string' || typeof value.expired !== 'boolean') {
		reject('invalid-provider-data', 'Malformed artifact metadata for run ' + run.id);
	}
	const source = value.workflow_run;
	if (source != null && (source.id !== run.id || source.repository_id !== repositoryId
		|| source.head_repository_id !== repositoryId || source.head_branch !== 'main' || source.head_sha !== run.executionCommit)) {
		reject('invalid-provider-data', 'Artifact metadata identifies a different run');
	}
	if (ids.has(value.id)) reject('invalid-provider-data', 'Duplicate observation artifact ID');
	ids.add(value.id);
	if (!Number.isSafeInteger(value.size_in_bytes) || value.size_in_bytes <= 0
		|| (value.digest != null && (typeof value.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(value.digest)))) {
		reject('invalid-provider-data', 'Malformed observation artifact integrity metadata');
	}
	return {
		state: value.expired ? 'expired' : 'available',
		id: String(value.id),
		name: value.name,
		sizeInBytes: value.size_in_bytes,
		providerDigest: value.digest ?? null,
	};
}

function createReader(fetchImpl, token) {
	const headers = {
		Accept: 'application/vnd.github+json',
		'X-GitHub-Api-Version': '2022-11-28',
	};
	if (token !== undefined) headers.Authorization = 'Bearer ' + token;
	let requests = 0;

	async function read(path, query) {
		if (++requests > maxRequests) reject('incomplete-inventory', 'GitHub request budget exceeded');
		const url = new URL(path, api);
		url.search = new URLSearchParams(query).toString();
		let response;
		try {
			response = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
			if (!response.ok) reject('provider-unknown', 'GitHub returned HTTP ' + response.status + ' for ' + url.pathname);
			return { data: await response.json(), link: response.headers.get('link') ?? '' };
		} catch (error) {
			if (error instanceof ObservationCollectionError) throw error;
			reject('provider-unknown', 'GitHub read failed for ' + url.pathname);
		}
	}

	async function list(path, query, key, maximum) {
		const results = [];
		let total;
		for (let page = 1; page <= maxPages; page++) {
			const { data, link } = await read(path, { ...query, per_page: String(pageSize), page: String(page) });
			if (!Number.isSafeInteger(data?.total_count) || data.total_count < 0 || !Array.isArray(data[key])) {
				reject('invalid-provider-data', 'Malformed GitHub page for ' + path);
			}
			total ??= data.total_count;
			if (total > maximum || data.total_count !== total || data[key].length !== Math.min(pageSize, total - results.length)) {
				reject('incomplete-inventory', 'Unstable, incomplete, or capped GitHub inventory for ' + path);
			}
			results.push(...data[key]);
			const more = results.length < total;
			// Never follow a provider-supplied URL, even when it claims to be the next page.
			const nextLinks = link.match(/;\s*rel="next"/gu)?.length ?? 0;
			if (nextLinks !== Number(more)) reject('incomplete-inventory', 'Inconsistent next-page link for ' + path);
			if (!more) return results;
		}
		reject('incomplete-inventory', 'GitHub page budget exceeded for ' + path);
	}

	return { read, list };
}

async function listRuns(reader, workflowId) {
	const rows = await reader.list(
		actions + '/workflows/' + workflowId + '/runs',
		{ branch: 'main', event: 'schedule' }, 'workflow_runs', 999,
	);
	const ids = new Set();
	const runs = rows.map(row => {
		const run = parseFormalRun(row, workflowId);
		if (ids.has(run.id)) reject('incomplete-inventory', 'Duplicate workflow run ' + run.id);
		ids.add(run.id);
		return run;
	});
	return runs.sort(compareRuns);
}

async function collectAttempts(reader, run, workflowId, artifactIds, retainedAttempts = []) {
	const endpoint = actions + '/runs/' + run.id;
	const attempts = [];
	for (let attempt = 1; attempt <= run.attempt; attempt++) {
		const { data } = await reader.read(endpoint + '/attempts/' + attempt);
		const observed = parseFormalRun(data, workflowId);
		if (observed.id !== run.id || observed.attempt !== attempt
			|| observed.executionCommit !== run.executionCommit || observed.sequenceAt !== run.sequenceAt
			|| observed.status !== 'completed' || (attempt === run.attempt && observed.conclusion !== run.conclusion)) {
			reject('attempt-gap', 'Missing or contradictory attempt ' + attempt + ' for run ' + run.id);
		}
		const startedAt = isoTime(data.run_started_at, 'attempt start time');
		const providerUpdatedAt = isoTime(data.updated_at, 'provider update time');
		if (startedAt < run.sequenceAt || providerUpdatedAt < startedAt
			|| (attempts.length > 0 && startedAt < attempts.at(-1).startedAt)) {
			reject('attempt-gap', 'Reordered timestamps for run ' + run.id + ' attempt ' + attempt);
		}
		attempts.push({ attempt, startedAt, providerUpdatedAt, providerConclusion: observed.conclusion });
	}

	const records = await reader.list(endpoint + '/artifacts', {}, 'artifacts', 1000);
	const seen = new Set();
	for (const record of records) {
		if (!positiveId(record?.id) || typeof record.name !== 'string' || seen.has(record.id)) {
			reject('invalid-provider-data', 'Malformed or duplicated artifact listing for run ' + run.id);
		}
		seen.add(record.id);
	}
	return attempts.map(row => {
		const name = 'selfhost-promotion-observation-' + run.id + '-' + row.attempt;
		const matches = records.filter(record => record.name === name);
		if (matches.length > 1) reject('attempt-gap', 'Ambiguous observation artifact ' + name);
		const artifact = matches.length === 0 ? { state: 'missing', name } : parseArtifact(matches[0], run, artifactIds);
		const retained = retainedAttempts[row.attempt - 1];
		if (retained && (retained.attempt !== row.attempt || retained.startedAt !== row.startedAt
			|| retained.providerConclusion !== row.providerConclusion)) {
			reject('attempt-gap', 'Retained attempt differs from current provider identity: ' + name);
		}
		if (retained?.artifactState === 'valid' && artifact.providerDigest != null
			&& artifact.providerDigest !== 'sha256:' + retained.artifact.archiveSha256) {
			reject('attempt-gap', 'Retained attempt archive digest changed: ' + name);
		}
		if (row.attempt < run.attempt && artifact.state !== 'available' && !retained) {
			reject('attempt-gap', 'Earlier observation artifact is not retained: ' + name);
		}
		return { ...row, artifact };
	});
}

// No promotion or ledger decision is returned. A caller must independently validate
// archive bytes and inner observation JSON before treating an artifact as evidence.
// Any retained-parent digest and generation must come from an independently
// authenticated parent report. Such attempts keep the ledger's prior disposition.
export async function collectSelfhostPromotionObservations({ fetchImpl = fetch, token, completedPrefix = false, retainedParent } = {}) {
	if (typeof completedPrefix !== 'boolean') reject('invalid-provider-data', 'Completed prefix mode must be boolean');
	const parent = retainedParent === undefined ? null : await validateRetainedSelfhostPromotionLedger(retainedParent);
	const reader = createReader(fetchImpl, token);
	const { data: workflow } = await reader.read(actions + '/workflows/selfhost-promotion-observation.yml');
	if (!positiveId(workflow?.id) || workflow.path !== observationWorkflow) {
		reject('invalid-provider-data', 'Unexpected canonical observation workflow identity');
	}
	const runs = await listRuns(reader, workflow.id);
	const pendingIndex = runs.findIndex(run => run.status !== 'completed');
	const pending = pendingIndex < 0 ? null : runs[pendingIndex];
	if (pending && !completedPrefix) reject('incomplete-inventory', 'Formal run ' + pending.id + ' is not completed');
	const eligible = pending ? runs.slice(0, pendingIndex) : runs;
	const priorRuns = parent?.ledger.runs ?? [];
	if (priorRuns.length > eligible.length) reject('attempt-gap', 'Completed inventory lacks the retained run prefix');
	const seenArtifacts = new Set();
	const collected = [];
	for (const [index, run] of eligible.entries()) {
		const prior = priorRuns[index];
		if (prior && (prior.runId !== String(run.id) || prior.sequenceAt !== run.sequenceAt
			|| prior.executionCommit !== run.executionCommit || prior.attempts.length > run.attempt)) {
			reject('attempt-gap', 'Retained run differs from the current inventory prefix');
		}
		const attempts = await collectAttempts(reader, run, workflow.id, seenArtifacts, prior?.attempts);
		collected.push({
			runId: String(run.id),
			sequenceAt: run.sequenceAt,
			executionCommit: run.executionCommit,
			attempts,
			...(parent === null ? {} : { retainedAttemptNumbers: prior?.attempts.map(attempt => attempt.attempt) ?? [] }),
		});
	}
	const after = await listRuns(reader, workflow.id);
	if (JSON.stringify(after) !== JSON.stringify(runs)) {
		reject('incomplete-inventory', 'Formal workflow inventory changed during collection');
	}
	const result = { version: 1, repository, workflow: observationWorkflow, workflowId: String(workflow.id), runs: collected,
		...(parent === null ? {} : { retainedLedgerSha256: parent.sha256 }),
	};
	if (!completedPrefix) return result;
	// The first pending run marks an inventory boundary only. Neither it nor
	// any later run has been verified as report evidence.
	const stoppedAt = pending ? {
		runId: String(pending.id), sequenceAt: pending.sequenceAt, executionCommit: pending.executionCommit,
	} : null;
	return { ...result, stoppedAt };
}

function latestAtReportedPrecision(providerValue, canonical) {
	// GitHub may omit fractional seconds. Keep the observed timestamp and an
	// explicit inclusive bound; do not silently pretend it had ms precision.
	if (providerValue.includes('.')) return canonical;
	return new Date(Date.parse(canonical) + 999).toISOString();
}

// An observed report must originate during its own assemble job, not merely
// before the run's last provider update. No artifact or ledger authorization
// is conferred by these time bounds.
export async function collectObservationAssemblyBounds({
	runId, attempt, executionCommit, expectedAttempt, fetchImpl = fetch, token,
} = {}) {
	if (typeof runId !== 'string' || !/^[1-9][0-9]*$/u.test(runId) || !positiveId(Number(runId))
		|| !positiveId(attempt) || attempt > maxAttempts
		|| typeof executionCommit !== 'string' || !/^[0-9a-f]{40}$/u.test(executionCommit)) {
		reject('invalid-provider-data', 'Invalid requested assembly identity');
	}
	const reader = createReader(fetchImpl, token);
	const { data: workflow } = await reader.read(actions + '/workflows/selfhost-promotion-observation.yml');
	if (!positiveId(workflow?.id) || workflow.path !== observationWorkflow) {
		reject('invalid-provider-data', 'Unexpected canonical observation workflow identity');
	}
	const attemptPath = actions + '/runs/' + runId + '/attempts/' + attempt;
	const { data } = await reader.read(attemptPath);
	const observed = parseFormalRun(data, workflow.id);
	if (String(observed.id) !== runId || observed.attempt !== attempt || observed.executionCommit !== executionCommit
		|| observed.status !== 'completed') {
		reject('attempt-gap', 'Observation attempt identity is incomplete or contradictory');
	}
	const attemptStart = isoTime(data.run_started_at, 'attempt start time');
	if (expectedAttempt !== undefined && (expectedAttempt?.sequenceAt !== observed.sequenceAt
		|| expectedAttempt.startedAt !== attemptStart || expectedAttempt.providerConclusion !== observed.conclusion)) {
		reject('attempt-gap', 'Attempt identity changed since the formal inventory');
	}
	const providerUpdate = isoTime(data.updated_at, 'provider update time');
	if (attemptStart < observed.sequenceAt || providerUpdate < attemptStart) {
		reject('attempt-gap', 'Observation attempt timestamps are contradictory');
	}
	const jobs = await reader.list(attemptPath + '/jobs', {}, 'jobs', 1000);
	const ids = new Set();
	for (const job of jobs) {
		if (!positiveId(job?.id) || ids.has(job.id) || job.run_id !== observed.id || job.head_sha !== executionCommit
			|| (job.run_attempt !== undefined && job.run_attempt !== attempt) || typeof job.name !== 'string') {
			reject('invalid-provider-data', 'Workflow job identity differs from the requested attempt');
		}
		ids.add(job.id);
	}
	const assembly = jobs.filter(job => job.name === 'Assemble canonical observation');
	if (assembly.length !== 1 || assembly[0].status !== 'completed' || assembly[0].conclusion !== 'success') {
		reject('attempt-gap', 'Expected exactly one successful canonical observation assembly job');
	}
	const job = assembly[0];
	const startedAt = isoTime(job.started_at, 'assembly start time');
	const completedAt = isoTime(job.completed_at, 'assembly completion time');
	const jobLatest = latestAtReportedPrecision(job.completed_at, completedAt);
	const attemptLatest = latestAtReportedPrecision(data.updated_at, providerUpdate);
	if (startedAt < attemptStart || completedAt < startedAt || completedAt > attemptLatest) {
		reject('attempt-gap', 'Assembly job interval is inconsistent with the exact attempt');
	}
	const reportLatestAt = jobLatest < attemptLatest ? jobLatest : attemptLatest;
	return { runId, attempt, executionCommit, jobId: String(job.id), startedAt, completedAt, reportLatestAt };
}
