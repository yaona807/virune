import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSource } from '../packages/compiler/dist/src/compiler.js';
import { createExperimentalSemanticSnapshot } from '../packages/compiler/dist/src/semantic-evidence/snapshot.js';
import { syntaxStartOf } from '../packages/compiler/dist/src/syntax/syntax-metadata.js';
import { compiledJsTreeSha256 } from './semantic-compiled-identity.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const demoProfile = 'single-file-public-function-demo';
const profiles = {
	[demoProfile]: { sourcePath: 'example.virune', functionName: 'read' },
	'official-hello-example': { sourcePath: 'examples/hello.virune', functionName: 'main' },
};

function resolveProfile(profile) {
	if (!Object.hasOwn(profiles, profile)) throw new Error('Unknown experimental single-file profile.');
	return profiles[profile];
}

function profileDigest(profile, sourcePath) {
	return sha256(JSON.stringify({ profile, sourcePath }));
}
const binding = `extern js "./client.js" {
    fn request() -> Result<String, JsError> uses Network = "request"
}`;
const base = `${binding}
pub fn read() -> String uses Network {
    let item = "local"
    return item
}
`;

function sha256(value) {
	return createHash('sha256').update(value).digest('hex');
}

function evidenceSpan(node, sourcePath) {
	return { sourcePath, startOffset: node.span.start.offset, endOffset: node.span.end.offset };
}

function modeled(sourceEvidence, assumptions = []) {
	return { coverage: 'modeled', sourceEvidence, assumptions, reasons: [] };
}

function limited(coverage, sourceEvidence, reasons, assumptions = []) {
	return { coverage, sourceEvidence, assumptions, reasons };
}

function inspectBody(body, semantic, externModules, sourcePath, source) {
	const requiredEffects = new Set();
	const boundaries = new Set();
	const gaps = new Set();
	const locations = new Map();
	const discards = [];
	function recordLocation(node) {
		const span = evidenceSpan(node, sourcePath);
		locations.set(`${span.startOffset}:${span.endOffset}`, span);
	}
	function visit(node) {
		switch (node.kind) {
			case 'BlockStatement':
				for (const statement of node.statements) visit(statement);
				return;
			case 'LetStatement':
			case 'ReturnStatement':
				if (node.value !== undefined) visit(node.value);
				return;
			case 'IfStatement':
				visit(node.condition);
				visit(node.thenBlock);
				if (node.elseBranch !== undefined) visit(node.elseBranch);
				return;
			case 'ConditionalExpression':
				visit(node.condition);
				visit(node.thenExpression);
				visit(node.elseExpression);
				return;
			case 'MatchExpression':
				visit(node.target);
				for (const arm of node.arms) {
					if (arm.guard !== undefined) visit(arm.guard);
					visit(arm.expression);
				}
				return;
			case 'ListExpression':
				for (const item of node.items) visit(item);
				return;
			case 'BinaryExpression':
				visit(node.left);
				visit(node.right);
				return;
			case 'DiscardStatement': {
				// The AST anchor ends at the operand, but skips the keyword.
				const startOffset = syntaxStartOf(node);
				const endOffset = node.span.end.offset;
				if (!Number.isSafeInteger(startOffset) || startOffset < 0 || !source.startsWith('discard', startOffset)
					|| node.span.start.offset < startOffset + 'discard'.length || endOffset < node.span.start.offset
					|| endOffset >= source.length) {
					throw new Error('Missing checked discard range.');
				}
				discards.push({ sourcePath, startOffset, endOffset });
				visit(node.expression);
				return;
			}
			case 'LiteralExpression':
			case 'IdentifierExpression':
				return;
			case 'CallExpression': {
				for (const argument of node.arguments) visit(argument);
				const callee = node.callee;
				const symbol = callee.kind === 'IdentifierExpression' && semantic.symbols.get(callee.symbolId);
				const type = symbol && semantic.arena.get(symbol.typeId);
				const module = symbol && externModules.get(symbol.id);
				if (typeof module !== 'string' || type?.kind !== 'function' || type.effects.includes('*')) {
					gaps.add('Call target is outside the demo’s modeled external declarations.');
					recordLocation(node);
					return;
				}
				for (const effect of type.effects) requiredEffects.add(effect);
				boundaries.add(module);
				recordLocation(node);
				return;
			}
			default:
				gaps.add(`Unsupported syntax in demo: ${node.kind}.`);
				recordLocation(node);
		}
	}
	visit(body);
	return { effects: [...requiredEffects], boundaries: [...boundaries], gaps: [...gaps], locations: [...locations.values()], discards };
}

export function snapshotDemoSource(source, identity, profile = demoProfile) {
	const { sourcePath, functionName } = resolveProfile(profile);
	if (identity.projectManifestSha256 !== profileDigest(profile, sourcePath)) {
		throw new Error('Experimental identity does not match the selected single-file profile.');
	}
	const compiled = compileSource({ id: 1, path: sourcePath, text: source }, { emit: false, platform: 'neutral' });
	const errors = compiled.diagnostics.filter(diagnostic => diagnostic.severity === 'error');
	if (errors.length !== 0 || !compiled.ast || !compiled.semantic) {
		throw new Error(`Cannot compare invalid Virune: ${errors.map(item => `${item.code}: ${item.message}`).join(', ')}`);
	}
	const { ast, semantic } = compiled;
	const publicDeclarations = ast.declarations.filter(item => item.public === true);
	const [declaration] = publicDeclarations;
	if (publicDeclarations.length !== 1 || declaration?.kind !== 'FunctionDeclaration'
		|| declaration.name !== functionName || declaration.async || declaration.parameters.length !== 0
		|| declaration.typeParameters.length !== 0 || declaration.effects.includes('*')) {
		throw new Error(`The demo is scoped to one public, non-generic, synchronous ${functionName}() function with concrete effects.`);
	}
	const symbol = semantic.symbols.get(declaration.symbolId);
	if (symbol === undefined) throw new Error('Compiler did not resolve the public function.');
	const externModules = new Map(ast.declarations
		.filter(item => item.kind === 'ExternDeclaration')
		.flatMap(item => item.functions.map(binding => [binding.symbolId, item.module])));
	const body = inspectBody(declaration.body, semantic, externModules, sourcePath, source);
	const bodySource = [evidenceSpan(declaration.body, sourcePath)];
	const effectSource = body.locations.length === 0 ? bodySource : body.locations;
	const gapAssumptions = body.gaps.length > 0
		? ['Source ranges mark both checked calls and places where analysis did not model the code.'] : [];
	const assumptions = ['Effects are requirements from checked call declarations across branches, not observations of runtime behavior.'];
	assumptions.push(...gapAssumptions);
	const unknown = limited('unknown', bodySource, ['Not analyzed by the demo.']);
	const hasBoundary = body.boundaries.length > 0;
	return createExperimentalSemanticSnapshot({
		closure: { ...identity, profile, platform: 'neutral', sourceManifestSha256: sha256(source) },
		rootScope: { status: 'partial', includedRootClasses: ['single public function'], excludedRootClasses: ['other program roots'] },
		roots: [{
			root: declaration.name,
			implementationSha256: sha256(source),
			dimensions: {
				publicAbi: modeled([evidenceSpan(declaration, sourcePath)], [`Only the checked signature of ${functionName}() is compared.`]),
				directEffects: body.gaps.length === 0 ? modeled(effectSource, assumptions) : limited('partial', effectSource, body.gaps, assumptions),
				transitiveEffects: hasBoundary
					? limited('partial', effectSource, ['External implementation and its transitive effects are opaque.', ...body.gaps], assumptions)
					: body.gaps.length > 0 ? limited('unknown', effectSource, body.gaps, assumptions) : modeled(effectSource, assumptions),
				interop: hasBoundary
					? limited('opaque', effectSource, ['External implementation and interop tier are not verified.', ...body.gaps], gapAssumptions)
					: body.gaps.length > 0 ? limited('unknown', effectSource, body.gaps, gapAssumptions) : modeled(effectSource),
				reachableFailures: unknown,
				panic: unknown,
				discard: body.gaps.length > 0 ? limited('unknown', bodySource, body.gaps)
					: modeled(body.discards.length ? body.discards : bodySource),
			},
			publicAbi: [{ symbol: declaration.name, declarationKind: declaration.kind, signature: semantic.arena.display(symbol.typeId) }],
			directEffects: body.effects,
			transitiveEffects: body.effects,
			interop: body.boundaries.map(name => ({ specifier: name, tier: 'unknown', assumptions: [] })),
			reachableFailures: [],
			panic: 'unknown',
			discard: body.gaps.length > 0 ? 'unknown' : body.discards.length > 0 ? 'yes' : 'no',
		}],
	});
}

export function buildDemoIdentity(profile = demoProfile) {
	const { sourcePath } = resolveProfile(profile);
	const lockfile = readFileSync(join(root, 'package-lock.json'));
	return {
		languageVersion: JSON.parse(lockfile).version,
		analyzerSha256: sha256(JSON.stringify([compiledJsTreeSha256(root, 'packages/compiler/dist/src'), sha256(readFileSync(fileURLToPath(import.meta.url))), process.version])),
		projectManifestSha256: profileDigest(profile, sourcePath),
		stdlibSha256: compiledJsTreeSha256(root, 'packages/stdlib/dist'),
		runtimeSha256: compiledJsTreeSha256(root, 'packages/runtime/dist/src'),
		dependencyArtifactsSha256: sha256(lockfile),
		interopManifestSha256: null,
		configurationSha256: sha256(JSON.stringify({ emit: false, platform: 'neutral' })),
	};
}

export function runDemo() {
	const identity = buildDemoIdentity();
	const before = snapshotDemoSource(base, identity);
	return {
		experimental: true,
		scope: 'Local demo only. Dependency identity is the lockfile, not an attestation of installed bytes. No equivalence or runtime behavior claim.',
		before,
		comparisons: [
			compare('new external call', before, snapshotDemoSource(base.replace('    let item', '    discard request()\n    let item'), identity)),
			compare('local variable rename', before, snapshotDemoSource(base.replaceAll('item', 'value'), identity)),
		],
	};
}

function compare(label, before, after) {
	const [oldRoot] = before.roots;
	const [newRoot] = after.roots;
	return {
		label,
		declaredSignature: newRoot.publicAbi[0].signature,
		publicSignatureChanged: oldRoot.publicAbi[0].signature !== newRoot.publicAbi[0].signature,
		observedAddedCallRequirements: newRoot.directEffects.filter(effect => !oldRoot.directEffects.includes(effect)),
		sourceChanged: oldRoot.implementationSha256 !== newRoot.implementationSha256,
		interopCoverage: newRoot.dimensions.interop.coverage,
		transitiveEffectCoverage: newRoot.dimensions.transitiveEffects.coverage,
		after,
	};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	const demo = runDemo();
	if (process.argv.includes('--json')) {
		console.log(JSON.stringify(demo, null, 2));
	} else {
		console.log(demo.scope);
		for (const comparison of demo.comparisons) {
			console.log(`
${comparison.label}`);
			console.log(`  checked public signature: ${comparison.declaredSignature} (${comparison.publicSignatureChanged ? 'changed' : 'unchanged'})`);
			console.log(`  observed added call requirements: ${comparison.observedAddedCallRequirements.join(', ') || 'none observed in this scope'}`);
			console.log(`  interop: ${comparison.interopCoverage}; transitive effects: ${comparison.transitiveEffectCoverage}; source changed: ${comparison.sourceChanged}`);
		}
	}
}
