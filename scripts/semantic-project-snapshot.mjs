// Experimental local producer. The caller supplies the subject as logical
// paths and bytes. Only the trusted analyzer inventory is read from disk.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	createExperimentalSemanticSnapshot, EXPERIMENTAL_SEMANTIC_SNAPSHOT_VERSION,
} from '../packages/compiler/dist/src/semantic-evidence/snapshot.js';
import { declarationsWithSource } from './probe-project-semantic-review.mjs';
import { compiledJsTreeSha256 } from './semantic-compiled-identity.mjs';
import { checkExperimentalEntryInputs } from './semantic-project-inputs.mjs';
import { projectCheckedCallable } from './semantic-project-signature.mjs';

const profile = 'entry-public-callable-types';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hashRecord = data => digest(JSON.stringify(data));
const dependency = path => path.split('/').includes('node_modules');

function buildIdentity() {
	const root = fileURLToPath(new URL('../', import.meta.url));
	const files = [
		'package-lock.json', 'scripts/probe-project-semantic-review.mjs',
		'scripts/semantic-compiled-identity.mjs', 'scripts/semantic-local-project-reader.mjs',
		'scripts/semantic-project-inputs.mjs', 'scripts/semantic-project-signature.mjs',
		'scripts/semantic-project-snapshot.mjs',
	];
	const analyzerSha256 = hashRecord([
		compiledJsTreeSha256(root, 'packages/compiler/dist/src'),
		files.map(path => [path, digest(readFileSync(join(root, path)))]), process.version,
	]);
	return {
		analyzerSha256, stdlibSha256: compiledJsTreeSha256(root, 'packages/stdlib/dist'),
		runtimeSha256: compiledJsTreeSha256(root, 'packages/runtime/dist/src'),
	};
}

function sourceRoot(module, sourcePath, sourcePaths, { checked, startOffset, endOffset, declarationText }) {
	const { symbols, arena } = module.semantic;
	const symbol = symbols.get(checked.symbolId);
	if (symbol?.kind !== 'function' || symbol.span !== checked.span || symbol.name !== checked.name) {
		throw new Error('Cannot bind public declaration to checked function');
	}
	const { signature, reason } = projectCheckedCallable(arena, symbol.typeId, sourcePaths);
	const sourceEvidence = [{ sourcePath, startOffset, endOffset }];
	const unknown = why => ({ coverage: 'unknown', reasons: [why], assumptions: [], sourceEvidence });
	const unexamined = unknown('outside-callable-type-profile');
	return {
		root: sourcePath + '#' + checked.name,
		implementationSha256: digest(declarationText),
		dimensions: {
			publicAbi: reason ? unknown(reason) : {
				coverage: 'modeled', reasons: [], sourceEvidence,
				assumptions: [
					'Checked callable type only. Nominal members, attributes and export paths are excluded.',
					'Function type variables refer to the unique outer binder by name.',
				],
			},
			directEffects: unexamined, transitiveEffects: unexamined, interop: unexamined,
			reachableFailures: unexamined, panic: unexamined, discard: unexamined,
		},
		publicAbi: reason ? [] : [{ symbol: checked.name, declarationKind: checked.kind, signature }],
		directEffects: [], transitiveEffects: [], interop: [], reachableFailures: [],
		panic: 'unknown', discard: 'unknown',
	};
}

export async function snapshotExperimentalEntry(entries) {
	const { project, inventory } = await checkExperimentalEntryInputs(entries);
	const { profile: { languageVersion, platform, target }, materials } = inventory;
	const projectManifestSha256 = materials.find(row => row.kind === 'project')?.sha256;
	if (!projectManifestSha256) throw new Error('Snapshot requires explicit virune.json');
	const sources = materials.filter(row => row.kind === 'source');
	const sourcePaths = new Set(sources.map(row => row.path));
	const dependencies = materials.filter(row => row.kind === 'resolution' || dependency(row.path));
	const identity = buildIdentity();
	const roots = [];
	for (const module of project.modules) {
		const path = relative(project.root, module.source.path).split(sep).join('/');
		if (dependency(path)) continue;
		for (const row of declarationsWithSource(module)) {
			if (row.checked.public) roots.push(sourceRoot(module, path, sourcePaths, row));
		}
	}
	const snapshot = createExperimentalSemanticSnapshot({
		closure: {
			languageVersion, platform, profile, ...identity,
			sourceManifestSha256: hashRecord(sources), projectManifestSha256,
			dependencyArtifactsSha256: hashRecord(dependencies), interopManifestSha256: null,
			configurationSha256: hashRecord({ target, write: false, cache: false, jsInteropProvider: false }),
		},
		rootScope: {
			status: 'partial', includedRootClasses: ['checked-entry-local-public-functions'],
			excludedRootClasses: ['unopened-modules', 'node_modules', 'non-public-functions',
				'other-declarations', 're-export-bindings'],
		},
		roots,
	});
	const modelSha256 = hashRecord({ version: EXPERIMENTAL_SEMANTIC_SNAPSHOT_VERSION, profile, ...identity });
	return { experimental: true, modelSha256, inventory, snapshot };
}
