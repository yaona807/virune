import { createHash } from 'node:crypto';
import { compareExperimentalSnapshots, MAX_SNAPSHOT_BYTES } from './compare.mjs';

// Read exactly two compact v1 records. Neither the source paths in the data
// nor command-line arguments can select files, commands or modules.
async function readPair() {
	const input = Buffer.alloc(2 * MAX_SNAPSHOT_BYTES + 2);
	let size = 0;
	for await (const chunk of process.stdin) {
		if (size + chunk.length > input.length) return { error: 'pair-size-limit' };
		chunk.copy(input, size);
		size += chunk.length;
	}
	const data = input.subarray(0, size);
	const end = data.at(-1) === 10 ? data.length - 1 : data.length;
	const separator = data.indexOf(10);
	if (separator < 0 || separator >= end || data.subarray(separator + 1, end).includes(10)) {
		return { error: 'invalid-framing' };
	}
	return { base: data.subarray(0, separator), head: data.subarray(separator + 1, end) };
}

const incomplete = reason => ({ version: 1, experimental: true, status: 'incomplete', reasons: [reason], comparison: null });

async function consume(args) {
	if (args.length !== 2 && !(args.length === 3 && args[2] === '--summary')) return incomplete('invalid-arguments');
	try {
		const { error, base, head } = await readPair();
		if (error) return incomplete(error);
		return compareExperimentalSnapshots({ bytes: base, modelSha256: args[0] }, { bytes: head, modelSha256: args[1] });
	} catch {
		return incomplete('input-failure');
	}
}

function counts(rows) {
	const reach = Object.hasOwn(rows[0], 'transition');
	const count = fn => rows.filter(fn).length;
	const sum = fn => rows.reduce((total, row) => total + fn(row), 0);
	const added = reach ? count(r => r.transition === 'added') : sum(r => r.added?.length ?? 0);
	const removed = reach ? count(r => r.transition === 'removed') : sum(r => r.removed?.length ?? 0);
	const unresolved = reach ? count(r => r.transition === 'unresolved') : count(r => !r.added || !r.removed);
	const observations = reach ? ' unresolved transitions=' + count(r => r.transition === 'unresolved' && r.observationChanged)
		: ' unconfirmed head-only=' + sum(r => r.added === null ? r.headOnly.length : 0)
		+ ' unconfirmed base-only=' + sum(r => r.removed === null ? r.baseOnly.length : 0);
	return 'observed additions=' + added + ' removals=' + removed + ' unresolved roots=' + unresolved
		+ observations
		+ ' coverage changes=' + count(r => r.stateChanges.includes('coverage'))
		+ ' assumption changes=' + count(r => r.stateChanges.includes('assumptions'))
		+ ' reason changes=' + count(r => r.stateChanges.includes('reasons'))
		+ ' source range changes=' + count(r => r.stateChanges.includes('sourceEvidence'));
}

// Fixed labels and counts only. Names, paths and messages stay in the artifact.
function summary(record, artifact) {
	const lines = [
		'Experimental Snapshot v1 comparison ' + record.status,
		'JSON SHA-256 (without final LF) ' + createHash('sha256').update(artifact).digest('hex'),
		'Reported observations only. No behavior or equivalence claim.',
	];
	if (record.reasons.length) lines.push('Reasons ' + record.reasons.join(', '));
	if (!record.comparison) return [...lines, 'No comparison available.'].join('\n');
	const { roots, programInputs, unknownImpact } = record.comparison;
	if (programInputs.length) lines.push('Changed inputs ' + programInputs.join(', '));
	if (unknownImpact.length) lines.push('Unknown impact ' + unknownImpact.join(', '));
	const paired = roots.filter(row => row.membership === 'paired');
	lines.push('Roots ' + ['paired', 'added', 'removed', 'base-only', 'head-only'].map(kind =>
		kind + '=' + roots.filter(row => row.membership === kind).length).join(' '));
	if (paired.length) {
		lines.push('Paired roots with implementation digest changes=' + paired.filter(row => row.implementationChanged).length);
		lines.push('Paired dimensions only. Zero observations do not exclude unobserved changes.');
		for (const dimension of Object.keys(paired[0].dimensions)) {
			lines.push(dimension + ' ' + counts(paired.map(row => row.dimensions[dimension])));
		}
		const details = paired.flatMap(row => row.dimensions.interop.details);
		lines.push('Shared interop specifiers with tier changes=' + details.filter(item => item.tier === 'changed').length
			+ ' unresolved transitions=' + details.filter(item => item.tier === 'unresolved').length
			+ ' assumption changes=' + details.filter(item => item.assumptionsChanged).length);
	}
	return [...lines, 'See JSON for all observations, including one-sided evidence and unpaired roots.'].join('\n');
}

const args = process.argv.slice(2);
const record = await consume(args);
// JSON is artifact data, never a workflow command, Markdown or shell fragment.
// These tokens can occur only inside strings in compact JSON. Escaping one
// character per token leaves ordinary punctuation alone.
const artifact = JSON.stringify(record).replaceAll('##[', '##\\u005b').replaceAll('::', ':\\u003a')
	.replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
process.stdout.write((args[2] === '--summary' ? summary(record, artifact) : artifact) + '\n');
if (!record.comparison) process.exitCode = 1;
