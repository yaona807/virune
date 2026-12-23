import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { downloadSelfhostObservationArchive, ObservationDownloadError, readSelfhostObservationDownload } from './read-selfhost-observation-download.mjs';

function response(chunks, { headers, status, failure } = {}) {
	let position = 0;
	let cancelled = false;
	const body = new ReadableStream({
		pull(controller) {
			if (position < chunks.length) controller.enqueue(chunks[position++]);
			else if (failure) controller.error(new Error('transport failed'));
			else controller.close();
		},
		cancel() {
			cancelled = true;
		},
	}, { highWaterMark: 0 });
	return { body, headers: new Headers(headers), status: status ?? 200, cancelled: () => cancelled };
}

test('returns exact binary archive response with or without a length header', async () => {
	for (const headers of [undefined, { 'content-length': '3' }]) {
		const download = response([Buffer.from([0, 255]), Buffer.from([1])], { headers });
		assert.deepEqual(await readSelfhostObservationDownload(download, 3), Buffer.from([0, 255, 1]));
		assert.equal(download.body.locked, false);
	}
});

test('rejects listed and HTTP length mismatches before reading the body', async () => {
	for (const n of [0, 256 * 1024 + 1, 1.5]) {
		const download = response([]);
		await assert.rejects(readSelfhostObservationDownload(download, n), /outside the supported bound/u);
		assert.equal(download.cancelled(), true);
	}
	const download = response([Buffer.from('ab')], { headers: { 'content-length': '2' } });
	await assert.rejects(readSelfhostObservationDownload(download, 3), /content length disagrees/u);
	assert.equal(download.cancelled(), true);
});

test('rejects excess bytes even after exactly the listed size has arrived', async () => {
	const download = response([Buffer.from('ab'), Buffer.from('c')]);
	await assert.rejects(readSelfhostObservationDownload(download, 2), /exceeds its byte bound/u);
	assert.equal(download.cancelled(), true);
	assert.equal(download.body.locked, false);
});

test('does not infer missing from partial content, truncation, or a transport error', async () => {
	for (const status of [206, 302, 404, 410, 429, 503]) {
		const download = response([], { status });
		await assert.rejects(readSelfhostObservationDownload(download, 1), ObservationDownloadError);
		assert.equal(download.cancelled(), true);
	}
	await assert.rejects(readSelfhostObservationDownload(response([Buffer.from('a')]), 2), /ended before/u);
	await assert.rejects(readSelfhostObservationDownload(response([Buffer.from('a')], { failure: true }), 1), /could not be read/u);
});

const artifact = { state: 'available', id: '123', sizeInBytes: 2, providerDigest: 'sha256:' + createHash('sha256').update('ab').digest('hex') };
const token = 'test_token';
const storage = 'https://artifactstorage.blob.core.windows.net/container/archive.zip?signature=not-real';

test('only the exact GitHub endpoint receives the token and storage cannot redirect again', async () => {
	const calls = [];
	const fetchImpl = async (url, options) => {
		calls.push({ url: String(url), options });
		return calls.length === 1 ? response([], { status: 302, headers: { location: storage } }) : response([Buffer.from('ab')]);
	};
	assert.deepEqual(await downloadSelfhostObservationArchive({ artifact, token, fetchImpl }), Buffer.from('ab'));
	assert.equal(calls.length, 2);
	assert.equal(calls[0].url, 'https://api.github.com/repos/yaona807/virune/actions/artifacts/123/zip');
	assert.equal(calls[0].options.headers.Authorization, 'Bearer ' + token);
	assert.equal(calls[0].options.redirect, 'manual');
	assert.equal(calls[1].url, storage);
	assert.deepEqual(calls[1].options, { credentials: 'omit', redirect: 'error', signal: calls[0].options.signal });
});

test('rejects unlisted metadata, unexpected response codes, and unsupported storage destinations', async () => {
	for (const invalid of [{ ...artifact, state: 'expired' }, { ...artifact, id: '0' }, { ...artifact, providerDigest: null }]) {
		await assert.rejects(downloadSelfhostObservationArchive({ artifact: invalid, token, fetchImpl: () => assert.fail() }), /complete integrity metadata/u);
	}
	for (const location of [null, 'http://artifactstorage.blob.core.windows.net/z', 'https://example.net/z', 'https://artifactstorage.blob.core.windows.net:8443/z']) {
		let calls = 0;
		const fetchImpl = async () => {
			assert.equal(++calls, 1);
			return response([], { status: 302, headers: location === null ? {} : { location } });
		};
		await assert.rejects(downloadSelfhostObservationArchive({ artifact, token, fetchImpl }), ObservationDownloadError);
		assert.equal(calls, 1);
	}
	for (const status of [200, 301, 404, 410, 500]) {
		const fetchImpl = async () => response([], { status });
		await assert.rejects(downloadSelfhostObservationArchive({ artifact, token, fetchImpl }), /Expected GitHub artifact redirect/u);
	}
});

test('transport errors do not surface signed URLs or authorization details', async () => {
	const fetchImpl = async () => { throw new Error(storage + token); };
	await assert.rejects(downloadSelfhostObservationArchive({ artifact, token, fetchImpl }), { message: 'GitHub artifact download failed' });
});

test('rejects same-size bytes that disagree with the immutable listing digest', async () => {
	let attempt = 0;
	const fetchImpl = async () => ++attempt === 1
		? response([], { status: 302, headers: { location: storage } })
		: response([Buffer.from('ac')]);
	await assert.rejects(downloadSelfhostObservationArchive({ artifact, token, fetchImpl }), /listed archive digest/u);
});
