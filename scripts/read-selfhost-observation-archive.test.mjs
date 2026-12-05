import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { readSelfhostObservationArchive } from './read-selfhost-observation-archive.mjs';

// Deterministic stored/deflated single-entry fixture builder. The runtime
// reader remains the pinned archive library, not this fixture encoder.
function zipFixture(entries) {
	const files = [];
	const directory = [];
	let offset = 0;
	for (const { name = 'observation.json', text = '{}', method = 8, attrs = 0, checksum } of entries) {
		const fileName = Buffer.from(name);
		const bytes = Buffer.from(text);
		const compressed = method === 8 ? deflateRawSync(bytes) : bytes;
		const crc = checksum ?? crc32(bytes);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(bytes.length, 22);
		local.writeUInt16LE(fileName.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(0x314, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(compressed.length, 20);
		central.writeUInt32LE(bytes.length, 24);
		central.writeUInt16LE(fileName.length, 28);
		central.writeUInt32LE(attrs, 38);
		central.writeUInt32LE(offset, 42);
		files.push(local, fileName, compressed);
		directory.push(central, fileName);
		offset += local.length + fileName.length + compressed.length;
	}
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.reduce((size, item) => size + item.length, 0), 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...files, ...directory, end]);
}

function metadata(archive) {
	return { sizeInBytes: archive.length, providerDigest: 'sha256:' + createHash('sha256').update(archive).digest('hex') };
}

test('verified stored and deflated fixtures yield only the raw observation bytes', async () => {
	for (const method of [0, 8]) {
		const text = '{"claim":"example"}';
		const archive = zipFixture([{ method, text }]);
		const integrity = metadata(archive);
		const result = await readSelfhostObservationArchive(archive, integrity);
		assert.deepEqual(result, { archiveSha256: integrity.providerDigest.slice(7), reportBytes: Buffer.from(text) });
	}
});

test('provider archive size and digest must match before any report is returned', async () => {
	const archive = zipFixture([{}]);
	await assert.rejects(readSelfhostObservationArchive(archive, { ...metadata(archive), sizeInBytes: 1 }), /byte length/u);
	await assert.rejects(readSelfhostObservationArchive(archive, { ...metadata(archive), providerDigest: null }), /canonical provider SHA-256/u);
	await assert.rejects(readSelfhostObservationArchive(archive, { ...metadata(archive), providerDigest: 'sha256:' + 'c'.repeat(64) }), /digest disagrees/u);
	await assert.rejects(readSelfhostObservationArchive(Buffer.alloc(256 * 1024 + 1), {}), /archive size/u);
});

test('entries must be single, named exactly, regular and bounded', async () => {
	for (const [entries, failure] of [
		[[], /single report/u],
		[[{}, { name: 'other.json' }], /single report/u],
		[[{ name: 'other.json' }], /root observation.json/u],
		[[{ attrs: 0x10 }], /not a regular file/u],
		[[{ attrs: 0xa0000000 }], /not a regular file/u],
		[[{ text: ' '.repeat(64 * 1024 + 1) }], /supported size/u],
		[[{ checksum: 0 }], /integrity check failed/u],
	]) {
		const archive = zipFixture(entries);
		await assert.rejects(readSelfhostObservationArchive(archive, metadata(archive)), failure);
	}
});


test('a local header must describe the same report and format as its directory entry', async () => {
	for (const alter of [
		bytes => bytes.write('x', 30, 'utf8'),
		bytes => bytes.writeUInt16LE(0, 8),
		bytes => bytes.writeUInt16LE(8, 6),
		bytes => bytes.writeUInt32LE(1, 22),
	]) {
		const archive = zipFixture([{}]);
		alter(archive);
		await assert.rejects(readSelfhostObservationArchive(archive, metadata(archive)), /local header/u);
	}
});
