// Local replication from an already trusted, clean build. The reference
// deliberately imports the normal trusted checkout, outside the launcher.
import { createHash } from 'node:crypto';
import { createExperimentalBoundEvidence, experimentalReviewModelSha256 } from '../bind-semantic-evidence.mjs';
import { withTemporaryExample } from '../semantic-analyzer-materials/example.mjs';
import { inventoryExperimentalAnalyzer } from '../semantic-analyzer-materials/inventory.mjs';
import { invalid, sensitivity, tight, valid } from './cases.mjs';
import { runExperimentalBoundedComparison } from './launch.mjs';

if (process.argv.length !== 2 || process.platform !== 'linux') throw new Error('This Linux experiment takes no arguments.');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const modelSha256 = experimentalReviewModelSha256();
const common = {
	role: 'review', repositoryId: 42, pullRequest: 1, sourcePath: 'src/example.virune',
	baseRef: 'refs/heads/main', modelSha256,
};

async function reference({ base, head }) {
	// Synthetic receipt only. No remote PR or candidate is consulted.
	const subject = {
		...common,
		base: { commit: '1'.repeat(40), sourceSha256: sha(base) },
		head: { commit: '2'.repeat(40), sourceSha256: sha(head) },
	};
	try {
		const bytes = await createExperimentalBoundEvidence(subject, base, head);
		return Buffer.from(JSON.stringify(JSON.parse(bytes).report, null, 2) + '\n');
	} catch {
		return null;
	}
}

const references = new Map();
const key = item => sha(item.base) + '/' + sha(item.head);
for (const item of [...valid, ...sensitivity]) {
	if (!references.has(key(item))) references.set(key(item), await reference(item));
}

const results = withTemporaryExample(image => {
	// Provision for these known fixtures only. A live deployment must obtain
	// its approval independently, never by hashing an image chosen by a PR.
	const { inventorySha256 } = inventoryExperimentalAnalyzer(image);
	function observe(item, group) {
		const { id, base, head, limits } = item;
		const result = runExperimentalBoundedComparison(image, inventorySha256, base, head, limits);
		const expected = references.get(key(item));
		const { status, reason, reportBytes } = result;
		const matches = expected && reportBytes ? expected.equals(reportBytes) : null;
		const cleanFailure = status === 'incomplete' && !Object.hasOwn(result, 'reportBytes');
		let criterionMet;
		if (group === 'valid') criterionMet = matches === true;
		if (group === 'invalid') criterionMet = cleanFailure && ['invalid-input', 'unsuccessful-run'].includes(reason);
		if (group === 'tight') criterionMet = cleanFailure && ['deadline', 'output-limit', 'interrupted', 'unsuccessful-run'].includes(reason);
		if (group === 'sensitivity') criterionMet = matches === true
			|| (cleanFailure && ['interrupted', 'unsuccessful-run'].includes(reason));
		return {
			id, group, status, reason, criterionMet, matches,
			...(references.has(key(item)) ? { referenceAvailable: expected !== null } : {}),
			...(reportBytes ? { bytes: reportBytes.length, sha256: sha(reportBytes) } : {}),
		};
	}
	return {
		experimental: true, schemaVersion: 1, inventorySha256, modelSha256,
		inputsSha256: sha(JSON.stringify([...valid, ...invalid, ...tight, ...sensitivity])),
		outcomes: [
			...valid.map(item => observe(item, 'valid')),
			...invalid.map(item => observe(item, 'invalid')),
			...tight.map(item => observe(item, 'tight')),
			...sensitivity.map(item => observe(item, 'sensitivity')),
		],
	};
});

// A completed measurement is not a policy decision. Keep failed assignments
// visible (including V8), without logging any subject, diagnostic or path.
const unmet = results.outcomes.filter(row => !row.criterionMet).map(row => row.id);
console.log(JSON.stringify({ ...results, unmet }));
