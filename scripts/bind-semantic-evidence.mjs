// Local attribution experiment only. A separate trusted controller must select
// an immutable analyzer tree, resolve current Git objects and supply their
// bytes. No value from the reviewed tree or a receipt selects the analyzer.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { buildDemoIdentity } from './demo-semantic-evidence.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'scripts/compare-semantic-evidence.mjs');
const execute = promisify(execFile);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const hashFile = path => sha256(readFileSync(path));

function localModel() {
	const closure = { ...buildDemoIdentity(), platform: 'neutral', profile: 'single-file-public-function-demo' };
	const reporterSha256 = hashFile(cli);
	const digest = sha256(JSON.stringify({
		snapshotVersion: 1, closure, reporterSha256,
		bindingSha256: hashFile(new URL(import.meta.url)),
		inventorySha256: hashFile(new URL('./semantic-compiled-identity.mjs', import.meta.url)),
	}));
	return { closure, reporterSha256, digest };
}

// For provisioning in a trusted checkout. This local inventory cannot attest
// installed dependencies, authenticate a release or grant its own authority.
export function experimentalReviewModelSha256() {
	return localModel().digest;
}

function requireInput(valid) {
	if (!valid) throw new Error('Invalid experimental evidence selection or source bytes.');
}

function fields(value, keys) {
	requireInput(value && Object.getPrototypeOf(value) === Object.prototype
		&& Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function positiveId(value) {
	requireInput(Number.isSafeInteger(value) && value > 0);
	return value;
}

function portablePath(path) {
	requireInput(typeof path === 'string' && path.length <= 512
		&& path.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/u.test(part) && !part.endsWith('.')));
	return path;
}

function revision(selection, bytes) {
	fields(selection, ['commit', 'sourceSha256']);
	requireInput(typeof selection.commit === 'string' && /^[a-f0-9]{40}$/u.test(selection.commit)
		&& !/^0+$/u.test(selection.commit) && selection.sourceSha256 === sha256(bytes));
	return { commit: selection.commit, sourceSha256: selection.sourceSha256 };
}

function binding(selection, before, after, model) {
	const review = selection?.role === 'review';
	requireInput(review || selection?.role === 'merge-group');
	fields(selection, ['role', 'repositoryId', 'baseRef', 'sourcePath', 'modelSha256', 'base',
		...(review ? ['pullRequest', 'head'] : ['candidate'])]);
	requireInput(portablePath(selection.sourcePath).endsWith('.virune'));
	requireInput(portablePath(selection.baseRef).startsWith('refs/heads/'));
	if (selection.modelSha256 !== model.digest) throw new Error('Incompatible experimental evidence model.');
	return {
		role: selection.role,
		repositoryId: positiveId(selection.repositoryId),
		baseRef: selection.baseRef,
		sourcePath: selection.sourcePath,
		modelSha256: model.digest,
		base: revision(selection.base, before),
		...(review
			? { pullRequest: positiveId(selection.pullRequest), head: revision(selection.head, after) }
			: { candidate: revision(selection.candidate, after) }),
	};
}

async function freshComparison(before, after) {
	const directory = await mkdtemp(join(tmpdir(), 'virune-evidence-'));
	const base = join(directory, 'base.virune');
	const head = join(directory, 'head.virune');
	try {
		await writeFile(base, before, { flag: 'wx', mode: 0o600 });
		await writeFile(head, after, { flag: 'wx', mode: 0o600 });
		// Node permissions constrain accidental access. An actual gate still
		// needs OS isolation, no network or secrets, and CPU / total RAM limits.
		const readable = [
			...['scripts', 'node_modules', 'packages/compiler/dist/src', 'packages/stdlib/dist',
				'packages/runtime/dist/src', 'package-lock.json'].map(path => join(root, path)),
			base, head,
		];
		const { stdout, stderr } = await execute(process.execPath, [
			'--permission', '--no-addons', '--disable-proto=throw', '--disallow-code-generation-from-strings',
			'--max-old-space-size=256', ...readable.map(path => '--allow-fs-read=' + path),
			cli, '--base', base, '--head', head,
		], {
			cwd: root, env: {}, timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
		});
		if (stderr) throw new Error('Unexpected analyzer output.');
		return JSON.parse(stdout);
	} catch {
		// Never relay child stderr, source-controlled text or temporary paths.
		throw new Error('Incomplete experimental evidence. No comparison available.');
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/**
 * Inputs are two bounded file contents, never a checkout, wrapper, plugin
 * or precomputed fact table. A group's entire delta belongs to the group.
 * The returned JSON bytes are an artifact, unsuitable for shell interpolation.
 */
export async function createExperimentalBoundEvidence(selection, baseBytes, targetBytes) {
	for (const input of [baseBytes, targetBytes]) requireInput(Buffer.isBuffer(input) && input.length <= 64 * 1024);
	const before = Buffer.from(baseBytes);
	const after = Buffer.from(targetBytes);
	const model = localModel();
	const subject = binding(selection, before, after, model);
	const report = await freshComparison(before, after);
	if (report?.schemaVersion !== 1 || report.experimental !== true || report.reporterSha256 !== model.reporterSha256) {
		throw new Error('Incompatible experimental evidence reporter.');
	}
	for (const [snapshot, bytes] of [[report.base, before], [report.head, after]]) {
		if (snapshot?.version !== 1 || snapshot.experimental !== true || snapshot.rootScope?.status !== 'partial'
			|| snapshot.roots?.length !== 1 || snapshot.roots[0].root !== 'read'
			|| !isDeepStrictEqual(snapshot.closure, { ...model.closure, sourceManifestSha256: sha256(bytes) })) {
			throw new Error('Incompatible experimental snapshot or input closure.');
		}
	}
	return Buffer.from(JSON.stringify({ version: 1, experimental: true, status: 'partial', subject, report }));
}

// Do not deserialize a cached receipt or accept a self-reported digest.
// Recompute from the controller's current selection, including both revisions.
export async function reproduceExperimentalBoundEvidence(selection, baseBytes, targetBytes, previous) {
	requireInput(Buffer.isBuffer(previous) && previous.length <= 8 * 1024 * 1024);
	const expected = Buffer.from(previous);
	const fresh = await createExperimentalBoundEvidence(selection, baseBytes, targetBytes);
	if (!fresh.equals(expected)) throw new Error('Stale or inconsistent experimental evidence.');
	return fresh;
}
