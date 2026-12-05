import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';

const maxArchiveBytes = 256 * 1024;
const maxReportBytes = 64 * 1024;
const expectedName = Buffer.from('observation.json');

function invalid(message) {
	throw new Error('Invalid Self-host observation archive: ' + message);
}

function archiveMatchesProvider(archive, { sizeInBytes, providerDigest }) {
	if (!Buffer.isBuffer(archive) || archive.length === 0 || archive.length > maxArchiveBytes) {
		invalid('archive size is outside the supported bound');
	}
	if (!Number.isSafeInteger(sizeInBytes) || archive.length !== sizeInBytes) {
		invalid('archive byte length disagrees with provider metadata');
	}
	if (typeof providerDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(providerDigest)) {
		invalid('a canonical provider SHA-256 digest is required');
	}
	const computed = createHash('sha256').update(archive).digest('hex');
	if ('sha256:' + computed !== providerDigest) invalid('archive digest disagrees with provider metadata');
	return computed;
}

function validateEntry(entry) {
	if (!Buffer.isBuffer(entry.fileName) || !entry.fileName.equals(expectedName)) {
		invalid('expected exactly one root observation.json entry');
	}
	// DOS directory bit and Unix file mode are purely observed metadata; never
	// create a filesystem entry, even for an archive claiming a regular file.
	const unixType = (entry.externalFileAttributes >>> 16) & 0xf000;
	if ((entry.externalFileAttributes & 0x10) || (unixType !== 0 && unixType !== 0x8000)) {
		invalid('observation entry is not a regular file');
	}
	if (entry.isEncrypted() || (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)) {
		invalid('observation compression or encryption is unsupported');
	}
	if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize <= 0 || entry.uncompressedSize > maxReportBytes) {
		invalid('observation entry exceeds the supported size');
	}
}

async function validateLocalHeader(zip, entry) {
	const local = await zip.readLocalFileHeaderPromise(entry);
	if (!local.fileName.equals(entry.fileName) || local.compressionMethod !== entry.compressionMethod
		|| local.generalPurposeBitFlag !== entry.generalPurposeBitFlag) {
		invalid('local header disagrees with the central entry');
	}
	// Streaming ZIPs can leave these fields to a data descriptor. Otherwise
	// the bounded non-ZIP64 observation sizes and CRC must agree in both places.
	if ((entry.generalPurposeBitFlag & 0x8) === 0 && (
		local.crc32 !== entry.crc32 || local.compressedSize !== entry.compressedSize
		|| local.uncompressedSize !== entry.uncompressedSize
	)) {
		invalid('local header sizes or CRC disagree with the central entry');
	}
}

async function readReport(zip, entry) {
	const chunks = [];
	let count = 0;
	for await (const chunk of await zip.openReadStreamPromise(entry)) {
		count += chunk.length;
		if (count > maxReportBytes || count > entry.uncompressedSize) invalid('expanded observation exceeds its supported size');
		chunks.push(chunk);
	}
	const bytes = Buffer.concat(chunks, count);
	if (count !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) {
		invalid('observation entry integrity check failed');
	}
	return bytes;
}

/**
 * Validate an already bounded in-memory ZIP against provider metadata and
 * return the one declared root report without extracting anything to disk. This function does not fetch, verify provider
 * authentication, validate the report identity, or grant promotion credit.
 */
export async function readSelfhostObservationArchive(archive, metadata) {
	if (!Buffer.isBuffer(archive) || archive.length > maxArchiveBytes) invalid('archive size is outside the supported bound');
	const input = Buffer.from(archive);
	const archiveSha256 = archiveMatchesProvider(input, metadata ?? {});
	const zip = await yauzl.fromBufferPromise(input, { decodeStrings: false, validateEntrySizes: true, autoClose: true });
	try {
		if (zip.entryCount !== 1) invalid('archive must contain a single report');
		let reportBytes;
		for await (const entry of zip.eachEntry()) {
			if (reportBytes !== undefined) invalid('extra archive entry');
			validateEntry(entry);
			await validateLocalHeader(zip, entry);
			reportBytes = await readReport(zip, entry);
		}
		if (reportBytes === undefined) invalid('observation entry was not found');
		return { archiveSha256, reportBytes };
	} finally {
		zip.close();
	}
}
