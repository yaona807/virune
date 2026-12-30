// Optional Linux controller experiment. Import this from a separately trusted
// location. Never import the measured analyzer in the controller process.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { verifyExperimentalAnalyzer } from '../semantic-analyzer-materials/inventory.mjs';
import { failure, interpret } from './result.mjs';

const entry = 'scripts/compare-semantic-evidence.mjs';
const ceiling = Object.freeze({
	wallMs: 30_000, cpuSeconds: 15, addressMiB: 4096, oldSpaceMiB: 256, outputBytes: 8 * 1024 * 1024,
});

function limitsFor(reductions) {
	if (!reductions || Object.getPrototypeOf(reductions) !== Object.prototype) return null;
	const limits = { ...ceiling };
	for (const [key, value] of Object.entries(reductions)) {
		if (!Object.hasOwn(ceiling, key) || !Number.isSafeInteger(value) || value < 1 || value > ceiling[key]) return null;
		limits[key] = value;
	}
	return limits;
}

function run(directory, image, reporter, base, head, limits) {
	const before = join(directory, 'base.virune');
	const after = join(directory, 'head.virune');
	for (const [path, bytes] of [[before, base], [after, head]]) {
		writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
	}
	const address = limits.addressMiB * 1024 * 1024;
	// prlimit execs the sole worker. The outer deployment still has to provide
	// network isolation, aggregate memory limits and its own end-to-end timeout.
	const child = spawnSync('/usr/bin/prlimit', [
		'--cpu=' + limits.cpuSeconds + ':' + limits.cpuSeconds,
		'--as=' + address + ':' + address,
		'--nofile=128:128', '--core=0:0', '--fsize=0:0', '--',
		process.execPath, '--permission', '--no-addons', '--disable-proto=throw',
		'--disallow-code-generation-from-strings', '--max-old-space-size=' + limits.oldSpaceMiB,
		...[image, before, after].map(path => '--allow-fs-read=' + path),
		join(image, entry), '--base', before, '--head', after,
	], {
		cwd: image, env: {}, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
		timeout: limits.wallMs, killSignal: 'SIGKILL', maxBuffer: limits.outputBytes,
	});
	return interpret(child, limits, reporter, base, head);
}

// The trusted caller supplies an independently approved digest, an immutable
// dedicated directory, two bounded buffers and optionally *lower* limits.
// No Git selection, policy or authority is inferred from any result.
export function runExperimentalBoundedComparison(image, approvedSha256, base, head, reductions = {}) {
	if (process.platform !== 'linux') return failure('unsupported-host');
	if (![base, head].every(input => Buffer.isBuffer(input) && input.length <= 65536)) return failure('invalid-input');
	try {
		const limits = limitsFor(reductions);
		if (!limits) return failure('invalid-limits');
		const before = Buffer.from(base);
		const after = Buffer.from(head);
		// Node can propagate coverage settings even with an explicit child env.
		// Wildcards in the supplied permission roots could widen a read grant.
		const scratch = realpathSync.native(tmpdir());
		if (process.env.NODE_V8_COVERAGE || typeof image !== 'string'
			|| scratch === image || scratch.startsWith(image + sep)
			|| [image, scratch].some(path => /[*,]/u.test(path))) return failure('unsupported-host');
		let reporter;
		try {
			const { inventory } = verifyExperimentalAnalyzer(image, approvedSha256);
			reporter = inventory.materials.files.find(item => item.path === entry)?.sha256;
		} catch {
			return failure('unverified-image');
		}
		if (!reporter) return failure('missing-reporter');
		let outcome;
		const directory = mkdtempSync(join(scratch, 'virune-limit-'));
		try {
			outcome = run(directory, image, reporter, before, after, limits);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
		if (outcome.status === 'incomplete') return outcome;
		return { ...outcome, inventorySha256: approvedSha256, limits };
	} catch {
		return failure('controller-error');
	}
}
