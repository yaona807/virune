// Optional preflight, imported by an independently trusted controller.
// Inspect a dedicated, immutable analyzer image **without importing it**.
// This measures disk bytes, not execution, permission bits or authority.
import { createHash } from 'node:crypto';
import {
	closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync,
} from 'node:fs';
import { isAbsolute, join, parse, resolve } from 'node:path';

const maxEntries = 4096;
const maxTreeBytes = 16 * 1024 * 1024;
const maxExecutableBytes = 256 * 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function requireMaterial(condition) {
	if (!condition) throw new Error('Unsupported material');
}

function fileDigest(path, stat, remaining, buffer) {
	requireMaterial(stat.isFile() && stat.size <= remaining);
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const opened = fstatSync(fd);
		requireMaterial(opened.isFile() && opened.dev === stat.dev && opened.ino === stat.ino && opened.size === stat.size);
		const hash = createHash('sha256');
		let left = stat.size;
		while (left > 0) {
			const n = readSync(fd, buffer, 0, Math.min(left, buffer.length), null);
			requireMaterial(n > 0);
			hash.update(buffer.subarray(0, n));
			left -= n;
		}
		requireMaterial(readSync(fd, buffer, 0, 1, null) === 0);
		return { bytes: stat.size, sha256: hash.digest('hex') };
	} finally {
		closeSync(fd);
	}
}

function tree(root, buffer) {
	requireMaterial(isAbsolute(root) && root !== parse(root).root && resolve(root) === root);
	requireMaterial(realpathSync.native(root) === root && lstatSync(root).isDirectory());
	const directories = [];
	const files = [];
	const seen = new Set();
	let remaining = maxTreeBytes;
	function visit(parent, parts) {
		const directory = opendirSync(parent);
		try {
			let entry;
			while ((entry = directory.readSync()) !== null) {
				const name = entry.name;
				requireMaterial(seen.size < maxEntries && parts.length < 32);
				requireMaterial(/^[A-Za-z0-9._@+-]+$/u.test(name) && !name.endsWith('.')
					&& !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name));
				const components = [...parts, name];
				const key = components.join('/');
				requireMaterial(key.length <= 1024 && !seen.has(key.toUpperCase()));
				seen.add(key.toUpperCase());
				const path = join(parent, name);
				const stat = lstatSync(path);
				if (stat.isDirectory()) {
					directories.push(key);
					visit(path, components);
				} else {
					requireMaterial(stat.isFile() && stat.nlink === 1);
					const item = fileDigest(path, stat, remaining, buffer);
					remaining -= item.bytes;
					files.push({ path: key, ...item });
				}
			}
		} finally {
			directory.closeSync();
		}
	}
	visit(root, []);
	requireMaterial(files.length > 0);
	directories.sort();
	files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	return { bytes: maxTreeBytes - remaining, directories, files };
}

export function inventoryExperimentalAnalyzer(root) {
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const materials = tree(root, buffer);
		const executable = realpathSync.native(process.execPath);
		const inventory = {
			schemaVersion: 1, experimental: true, kind: 'analyzer-materials',
			node: {
				version: process.version, platform: process.platform, arch: process.arch,
				...fileDigest(executable, lstatSync(executable), maxExecutableBytes, buffer),
			},
			materials,
		};
		return { inventory, inventorySha256: digest(JSON.stringify(inventory)) };
	} catch {
		// Do not expose local paths, platform errors or raw directory entries.
		throw new Error('Incomplete experimental analyzer inventory.');
	}
}

// The expected digest must come from an authorized, independent source.
// Never accept it from a reviewed checkout or an evidence receipt.
export function verifyExperimentalAnalyzer(root, expectedSha256) {
	if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedSha256)) {
		throw new Error('Expected a trusted analyzer inventory digest.');
	}
	const current = inventoryExperimentalAnalyzer(root);
	if (current.inventorySha256 !== expectedSha256) throw new Error('Analyzer materials differ from the trusted inventory.');
	return current;
}
