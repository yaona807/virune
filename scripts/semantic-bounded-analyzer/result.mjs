// Interpret only the direct return from the fixed trusted launcher.
// These checks cannot authenticate data supplied by another process or cache.
import { createHash } from 'node:crypto';

export const failure = reason => ({ status: 'incomplete', reason });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0;
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const coverageNames = ['modeled', 'partial', 'opaque', 'unknown'];
const dimensions = ['publicAbi', 'directEffects', 'transitiveEffects', 'interop', 'reachableFailures', 'panic', 'discard'];
const covered = value => coverageNames.includes(value);

// Check the explicit envelopes consumed by this experiment, not semantic
// truth or schema authentication of arbitrary data from another process.
function comparisonEnvelope(value) {
	if (!record(value) || typeof value.sourceChanged !== 'boolean') return false;
	const { checkedSignature: signature, checkedCallRequirements: calls, coverage } = value;
	return record(signature) && typeof signature.changed === 'boolean' && text(signature.base) && text(signature.head)
		&& record(calls) && strings(calls.observedInBase) && strings(calls.observedInHead)
		&& [calls.observedAdded, calls.observedRemoved].every(item => item === null || strings(item))
		&& Array.isArray(coverage) && coverage.length === dimensions.length
		&& dimensions.every(name => coverage.some(item => record(item) && item.dimension === name
			&& covered(item.base) && covered(item.head)));
}

function snapshotEnvelope(snapshot, source) {
	const { rootScope: scope, closure, coverage, roots } = snapshot;
	if (snapshot.version !== 1 || snapshot.experimental !== true || !record(scope) || scope.status !== 'partial'
		|| !strings(scope.includedRootClasses) || !strings(scope.excludedRootClasses)
		|| !record(closure) || !text(closure.languageVersion) || closure.platform !== 'neutral' || !text(closure.profile)
		|| !['analyzerSha256', 'sourceManifestSha256', 'projectManifestSha256', 'stdlibSha256', 'runtimeSha256',
			'dependencyArtifactsSha256'].every(key => digest(closure[key]))
		|| !['interopManifestSha256', 'configurationSha256'].every(key => closure[key] === null || digest(closure[key]))
		|| closure.sourceManifestSha256 !== sha(source)
		|| !record(coverage) || coverage.enumeratedRoots !== 1 || typeof coverage.allEnumeratedRootsModeled !== 'boolean'
		|| !coverageNames.every(key => Number.isSafeInteger(coverage[key]) && coverage[key] >= 0)
		|| coverageNames.reduce((sum, key) => sum + coverage[key], 0) !== 1
		|| !Array.isArray(roots) || roots.length !== 1) return false;
	const [root] = roots;
	return record(root) && root.root === 'read' && covered(root.coverage)
		&& root.implementationSha256 === sha(source) && record(root.dimensions)
		&& dimensions.every(name => {
			const state = root.dimensions[name];
			return record(state) && covered(state.coverage) && strings(state.reasons)
				&& strings(state.assumptions) && Array.isArray(state.sourceEvidence);
		})
		&& ['publicAbi', 'directEffects', 'transitiveEffects', 'interop', 'reachableFailures'].every(key => Array.isArray(root[key]))
		&& ['yes', 'no', 'unknown'].includes(root.panic) && ['yes', 'no', 'unknown'].includes(root.discard);
}

function validReport(bytes, reporter, base, head) {
	try {
		// Enforce the pinned reporter's complete wire representation (including
		// its final LF). Never repair or reformat a truncated record.
		const wire = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		const report = JSON.parse(wire);
		if (JSON.stringify(report, null, 2) + '\n' !== wire
			|| report.schemaVersion !== 1 || report.experimental !== true
			|| report.reporterSha256 !== reporter || !text(report.scope) || !text(report.unknownDelta)
			|| !comparisonEnvelope(report.comparison)) return false;
		for (const [snapshot, source] of [[report.base, base], [report.head, head]]) {
			if (!record(snapshot) || !snapshotEnvelope(snapshot, source)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

export function interpret(child, limits, reporter, base, head) {
	if (child.error?.code === 'ETIMEDOUT') return failure('deadline');
	if (child.error?.code === 'ENOBUFS' || child.stdout?.length > limits.outputBytes
		|| child.stderr?.length > limits.outputBytes) return failure('output-limit');
	if (child.error) return failure('launcher-error');
	if (child.signal) return failure('interrupted');
	if (child.status !== 0 || child.stderr?.length !== 0) return failure('unsuccessful-run');
	if (!validReport(child.stdout, reporter, base, head)) return failure('unexpected-report');
	return { status: 'partial', reportBytes: child.stdout };
}
