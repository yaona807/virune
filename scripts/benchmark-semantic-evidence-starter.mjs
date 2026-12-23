import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const meter = new URL('./measure-semantic-evidence-starter.mjs', import.meta.url);
const childProgram = `
  import { performance } from 'node:perf_hooks';
  import { measureSemanticStarterCorpus } from ${JSON.stringify(meter.href)};

  const start = performance.now();
  const report = JSON.stringify(measureSemanticStarterCorpus(), null, 2) + '\\n';
  const elapsedMs = performance.now() - start;
  const peakRssKiB = process.resourceUsage().maxRSS;
  process.stdout.write(JSON.stringify({ report, elapsedMs, peakRssKiB }));
`;

export function benchmarkSemanticStarterCorpus(samples = 5) {
	if (!Number.isSafeInteger(samples) || samples < 2 || samples > 20) {
		throw new RangeError('samples must be an integer from 2 to 20');
	}

	const elapsedMs = [];
	const peakRssKiB = [];
	let artifact;
	for (let sample = 0; sample < samples; sample++) {
		const output = execFileSync(process.execPath, ['--input-type=module', '--eval', childProgram], {
			encoding: 'utf8', timeout: 30_000,
		});
		const measurement = JSON.parse(output);
		artifact ??= measurement.report;
		if (measurement.report !== artifact) {
			throw new Error('Starter corpus report changed across independent processes');
		}
		elapsedMs.push(measurement.elapsedMs);
		peakRssKiB.push(measurement.peakRssKiB);
	}

	const sortedTimes = elapsedMs.toSorted((a, b) => a - b);
	const median = (sortedTimes[Math.floor((samples - 1) / 2)] + sortedTimes[Math.floor(samples / 2)]) / 2;
	return {
		schemaVersion: 1,
		claim: 'experimental-semantic-evidence-starter-benchmark',
		scope: 'Synthetic starter report generation and serialization in fresh Node.js processes. Timing excludes module loading; peak RSS covers the whole child process. Host-dependent results have no release threshold.',
		environment: { node: process.version, platform: process.platform, arch: process.arch },
		samples,
		artifact: {
			kind: 'starter-corpus-measurement-report',
			bytes: Buffer.byteLength(artifact, 'utf8'),
			sha256: createHash('sha256').update(artifact).digest('hex'),
			byteIdenticalAcrossProcesses: true,
		},
		elapsedMs: { samples: elapsedMs, min: sortedTimes[0], median, max: sortedTimes.at(-1) },
		peakRssKiB: { samples: peakRssKiB, max: Math.max(...peakRssKiB) },
	};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	if (process.argv.length > 3) throw new Error('Usage: node scripts/benchmark-semantic-evidence-starter.mjs [samples: 2-20]');
	const report = benchmarkSemanticStarterCorpus(process.argv[2] === undefined ? undefined : Number(process.argv[2]));
	console.log(JSON.stringify(report, null, 2));
}
