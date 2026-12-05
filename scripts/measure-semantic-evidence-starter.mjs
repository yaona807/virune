import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runDemo, snapshotDemoSource } from './demo-semantic-evidence.mjs';

const corpusUrl = new URL('./fixtures/semantic-evidence/starter-v1.json', import.meta.url);
const facts = ['publicSignatureChanged', 'networkAdded', 'networkRemoved'];
const outcomes = new Set(['yes', 'no', 'unknown']);

function sha256(data) {
	return createHash('sha256').update(data).digest('hex');
}

function coverageOf(root) {
	return {
		signature: root.dimensions.publicAbi.coverage,
		direct: root.dimensions.directEffects.coverage,
		transitive: root.dimensions.transitiveEffects.coverage,
		interop: root.dimensions.interop.coverage,
	};
}

function observedDelta(base, head) {
	const before = coverageOf(base);
	const after = coverageOf(head);
	const hadNetwork = base.directEffects.includes('Network');
	const hasNetwork = head.directEffects.includes('Network');
	return {
		publicSignatureChanged: before.signature === 'modeled' && after.signature === 'modeled'
			? answer(base.publicAbi[0].signature !== head.publicAbi[0].signature) : 'unknown',
		networkAdded: effectDelta(hadNetwork, hasNetwork, before.direct, after.direct),
		networkRemoved: effectDelta(hasNetwork, hadNetwork, after.direct, before.direct),
	};
}

function answer(value) {
	return value ? 'yes' : 'no';
}

function effectDelta(baseHas, headHas, baseCoverage, headCoverage) {
	if (baseHas) return 'no';
	if (baseCoverage === 'modeled' && headHas) return 'yes';
	if (headCoverage === 'modeled' && !headHas) return 'no';
	return 'unknown';
}

// Ground truth is authored in the fixture, not copied from analyzer output.
function expectedDelta(entry, base, head) {
	assert.equal(typeof entry.expected.checkedSignatureChanged, 'boolean');
	return {
		publicSignatureChanged: answer(entry.expected.checkedSignatureChanged),
		networkAdded: effectDelta(base.callRequirements.includes('Network'), head.callRequirements.includes('Network'), base.directCoverage, head.directCoverage),
		networkRemoved: effectDelta(head.callRequirements.includes('Network'), base.callRequirements.includes('Network'), head.directCoverage, base.directCoverage),
	};
}

export function scoreObservation(expected, observed) {
	assert(outcomes.has(expected) && outcomes.has(observed), 'unknown observation label');
	if (expected === 'unknown') return observed === 'unknown' ? 'expectedUnknown' : 'overclaim';
	if (observed === 'unknown') return 'unexpectedUnknown';
	if (expected === observed) return expected === 'yes' ? 'truePositive' : 'trueNegative';
	return observed === 'yes' ? 'falsePositive' : 'falseNegative';
}

function countsFor(rows, fact) {
	const counts = {
		truePositive: 0, trueNegative: 0, falsePositive: 0, falseNegative: 0,
		expectedUnknown: 0, unexpectedUnknown: 0, overclaim: 0,
	};
	for (const row of rows) counts[scoreObservation(row.expected[fact], row.observed[fact])]++;
	return counts;
}

export function measureSemanticStarterCorpus() {
	const bytes = readFileSync(corpusUrl);
	const corpus = JSON.parse(bytes.toString('utf8'));
	const identity = runDemo().before.closure;
	assert.equal(corpus.schemaVersion, 1);
	assert.equal(corpus.profile, identity.profile);
	assert.equal(corpus.target, identity.platform);
	const snapshots = new Map();
	const read = name => {
		assert(Object.hasOwn(corpus.sources, name) && Object.hasOwn(corpus.expectedStates, name), 'missing corpus state');
		if (!snapshots.has(name)) snapshots.set(name, snapshotDemoSource(corpus.sources[name], identity).roots[0]);
		return snapshots.get(name);
	};
	const cases = corpus.pairs.map(entry => {
		const base = read(entry.base);
		const head = read(entry.head);
		const before = coverageOf(base);
		const after = coverageOf(head);
		return {
			id: entry.id,
			expected: expectedDelta(entry, corpus.expectedStates[entry.base], corpus.expectedStates[entry.head]),
			observed: observedDelta(base, head),
			sourceChanged: base.implementationSha256 !== head.implementationSha256,
			sourceChangeMatches: (base.implementationSha256 !== head.implementationSha256) === entry.expected.sourceChanged,
			coverageNarrowed: Object.keys(before).filter(key => before[key] === 'modeled' && after[key] !== 'modeled'),
		};
	});
	const rejected = corpus.rejections.map(entry => {
		assert(Object.hasOwn(corpus.sources, entry.source), 'missing rejection source');
		let matched = false;
		try {
			snapshotDemoSource(corpus.sources[entry.source], identity);
		} catch (error) {
			matched = error instanceof Error
				&& error.message.startsWith('Cannot compare invalid Virune:')
				&& error.message.includes(entry.diagnostic + ':');
		}
		return { id: entry.id, expectedDiagnostic: entry.diagnostic, matched };
	});
	return {
		schemaVersion: 1,
		claim: 'experimental-semantic-evidence-starter-metrics',
		scope: 'Synthetic fixtures only. Unknown is not a true negative, and matching observed facts is not program equivalence.',
		corpusSha256: sha256(bytes),
		analyzerSha256: identity.analyzerSha256,
		cases,
		rejected,
		counts: Object.fromEntries(facts.map(fact => [fact, countsFor(cases, fact)])),
	};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	assert.equal(process.argv.length, 2, 'Usage: node scripts/measure-semantic-evidence-starter.mjs');
	console.log(JSON.stringify(measureSemanticStarterCorpus(), null, 2));
}
