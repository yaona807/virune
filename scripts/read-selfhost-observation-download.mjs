import { createHash } from 'node:crypto';

const maxArchiveBytes = 256 * 1024;

export class ObservationDownloadError extends Error {
	constructor(message) {
		super(message);
		this.name = 'ObservationDownloadError';
	}
}

/**
 * Read only the listed number of archive bytes from the final HTTP response.
 * This is not a fetcher: the caller owns provenance, redirects, and deadlines.
 * Failure to read the response never constitutes proof that an artifact is absent.
 */
export async function readSelfhostObservationDownload(response, expectedSize) {
	const reader = response?.body?.getReader();
	try {
		if (!archiveSizeSupported(expectedSize)) {
			throw new ObservationDownloadError('Listed archive size is outside the supported bound');
		}
		if (response?.status !== 200 || !reader) {
			throw new ObservationDownloadError('Expected a complete HTTP 200 archive response');
		}
		const contentLength = response.headers.get('content-length');
		if (contentLength !== null && contentLength !== String(expectedSize)) {
			throw new ObservationDownloadError('HTTP content length disagrees with listed archive size');
		}
		const result = Buffer.alloc(expectedSize);
		let offset = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!(value instanceof Uint8Array) || value.byteLength === 0 || value.byteLength > expectedSize - offset) {
				throw new ObservationDownloadError('Archive response exceeds its byte bound or contains an invalid chunk');
			}
			result.set(value, offset);
			offset += value.byteLength;
		}
		if (offset !== expectedSize) throw new ObservationDownloadError('Archive response ended before the listed size');
		return result;
	} catch (error) {
		// Do not wait for a failing producer to acknowledge cancellation.
		void reader?.cancel().catch(() => {});
		if (error instanceof ObservationDownloadError) throw error;
		throw new ObservationDownloadError('Archive response body could not be read');
	} finally {
		reader?.releaseLock();
	}
}

function archiveSizeSupported(size) {
	return Number.isSafeInteger(size) && size >= 1 && size <= maxArchiveBytes;
}

function artifactRedirect(location) {
	if (!location) throw new ObservationDownloadError('GitHub artifact redirect has no location');
	const url = new URL(location);
	// GitHub documents these for Actions artifact traffic. Reject new domains
	// until they are verified rather than following arbitrary URLs.
	const allowed = url.hostname === 'results-receiver.actions.githubusercontent.com'
		|| /^[a-z0-9]+\.blob\.core\.windows\.net$/u.test(url.hostname);
	if (url.protocol !== 'https:' || !allowed || url.port || url.username || url.password || url.hash) {
		throw new ObservationDownloadError('GitHub artifact redirect destination is not supported');
	}
	return url;
}

/**
 * Download a listed artifact with one authenticated request to the fixed
 * repository endpoint and one credential-free request to the storage service.
 * The caller must bind the listing to the exact run/attempt and validate the
 * ZIP structure and report separately. No failure proves artifact absence.
 */
export async function downloadSelfhostObservationArchive({ artifact, token, fetchImpl = fetch } = {}) {
	const id = artifact?.id;
	const size = artifact?.sizeInBytes;
	const digest = artifact?.providerDigest;
	if (artifact?.state !== 'available' || typeof id !== 'string' || !/^[1-9][0-9]*$/u.test(id)
		|| !Number.isSafeInteger(Number(id)) || !archiveSizeSupported(size)
		|| typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(digest)) {
		throw new ObservationDownloadError('Expected a listed artifact with complete integrity metadata');
	}
	if (typeof token !== 'string' || !/^[A-Za-z0-9,_-]+$/u.test(token)) {
		throw new ObservationDownloadError('Expected a GitHub read token');
	}
	const signal = AbortSignal.timeout(15000);
	const endpoint = new URL('https://api.github.com/repos/yaona807/virune/actions/artifacts/' + id + '/zip');
	try {
		const response = await fetchImpl(endpoint, {
			redirect: 'manual',
			credentials: 'omit',
			signal,
			headers: {
				Accept: 'application/vnd.github+json',
				'X-GitHub-Api-Version': '2022-11-28',
				Authorization: 'Bearer ' + token,
			},
		});
		void response.body?.cancel().catch(() => {});
		if (response.status !== 302) throw new ObservationDownloadError('Expected GitHub artifact redirect');
		const destination = artifactRedirect(response.headers.get('location'));
		const archive = await fetchImpl(destination, { redirect: 'error', credentials: 'omit', signal });
		const bytes = await readSelfhostObservationDownload(archive, size);
		if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== digest) {
			throw new ObservationDownloadError('Downloaded bytes do not match the listed archive digest');
		}
		return bytes;
	} catch (error) {
		if (error instanceof ObservationDownloadError) throw error;
		// Undici failures and signed redirect locations can contain sensitive URLs.
		throw new ObservationDownloadError('GitHub artifact download failed');
	}
}
