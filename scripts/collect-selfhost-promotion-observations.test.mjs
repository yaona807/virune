import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { collectObservationAssemblyBounds, collectSelfhostPromotionObservations } from './collect-selfhost-promotion-observations.mjs';

const workflowPath = '.github/workflows/selfhost-promotion-observation.yml';
const repo = { id: 1306100028, full_name: 'yaona807/virune', fork: false };
const headSha = 'a'.repeat(40);
const createdAt = '2026-12-05T18:47:00Z';
const runStartedAt = '2026-12-05T18:48:00Z';
const updatedAt = '2026-12-05T18:55:00Z';
const workflowId = 44;

function run(id, overrides = {}) {
	return {
		id, run_attempt: 1, workflow_id: workflowId, path: workflowPath + '@main',
		event: 'schedule', head_branch: 'main', repository: repo, head_repository: repo,
		head_sha: headSha, created_at: createdAt, status: 'completed', conclusion: 'success',
		run_started_at: runStartedAt, updated_at: updatedAt, ...overrides,
	};
}

function artifact(runId, attempt, overrides = {}) {
	return {
		id: 10 * runId + attempt,
		name: 'selfhost-promotion-observation-' + runId + '-' + attempt,
		expired: false, size_in_bytes: 3812, digest: 'sha256:' + 'b'.repeat(64),
		workflow_run: {
			id: runId, repository_id: repo.id, head_repository_id: repo.id,
			head_branch: 'main', head_sha: headSha,
		},
		...overrides,
	};
}

function json(value, headers = {}) {
	return new Response(JSON.stringify(value), { headers });
}

function fixture({ runs = [run(201)], attempts, artifacts = {}, override } = {}) {
	const calls = [];
	const fetchImpl = async (url, options) => {
		assert.equal(url.origin, 'https://api.github.com');
		assert.equal(options.redirect, 'error');
		assert.equal(options.headers.Authorization, 'Bearer test-only-token');
		const prefix = '/repos/yaona807/virune/actions/';
		assert.ok(url.pathname.startsWith(prefix));
		const path = url.pathname.slice(prefix.length);
		calls.push(path + url.search);
		const changed = override?.(path, url, calls);
		if (changed !== undefined) return changed;
		if (path === 'workflows/selfhost-promotion-observation.yml') return json({ id: workflowId, path: workflowPath });
		if (path === 'workflows/44/runs') {
			assert.equal(url.searchParams.get('branch'), 'main');
			assert.equal(url.searchParams.get('event'), 'schedule');
			return json({ total_count: runs.length, workflow_runs: runs });
		}
		const attemptMatch = /^runs\/(\d+)\/attempts\/(\d+)$/u.exec(path);
		if (attemptMatch) {
			const [, id, number] = attemptMatch;
			return json(attempts?.[id + '/' + number] ?? runs.find(entry => entry.id === Number(id)));
		}
		const artifactMatch = /^runs\/(\d+)\/artifacts$/u.exec(path);
		assert.ok(artifactMatch);
		const list = artifacts[artifactMatch[1]] ?? [];
		return json({ total_count: list.length, artifacts: list });
	};
	return {
		calls,
		collect: options => collectSelfhostPromotionObservations({ ...options, fetchImpl, token: 'test-only-token' }),
		collectAssembly: bounds => collectObservationAssemblyBounds({ ...bounds, fetchImpl, token: 'test-only-token' }),
	};
}

test('sorts formal runs, fetches every exact attempt, and retains workflow failure separately from artifact metadata', async () => {
	const { collect, calls } = fixture({
		runs: [run(202), run(201, { run_attempt: 2 })],
		attempts: {
			'201/1': run(201, { conclusion: 'failure' }),
			'201/2': run(201, { run_attempt: 2, run_started_at: '2026-12-05T19:48:00Z', updated_at: '2026-12-05T19:55:00Z' }),
		},
		artifacts: { 201: [artifact(201, 2), artifact(201, 1)], 202: [artifact(202, 1, { expired: true })] },
	});
	const result = await collect();
	assert.equal(result.workflowId, '44');
	assert.deepEqual(result.runs.map(entry => entry.runId), ['201', '202']);
	assert.equal(result.runs[0].sequenceAt, '2026-12-05T18:47:00.000Z');
	assert.equal(result.runs[0].executionCommit, headSha);
	assert.deepEqual(result.runs[0].attempts[0], {
		attempt: 1, startedAt: '2026-12-05T18:48:00.000Z', providerUpdatedAt: '2026-12-05T18:55:00.000Z',
		providerConclusion: 'failure', artifact: {
			state: 'available', id: '2011', name: 'selfhost-promotion-observation-201-1',
			sizeInBytes: 3812, providerDigest: 'sha256:' + 'b'.repeat(64),
		},
	});
	assert.equal(result.runs[1].attempts[0].artifact.state, 'expired');
	assert.deepEqual(calls.filter(path => path.includes('/attempts/')), ['runs/201/attempts/1', 'runs/201/attempts/2', 'runs/202/attempts/1']);
	assert.equal(Object.hasOwn(result, 'publish'), false);
	assert.equal(Object.hasOwn(result.runs[0].attempts[0].artifact, 'observation'), false);
});

test('only a complete successful artifact listing can report the latest expected artifact missing', async () => {
	const { collect } = fixture({ artifacts: { 201: [artifact(201, 1, { name: 'unrelated.zip' })] } });
	assert.deepEqual((await collect()).runs[0].attempts[0].artifact, {
		state: 'missing', name: 'selfhost-promotion-observation-201-1',
	});
});

for (const status of [302, 401, 403, 404, 429, 500]) {
	test('artifact HTTP ' + status + ' is provider-unknown, not absence', async () => {
		const { collect } = fixture({ override: path => path.endsWith('/artifacts') ? new Response(null, { status }) : undefined });
		await assert.rejects(collect, { kind: 'provider-unknown' });
	});
}

test('transport errors and errors parsing provider JSON remain provider-unknown', async () => {
	for (const res of [new Error('network timeout'), new Response('{')]) {
		const { collect } = fixture({
			override(path) {
				if (!path.endsWith('/artifacts')) return;
				if (res instanceof Error) throw res;
				return res;
			},
		});
		await assert.rejects(collect, { kind: 'provider-unknown' });
	}
});

test('rejects wrong repository, fork, branch, event, workflow, or file ref despite list filtering', async () => {
	for (const overrides of [
		{ repository: { ...repo, id: 9 } }, { head_repository: { ...repo, fork: true } },
		{ head_branch: 'staging' }, { event: 'workflow_dispatch' }, { workflow_id: 45 }, { path: workflowPath + '@another-branch' },
	]) {
		const { collect, calls } = fixture({ runs: [run(201, overrides)] });
		await assert.rejects(collect, { kind: 'invalid-provider-data' });
		assert.equal(calls.some(path => path.includes('/attempts/')), false);
	}
});

test('rejects an overlapping in-progress run before reading later evidence', async () => {
	const { collect, calls } = fixture({ runs: [run(202), run(201, { status: 'in_progress', conclusion: null })] });
	await assert.rejects(collect, { kind: 'incomplete-inventory' });
	assert.equal(calls.some(path => path.includes('/attempts/')), false);
});

test('rejects missing or contradictory attempt continuity without inventing history', async () => {
	for (const attempts of [
		{ '201/1': run(201, { run_attempt: 2 }) },
		{ '201/1': run(201), '201/2': run(201, { run_attempt: 2, head_sha: 'c'.repeat(40) }) },
		{ '201/1': run(201), '201/2': run(201, { run_attempt: 2, conclusion: 'failure' }) },
	]) {
		const { collect } = fixture({ runs: [run(201, { run_attempt: 2 })], attempts });
		await assert.rejects(collect, { kind: 'attempt-gap' });
	}
});

test('unretained earlier artifact makes a rerun nonprojectable without verified parent evidence', async () => {
	for (const artifacts of [[artifact(201, 2)], [artifact(201, 1, { expired: true }), artifact(201, 2)]]) {
		const { collect } = fixture({
			runs: [run(201, { run_attempt: 2 })],
			attempts: { '201/1': run(201, { conclusion: 'failure' }) },
			artifacts: { 201: artifacts },
		});
		await assert.rejects(collect, { kind: 'attempt-gap' });
	}
});

test('validates artifact identity and rejects duplicates instead of selecting one arbitrarily', async () => {
	const duplicate = fixture({ artifacts: { 201: [artifact(201, 1), artifact(201, 1, { id: 971 })] } });
	await assert.rejects(duplicate.collect, { kind: 'attempt-gap' });
	const wrongRun = fixture({ artifacts: { 201: [artifact(202, 1, { name: artifact(201, 1).name })] } });
	await assert.rejects(wrongRun.collect, { kind: 'invalid-provider-data' });
});

test('uses a bounded complete multipage listing without following link URLs', async () => {
	const runs = Array.from({ length: 101 }, (_, index) => run(201 + index));
	const { collect, calls } = fixture({
		runs,
		override(path, url) {
			if (path !== 'workflows/44/runs') return;
			const page = url.searchParams.get('page');
			const workflow_runs = page === '1' ? runs.slice(0, 100) : runs.slice(100);
			// The collector constructs page 2 instead of trusting this destination.
			const headers = page === '1' ? { link: '<https://invalid.example/forged>; rel="next"' } : {};
			return json({ total_count: runs.length, workflow_runs }, headers);
		},
	});
	assert.equal((await collect()).runs.length, 101);
	assert.equal(calls.filter(path => path.startsWith('workflows/44/runs?') && path.endsWith('page=2')).length, 2);
});

test('rejects incomplete, duplicated, or provider-capped pages', async () => {
	for (const payload of [
		{ total_count: 2, workflow_runs: [run(201)] },
		{ total_count: 2, workflow_runs: [run(201), run(201)] },
		{ total_count: 1000, workflow_runs: Array.from({ length: 100 }, (_, index) => run(201 + index)) },
	]) {
		const { collect } = fixture({ override: path => path === 'workflows/44/runs' ? json(payload) : undefined });
		await assert.rejects(collect, { kind: 'incomplete-inventory' });
	}
});

test('rejects unstable list counts and missing next-page links', async () => {
	const runs = Array.from({ length: 100 }, (_, index) => run(201 + index));
	for (const link of ['', '<https://api.github.com/example>; rel="next"']) {
		const { collect } = fixture({
			override(path, url) {
				if (path !== 'workflows/44/runs') return;
				return url.searchParams.get('page') === '1'
					? json({ total_count: 101, workflow_runs: runs }, { link })
					: json({ total_count: 102, workflow_runs: [run(301), run(302)] });
			},
		});
		await assert.rejects(collect, { kind: 'incomplete-inventory' });
	}
});

test('rejects a changed run inventory after reading attempts', async () => {
	let listed = false;
	const { collect } = fixture({
		override(path) {
			if (path !== 'workflows/44/runs') return;
			const current = listed ? [run(201, { run_attempt: 2 })] : [run(201)];
			listed = true;
			return json({ total_count: current.length, workflow_runs: current });
		},
	});
	await assert.rejects(collect, { kind: 'incomplete-inventory' });
});

const bounds = { runId: '201', attempt: 1, executionCommit: headSha };
const assembled = {
	id: 501, run_id: 201, head_sha: headSha, name: 'Assemble canonical observation',
	status: 'completed', conclusion: 'success',
	started_at: '2026-12-05T18:53:00Z', completed_at: '2026-12-05T18:54:00Z',
};

test('binds the exact attempt to its successful assembly interval, not last update', async () => {
	const { collectAssembly, calls } = fixture({
		override: path => path === 'runs/201/attempts/1/jobs' ? json({ total_count: 1, jobs: [assembled] }) : undefined,
	});
	assert.deepEqual(await collectAssembly(bounds), {
		...bounds, jobId: '501', startedAt: '2026-12-05T18:53:00.000Z', completedAt: '2026-12-05T18:54:00.000Z', reportLatestAt: '2026-12-05T18:54:00.999Z',
	});
	assert.ok(calls.includes('runs/201/attempts/1/jobs?per_page=100&page=1'));
});

test('keeps millisecond-precision bounds and preserves a successful assembly in a failed workflow', async () => {
	const { collectAssembly } = fixture({
		runs: [run(201, { conclusion: 'failure', updated_at: '2026-12-05T18:54:00.250Z' })],
		override: path => path.endsWith('/jobs') ? json({
			total_count: 1, jobs: [{ ...assembled, completed_at: '2026-12-05T18:54:00.125Z' }],
		}) : undefined,
	});
	const exact = await collectAssembly(bounds);
	assert.equal(exact.completedAt, '2026-12-05T18:54:00.125Z');
	assert.equal(exact.reportLatestAt, exact.completedAt);
});

test('whole-second uncertainty never extends beyond the provider attempt precision', async () => {
	const { collectAssembly } = fixture({
		runs: [run(201, { updated_at: '2026-12-05T18:54:00.250Z' })],
		override: path => path.endsWith('/jobs') ? json({ total_count: 1, jobs: [assembled] }) : undefined,
	});
	assert.equal((await collectAssembly(bounds)).reportLatestAt, '2026-12-05T18:54:00.250Z');
});

test('rejects missing, duplicate, failed, wrong-attempt and wrong-commit assembly jobs', async () => {
	for (const jobs of [
		[],
		[assembled, { ...assembled, id: 502 }],
		[{ ...assembled, conclusion: 'failure' }],
		[{ ...assembled, run_attempt: 2 }],
		[{ ...assembled, head_sha: 'b'.repeat(40) }],
		[{ ...assembled, completed_at: '2026-12-05T18:56:00Z' }],
	]) {
		const { collectAssembly } = fixture({
			override: path => path.endsWith('/jobs') ? json({ total_count: jobs.length, jobs }) : undefined,
		});
		await assert.rejects(collectAssembly(bounds), { name: 'ObservationCollectionError' });
	}
});

test('assembly provider errors stay unknown and cannot be interpreted as a missing report', async () => {
	const { collectAssembly } = fixture({
		override: path => path.endsWith('/jobs') ? new Response(null, { status: 404 }) : undefined,
	});
	await assert.rejects(collectAssembly(bounds), { kind: 'provider-unknown' });
});

test('opt-in completed prefix never reads attempts beyond the first pending formal run', async () => {
	const pending = run(202, { status: 'in_progress', conclusion: null });
	const { collect, calls } = fixture({ runs: [run(203), pending, run(201)], artifacts: { 201: [artifact(201, 1)] } });
	const result = await collect({ completedPrefix: true });
	assert.deepEqual(result.runs.map(row => row.runId), ['201']);
	assert.deepEqual(result.stoppedAt, {
		runId: '202', sequenceAt: '2026-12-05T18:47:00.000Z', executionCommit: headSha,
	});
	assert.equal(calls.filter(path => path.startsWith('workflows/44/runs')).length, 2);
	assert.deepEqual(calls.filter(path => path.startsWith('runs/')).map(path => path.split('?')[0]), [
		'runs/201/attempts/1', 'runs/201/artifacts',
	]);
	assert.equal(Object.hasOwn(result, 'publish'), false);
});

test('prefix mode represents empty prefix and full inventory differently', async () => {
	const pending = run(201, { status: 'queued', conclusion: null });
	const { collect, calls } = fixture({ runs: [run(202), pending] });
	const empty = await collect({ completedPrefix: true });
	assert.deepEqual(empty.runs, []);
	assert.equal(empty.stoppedAt.runId, '201');
	assert.ok(calls.every(path => !path.startsWith('runs/')));
	const full = await fixture().collect({ completedPrefix: true });
	assert.equal(full.runs.length, 1);
	assert.equal(full.stoppedAt, null);
	assert.equal(Object.hasOwn(await fixture().collect(), 'stoppedAt'), false);
});

test('prefix mode rejects changing or failed provider snapshots rather than emitting a partial result', async () => {
	const pending = run(202, { status: 'in_progress', conclusion: null });
	for (const scenario of ['transition', 'outage']) {
		let listing = 0;
		const { collect } = fixture({
			runs: [run(201), pending],
			override(path) {
				if (path !== 'workflows/44/runs' || ++listing !== 2) return;
				return scenario === 'transition'
					? json({ total_count: 2, workflow_runs: [run(201), run(202)] })
					: new Response(null, { status: 503 });
			},
		});
		await assert.rejects(collect({ completedPrefix: true }), {
			kind: scenario === 'transition' ? 'incomplete-inventory' : 'provider-unknown',
		});
	}
});

function retainedBinding({ executionCommit = headSha, validArtifact = false } = {}) {
	const sha256 = value => createHash('sha256').update(value).digest('hex');
	const observation = {
		version: 2, runId: '201', stage: 'required-selfhost', executionCommit, promotionSubjectId: 'c'.repeat(64),
		completedAt: '2026-12-05T18:49:00.000Z', outcome: 'product-failed', countsTowardPromotion: true,
		unexplainedDifferentials: 0, evidence: [{ id: 'unit-tests', status: 'failed', sha256: 'd'.repeat(64) }],
	};
	const bytesSha256 = sha256(JSON.stringify({ schemaVersion: 1, claim: 'required-selfhost-promotion-observation',
		productionEligible: false, observationSha256: sha256(JSON.stringify(observation)), observation }));
	const ledger = {
		version: 2, stage: 'required-selfhost', generation: 1, parentLedgerSha256: null,
		migration: { sourceHistoryVersion: 1, strategy: 'fresh-v2-no-backfill', promotionCreditRuns: 0, promotionCreditDays: 0,
			reason: 'v1-missing-promotion-subject-closure-and-current-required-evidence' },
		runs: [{ runId: '201', sequenceAt: '2026-12-05T18:47:00.000Z', executionCommit, freezeBoundary: null,
			promotionEffectiveAttemptCount: 1, attempts: [{ attempt: 1, startedAt: '2026-12-05T18:48:00.000Z',
				completedAt: '2026-12-05T18:50:00.000Z', providerConclusion: 'failure',
				artifactState: validArtifact ? 'valid' : 'missing',
				artifact: validArtifact ? { archiveSha256: 'b'.repeat(64), bytesSha256, observation } : null,
			}],
		}],
	};
	const bytes = Buffer.from(JSON.stringify(ledger));
	return { bytes, expectedSha256: sha256(bytes), expectedGeneration: 1 };
}

function retainedRerun(artifacts, { first = {}, override } = {}) {
	return fixture({
		runs: [run(201, { run_attempt: 2, run_started_at: '2026-12-05T19:48:00Z', updated_at: '2026-12-05T19:55:00Z' })],
		attempts: { '201/1': run(201, { conclusion: 'failure', ...first }) },
		artifacts: { 201: artifacts },
		override,
	});
}

test('only a matching retained attempt survives provider archive expiry or disappearance', async () => {
	for (const earlier of [[], [artifact(201, 1, { expired: true })]]) {
		const { collect } = retainedRerun([...earlier, artifact(201, 2)]);
		await assert.rejects(collect(), { kind: 'attempt-gap' });
		const retainedParent = retainedBinding({ validArtifact: true });
		const result = await collect({ retainedParent });
		assert.equal(result.retainedLedgerSha256, retainedParent.expectedSha256);
		assert.deepEqual(result.runs[0].retainedAttemptNumbers, [1]);
		assert.equal(result.runs[0].attempts[0].artifact.state, earlier.length ? 'expired' : 'missing');
		assert.equal(result.runs[0].attempts[1].artifact.state, 'available');
		assert.equal(Object.hasOwn(result, 'publish'), false);
	}
});

test('retained history cannot replace different provider identity or changed bytes', async () => {
	const retainedParent = retainedBinding({ validArtifact: true });
	const rejected = [
		fixture({ runs: [] }),
		fixture({ runs: [run(201, { head_sha: 'f'.repeat(40) })] }),
		retainedRerun([artifact(201, 2)], { first: { conclusion: 'cancelled' } }),
		retainedRerun([artifact(201, 2)], { first: { run_started_at: '2026-12-05T18:48:01Z' } }),
		retainedRerun([artifact(201, 1, { digest: 'sha256:' + 'f'.repeat(64) }), artifact(201, 2)]),
	];
	for (const { collect } of rejected) await assert.rejects(collect({ retainedParent }), { kind: 'attempt-gap' });
});

test('invalid parent binding fails before provider reads, and provider outage remains unknown with a valid parent', async () => {
	const retainedParent = retainedBinding();
	const { collect, calls } = fixture();
	await assert.rejects(collect({ retainedParent: { ...retainedParent, expectedSha256: '0'.repeat(64) } }), /digest differs/u);
	assert.deepEqual(calls, []);
	const outage = retainedRerun([artifact(201, 2)], {
		override: path => path.endsWith('/artifacts') ? new Response(null, { status: 503 }) : undefined,
	});
	await assert.rejects(outage.collect({ retainedParent }), { kind: 'provider-unknown' });
});

test('a retained parent cannot hide an unrecorded earlier attempt in a later rerun', async () => {
	const retainedParent = retainedBinding();
	const { collect } = fixture({
		runs: [run(201, { run_attempt: 3, run_started_at: '2026-12-05T20:48:00Z', updated_at: '2026-12-05T20:55:00Z' })],
		attempts: {
			'201/1': run(201, { conclusion: 'failure' }),
			'201/2': run(201, { run_attempt: 2, run_started_at: '2026-12-05T19:48:00Z', updated_at: '2026-12-05T19:55:00Z' }),
		},
		artifacts: { 201: [artifact(201, 3)] },
	});
	await assert.rejects(collect({ retainedParent }), /Earlier observation artifact is not retained: selfhost-promotion-observation-201-2/u);
});
