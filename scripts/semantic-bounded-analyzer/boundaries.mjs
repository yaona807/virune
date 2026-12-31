// Supplemental resource probe. One opaque target, increasing references.
// Never execute the subject or print any part of its output.
import { createHash } from 'node:crypto';
import { withTemporaryExample } from '../semantic-analyzer-materials/example.mjs';
import { inventoryExperimentalAnalyzer } from '../semantic-analyzer-materials/inventory.mjs';
import { runExperimentalBoundedComparison } from './launch.mjs';
import { valid } from './cases.mjs';

const counts = [1, 8, 32, 128, 512, 1024, 2048];
if (process.platform !== 'linux' || process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--reverse')) {
	throw new Error('Expected a Linux host and an optional --reverse');
}
if (process.argv[2]) counts.reverse();

const result = withTemporaryExample(image => {
	const { inventorySha256 } = inventoryExperimentalAnalyzer(image);
	const original = valid.find(item => item.id === 'S1');
	const rows = counts.map(count => {
		const text = original.head.toString().replace('discard request()', 'discard request()\n    '.repeat(count));
		const head = Buffer.from(text);
		const run = limits => runExperimentalBoundedComparison(image, inventorySha256, original.base, head, limits);
		const regular = run();
		if (!regular.reportBytes) return { count, headBytes: head.length, reason: regular.reason };
		const bytes = regular.reportBytes;
		const screen = limits => {
			const row = run(limits);
			return row.reportBytes ? (bytes.equals(row.reportBytes) ? 'identical' : 'different') : row.reason;
		};
		return {
			count, headBytes: head.length, outputBytes: bytes.length,
			sha256: createHash('sha256').update(bytes).digest('hex'),
			exact: screen({ outputBytes: bytes.length }),
			short: screen({ outputBytes: bytes.length - 1 }),
			cpuSecond: screen({ cpuSeconds: 1 }),
		};
	});
	return { experimental: true, schemaVersion: 1, inventorySha256, rows: rows.sort((a, b) => a.count - b.count) };
});
console.log(JSON.stringify(result));
