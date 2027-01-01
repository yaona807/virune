// An offline observation comparison. A trusted caller supplies fresh, bounded
// v1 bytes and independently selected model identities. No policy is applied.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { serializeExperimentalSemanticSnapshot } from '../../packages/compiler/dist/src/semantic-evidence/snapshot.js';

export const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const compatible = [
	'languageVersion', 'platform', 'profile', 'analyzerSha256',
	'configurationSha256', 'stdlibSha256', 'runtimeSha256',
];
const inputs = ['sourceManifestSha256', 'projectManifestSha256', 'dependencyArtifactsSha256', 'interopManifestSha256'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const comparatorSha256 = sha256(JSON.stringify([
	sha256(readFileSync(new URL(import.meta.url))),
	sha256(readFileSync(new URL('../../packages/compiler/dist/src/semantic-evidence/snapshot.js', import.meta.url))),
	process.version,
]));

function decode(side, input) {
	const { bytes, modelSha256 } = input ?? {};
	if (typeof modelSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(modelSha256)) return { error: side + '-missing-model' };
	if (!Buffer.isBuffer(bytes) || !bytes.length) return { error: side + '-missing-snapshot' };
	if (bytes.length > MAX_SNAPSHOT_BYTES) return { error: side + '-size-limit' };
	try {
		const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		const snapshot = JSON.parse(text, (_, value) => {
			if (typeof value === 'string' && !value.isWellFormed()) throw new Error('Invalid Unicode');
			return value;
		});
		// Bound the two cross-list membership checks in the v1 constructor.
		const scope = snapshot.rootScope;
		let work = scope.includedRootClasses.length * scope.excludedRootClasses.length;
		for (const root of snapshot.roots) work += root.directEffects.length * root.transitiveEffects.length;
		if (work > 4_000_000) return { error: side + '-validation-budget' };
		// Byte equality also rejects duplicate keys, unknown fields, wrong
		// versions, alternate encodings and forged derived coverage.
		if (snapshot.version !== 1 || snapshot.experimental !== true || serializeExperimentalSemanticSnapshot(snapshot) !== text) {
			return { error: side + '-noncanonical-v1' };
		}
		return { snapshot, modelSha256, snapshotSha256: sha256(bytes) };
	} catch {
		return { error: side + '-invalid-snapshot' };
	}
}

// All array indices are local to the side's root and dimension. A missing
// observation is a negative only with modeled coverage on that side.
function members(base, head, key) {
	const left = new Map(base.map((item, index) => [key(item), index]));
	const right = new Map(head.map((item, index) => [key(item), index]));
	const baseOnly = [];
	const headOnly = [];
	const shared = [];
	for (const [value, index] of left) {
		if (right.has(value)) shared.push([index, right.get(value)]);
		else baseOnly.push(index);
	}
	for (const [value, index] of right) if (!left.has(value)) headOnly.push(index);
	return { baseOnly, headOnly, shared };
}

function interopDetails(base, head, shared) {
	const changes = [];
	for (const [before, after] of shared) {
		const a = base[before];
		const b = head[after];
		const assumptionsChanged = !same(a.assumptions, b.assumptions);
		if (a.tier === b.tier && !assumptionsChanged) continue;
		const tier = a.tier === b.tier ? 'same-observation'
			: a.tier === 'unknown' || b.tier === 'unknown' ? 'unresolved' : 'changed';
		changes.push({ base: before, head: after, tier, assumptionsChanged });
	}
	return changes;
}

function reachability(root, dimension) {
	const value = root[dimension];
	return value === 'no' && root.dimensions[dimension].coverage !== 'modeled' ? 'unknown' : value;
}

function compareDimension(base, head, dimension) {
	const left = base.dimensions[dimension];
	const right = head.dimensions[dimension];
	const stateChanges = Object.keys(left).filter(key => !same(left[key], right[key]));
	if (dimension === 'panic' || dimension === 'discard') {
		const a = reachability(base, dimension);
		const b = reachability(head, dimension);
		const transition = a === 'unknown' || b === 'unknown' ? 'unresolved'
			: a === b ? 'same-observation' : b === 'yes' ? 'added' : 'removed';
		return { stateChanges, observationChanged: base[dimension] !== head[dimension], transition };
	}
	const interop = dimension === 'interop';
	const { baseOnly, headOnly, shared } = members(base[dimension], head[dimension],
		interop ? item => item.specifier : JSON.stringify);
	return {
		stateChanges, baseOnly, headOnly,
		added: left.coverage === 'modeled' ? headOnly : null,
		removed: right.coverage === 'modeled' ? baseOnly : null,
		...(interop ? { details: interopDetails(base.interop, head.interop, shared) } : {}),
	};
}

function canExclude(snapshot, other) {
	return snapshot.rootScope.status === 'project-wide' && snapshot.roots.length > 0
		&& same(snapshot.rootScope.includedRootClasses, other.rootScope.includedRootClasses);
}

function compareRoots(base, head) {
	const index = snapshot => new Map(snapshot.roots.map((item, i) => [item.root, i]));
	const left = index(base);
	const right = index(head);
	const ids = new Set([...left.keys(), ...right.keys()]);
	const adds = canExclude(base, head);
	const removals = canExclude(head, base);
	return [...ids].sort().map(root => {
		const a = left.get(root);
		const b = right.get(root);
		const refs = {
			root,
			base: a === undefined ? null : '/base/roots/' + a,
			head: b === undefined ? null : '/head/roots/' + b,
		};
		if (a === undefined) return { ...refs, membership: adds ? 'added' : 'head-only' };
		if (b === undefined) return { ...refs, membership: removals ? 'removed' : 'base-only' };
		const before = base.roots[a];
		const after = head.roots[b];
		return {
			...refs,
			membership: 'paired',
			implementationChanged: before.implementationSha256 !== after.implementationSha256,
			dimensions: Object.fromEntries(Object.keys(before.dimensions).map(dimension =>
				[dimension, compareDimension(before, after, dimension)])),
		};
	});
}

function limitations(side, snapshot) {
	const reasons = [];
	if (snapshot.rootScope.status !== 'project-wide') reasons.push(side + '-partial-scope');
	if (snapshot.roots.length === 0) reasons.push(side + '-empty-enumeration');
	else if (!snapshot.coverage.allEnumeratedRootsModeled) reasons.push(side + '-limited-dimensions');
	return reasons;
}

export function compareExperimentalSnapshots(before, after) {
	const header = {
		version: 1, experimental: true, comparatorSha256,
		basis: 'Reported observations under caller-supplied models. No authority, freshness or behavioral equivalence claim.',
	};
	const a = decode('base', before);
	const b = decode('head', after);
	const base = a.snapshot;
	const head = b.snapshot;
	const record = {
		...header,
		baseModelSha256: a.modelSha256 ?? null, headModelSha256: b.modelSha256 ?? null,
		baseSnapshotSha256: a.snapshotSha256 ?? null, headSnapshotSha256: b.snapshotSha256 ?? null,
		base: base ?? null, head: head ?? null,
	};
	const errors = [a.error, b.error].filter(Boolean);
	if (errors.length) return { ...record, status: 'incomplete', reasons: errors, comparison: null };
	const changed = key => base.closure[key] !== head.closure[key];
	const mismatches = compatible.filter(changed);
	if (a.modelSha256 !== b.modelSha256) mismatches.unshift('modelSha256');
	if (mismatches.length) {
		return { ...record, status: 'incompatible', reasons: mismatches, comparison: null };
	}
	const programInputs = inputs.filter(changed);
	if (programInputs.length === 0 && a.snapshotSha256 !== b.snapshotSha256) {
		return { ...record, status: 'incomplete', reasons: ['same-input-divergence'], comparison: null };
	}
	const scopeChanged = !same(base.rootScope, head.rootScope);
	const unknownImpact = programInputs.filter(key => key !== 'sourceManifestSha256');
	const reasons = [...limitations('base', base), ...limitations('head', head)];
	if (scopeChanged) reasons.push('root-scope-changed');
	if (unknownImpact.length) reasons.push('unknown-input-impact');
	return {
		...record, status: reasons.length ? 'partial' : 'complete', reasons,
		comparison: { programInputs, unknownImpact, scopeChanged, roots: compareRoots(base, head) },
	};
}
