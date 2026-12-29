import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { buildDemoIdentity, snapshotDemoSource } from './demo-semantic-evidence.mjs';

const SOURCE_BYTES_LIMIT = 64 * 1024;
const USAGE = 'Usage: node scripts/compare-semantic-evidence.mjs --base <file> --head <file> [--coverage-summary] [--format json|text|sarif]';

function parseArguments(args) {
	const paths = {};
	let includeCoverageSummary = false;
	let format;
	for (let index = 0; index < args.length;) {
		const option = args[index++];
		if (option === '--format' && format === undefined) {
			format = args[index++];
			if (!['json', 'text', 'sarif'].includes(format)) throw new Error(USAGE);
			continue;
		}
		if (option === '--coverage-summary' && !includeCoverageSummary) {
			includeCoverageSummary = true;
			continue;
		}
		const path = args[index++];
		if ((option !== '--base' && option !== '--head') || Object.hasOwn(paths, option)
			|| path === undefined || path.length === 0 || path.startsWith('--')) {
			throw new Error(USAGE);
		}
		paths[option] = path;
	}
	if (paths['--base'] === undefined || paths['--head'] === undefined) throw new Error(USAGE);
	return { basePath: paths['--base'], headPath: paths['--head'], includeCoverageSummary, format: format ?? 'json' };
}

function readSource(path) {
	const handle = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const stats = fstatSync(handle);
		if (!stats.isFile()) throw new Error('Expected a regular source file.');
		const sizeError = `Source exceeds the ${SOURCE_BYTES_LIMIT}-byte limit.`;
		if (stats.size > SOURCE_BYTES_LIMIT) throw new Error(sizeError);
		const bytes = Buffer.alloc(SOURCE_BYTES_LIMIT + 1);
		let size = 0;
		while (size < bytes.length) {
			const read = readSync(handle, bytes, size, bytes.length - size, null);
			if (read === 0) break;
			size += read;
		}
		if (size > SOURCE_BYTES_LIMIT) throw new Error(sizeError);
		try {
			return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
		} catch {
			throw new Error('Expected a valid UTF-8 source file.');
		}
	} finally {
		closeSync(handle);
	}
}

function buildSnapshot(path, label, identity) {
	try {
		const source = readSource(path);
		return { source, snapshot: snapshotDemoSource(source, identity) };
	} catch (error) {
		throw new Error(`${label}: ${error.message}`);
	}
}

function difference(left, right) {
	return left.filter(value => !right.includes(value));
}

// Keep this in the reporter: conservative root coverage and individual
// modeled dimensions answer different questions and are not new facts.
function summarizeSnapshotCoverage(snapshot) {
	const dimensionNames = Object.keys(snapshot.roots[0]?.dimensions ?? {});
	return {
		rootScope: snapshot.rootScope.status,
		enumeratedRoots: snapshot.coverage.enumeratedRoots,
		fullyModeledRoots: snapshot.coverage.modeled,
		dimensions: Object.fromEntries(dimensionNames.map(dimension => {
			const counts = { modeled: 0, partial: 0, opaque: 0, unknown: 0 };
			for (const root of snapshot.roots) counts[root.dimensions[dimension].coverage]++;
			return [dimension, counts];
		})),
	};
}

function compare(before, after, includeCoverageSummary) {
	const [base] = before.roots;
	const [head] = after.roots;
	const baseSignature = base.publicAbi[0].signature;
	const headSignature = head.publicAbi[0].signature;
	const dimensions = Object.keys(base.dimensions).map(dimension => ({
		dimension,
		base: base.dimensions[dimension].coverage,
		head: head.dimensions[dimension].coverage,
	}));
	return {
		sourceChanged: base.implementationSha256 !== head.implementationSha256,
		checkedSignature: { changed: baseSignature !== headSignature, base: baseSignature, head: headSignature },
		checkedCallRequirements: {
			observedInBase: base.directEffects,
			observedInHead: head.directEffects,
			// A negative observation is only meaningful with modeled coverage on that side.
			observedAdded: base.dimensions.directEffects.coverage === 'modeled' ? difference(head.directEffects, base.directEffects) : null,
			observedRemoved: head.dimensions.directEffects.coverage === 'modeled' ? difference(base.directEffects, head.directEffects) : null,
		},
		coverage: dimensions,
		...(includeCoverageSummary ? {
			coverageSummary: {
				base: summarizeSnapshotCoverage(before),
				head: summarizeSnapshotCoverage(after),
			},
		} : {}),
	};
}

function escapeUnit(char) {
	return '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0');
}

// JSON escapes preserve parsed values. Also neutralize legacy workflow
// commands that some runners detect even in the middle of a log line.
function safeLogText(text) {
	return text.replace(/::|##\[|[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu, token => [...token].map(escapeUnit).join(''));
}

async function run(args) {
	const { basePath, headPath, includeCoverageSummary, format } = parseArguments(args);
	const identity = buildDemoIdentity();
	const { source: baseText, snapshot: base } = buildSnapshot(basePath, 'Base', identity);
	const { source: headText, snapshot: head } = buildSnapshot(headPath, 'Head', identity);
	const report = {
		schemaVersion: 1,
		experimental: true,
		reporterSha256: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),
		scope: 'Local single-file analysis only. Source and external imports are not executed. Dependency identity is the lockfile, not installed-byte attestation. No equivalence or runtime behavior claim.',
		unknownDelta: 'null means absence could not be checked with modeled coverage; an empty list only means no delta observed in the reported scope.',
		comparison: compare(base, head, includeCoverageSummary),
		base,
		head,
	};
	// The bound JSON experiment pins this reporter. Its output must not
	// depend on a separately identified, optional presentation module.
	if (format === 'json') return safeLogText(JSON.stringify(report, null, 2));
	const { renderReview } = await import('./render-semantic-evidence.mjs').catch(() => {
		throw new Error('Optional review renderer is unavailable.');
	});
	return renderReview(report, { base: baseText, head: headText }, format, { safeLogText, escapeUnit });
}

try {
	process.stdout.write(await run(process.argv.slice(2)) + '\n');
} catch (error) {
	process.stderr.write(safeLogText(JSON.stringify(error.message).slice(1, -1)) + '\n');
	process.exitCode = 1;
}
