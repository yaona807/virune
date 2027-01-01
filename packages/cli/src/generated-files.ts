// Generated from packages/compiler/src/project/generated-files.ts; run node scripts/sync-generated-file-planner.mjs.
import { createHash, randomUUID } from 'node:crypto';
import { readFile as read, writeFile as write } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';

// Rebuilds check many small JS files and source maps. The callback
// implementations cost less per file in this loop.
const readFile = promisify(read);
const writeFile = promisify(write);

export interface GeneratedFile {
	readonly sourcePath: string;
	readonly producerIdentity?: string;
	readonly path: string;
	readonly text: string;
}

function fingerprint(data: Buffer): string {
	return createHash('sha256').update(data).digest('hex');
}

async function existing(path: string): Promise<Buffer | undefined> {
	try { return await readFile(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

async function readReceipts(path: string): Promise<Map<string, string>> {
	const bytes = await existing(path);
	if (!bytes) return new Map();
	let record: unknown;
	try { record = JSON.parse(bytes.toString('utf8')); }
	catch { return new Map(); }
	if (typeof record !== 'object' || record === null || Array.isArray(record)) return new Map();
	const receipts = new Map<string, string>();
	for (const [key, value] of Object.entries(record)) {
		if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) return new Map();
		receipts.set(key, value);
	}
	return receipts;
}

// In-place builds and parent output directories can mix hand-written files
// and prior outputs in the same directory. Record the exact bytes from each producer and destination.
// Unknown files can only be adopted when they already match the output.
export async function planGeneratedFiles<T extends GeneratedFile>(root: string, files: readonly T[], inSource: (file: T) => boolean) {
	const conflicts: T[] = [];
	const receiptPath = join(root, '.virune-cache', 'in-place-v1.json');
	const shared = files.filter(inSource);
	const receipts = shared.length ? await readReceipts(receiptPath) : undefined;
	const pending = new Map<T, string | undefined>();
	let changed = false;
	if (receipts) {
		// Bound outstanding reads, and process each batch in emission order.
		const batchSize = 8;
		for (let i = 0; i < shared.length; i += batchSize) {
			const batch = shared.slice(i, i + batchSize);
			const inputs = await Promise.all(batch.map(file => existing(file.path)));
			for (const [index, file] of batch.entries()) {
				const identity = [relative(root, file.sourcePath), relative(root, file.path)];
				if (file.producerIdentity !== undefined) identity.push(file.producerIdentity);
				const key = JSON.stringify(identity);
				const current = inputs[index];
				const output = Buffer.from(file.text);
				const recorded = receipts.get(key);
				if (!current?.equals(output)) {
					const before = current === undefined ? undefined : fingerprint(current);
					if (before !== undefined && recorded !== before) conflicts.push(file);
					else pending.set(file, before);
				}
				const after = fingerprint(output);
				if (recorded !== after) {
					receipts.set(key, after);
					changed = true;
				}
			}
		}
	}
	return {
		conflicts,
		async write(prepareReceipts = false) {
			if (conflicts.length) throw new Error('Cannot overwrite a source file during in-place emission');
			let pendingPath: string | undefined;
			const stageReceipt = async () => {
				if (!receipts || !changed || pendingPath !== undefined) return;
				await mkdir(dirname(receiptPath), { recursive: true });
				const staged = receiptPath + '.' + randomUUID();
				await writeFile(staged, JSON.stringify(Object.fromEntries(receipts)) + '\n', { flag: 'wx' });
				pendingPath = staged;
			};
			try {
				// Binding output may be outside the project. Verify the ownership
				// record is writable before changing that output.
				if (prepareReceipts) await stageReceipt();
				const directories = new Set<string>();
				for (const file of files) {
					if (receipts && !pending.has(file) && inSource(file)) continue;
					const parent = dirname(file.path);
					if (!directories.has(parent)) {
						await mkdir(parent, { recursive: true });
						directories.add(parent);
					}
					const before = pending.get(file);
					if (before !== undefined && fingerprint(await readFile(file.path)) !== before) {
						throw new Error('Output changed during the build: ' + relative(root, file.path));
					}
					await writeFile(file.path, file.text, { encoding: 'utf8', flag: pending.has(file) && before === undefined ? 'wx' : 'w' });
				}
				if (receipts && changed) await stageReceipt();
				if (pendingPath !== undefined) {
					await rename(pendingPath, receiptPath);
					pendingPath = undefined;
				}
			} finally {
				if (pendingPath !== undefined) await rm(pendingPath, { force: true });
			}
		},
	};
}
