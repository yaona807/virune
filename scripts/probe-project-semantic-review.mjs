import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject } from '../packages/compiler/dist/src/project/project.js';
import { lex } from '../packages/compiler/dist/src/syntax/tokens.js';
import { parse } from '../packages/compiler/dist/src/syntax/parser.js';
import { createLocalProjectReader } from './semantic-local-project-reader.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const anchor = span => [span.fileId, span.start.offset, span.end.offset].join(':');
const sorted = values => [...values].sort();

export function declarationsWithSource(module) {
	const lexed = lex(module.source.text);
	assert.equal(lexed.errors.length, 0, 'Cannot bind declaration ranges in invalid source');
	const parsed = parse(lexed.tokens);
	assert.equal(parsed.errors.length, 0, 'Cannot bind declaration ranges in invalid syntax');
	const declarations = parsed.cst.children.declaration ?? [];
	assert.equal(declarations.length, module.ast.declarations.length, 'Cannot uniquely bind declaration ranges');
	return module.ast.declarations.flatMap((checked, index) => {
		if (checked.kind !== 'FunctionDeclaration') return [];
		const cst = declarations[index];
		const functionRange = cst.children.functionDeclaration?.[0]?.location;
		assert.ok(functionRange && Number.isInteger(functionRange.startOffset) && Number.isInteger(functionRange.endOffset));
		assert.ok(functionRange.startOffset <= checked.span.start.offset && functionRange.endOffset >= checked.span.end.offset,
			'Mismatched checked function anchor');
		const range = cst.location;
		assert.ok(range.startOffset <= functionRange.startOffset && range.endOffset >= functionRange.endOffset);
		// The checked node can point only at its parameters. The enclosing CST
		// declaration includes the body and attributes without changing source maps.
		const startOffset = range.startOffset;
		const endOffset = range.endOffset + 1;
		return [{ checked, startOffset, endOffset, declarationText: module.source.text.slice(startOffset, endOffset) }];
	});
}

function visitCalls(body, visit) {
	if (!body || typeof body !== 'object') return;
	if (body.kind === 'CallExpression') visit(body.callee, body.foreignCall === true);
	// A bare pipeline target is an invocation too. An explicit call on the
	// right is handled by the normal traversal, exactly once.
	if (body.kind === 'PipelineExpression' && body.right.kind !== 'CallExpression') visit(body.right, false);
	for (const child of Object.values(body)) visitCalls(child, visit);
}

// Fixed discovery policy for stable, trusted local projects. Do not let a
// sourceDir or test.include change silently narrow the other side's scope.
// Use raw names so replacement decoding cannot alias a different file.
async function discoverSrcEntries(dir) {
	const list = path => readdir(path, { withFileTypes: true, encoding: 'buffer' });
	const roots = (await list(dir)).filter(item => item.name.toString().toLowerCase() === 'src');
	assert(roots.length === 1 && roots[0].name.toString() === 'src' && roots[0].isDirectory(),
		'Expected a single src directory, not a link or case alias');
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const directories = ['src'];
	const sources = [];
	for (const directory of directories) {
		const names = new Set();
		for (const item of await list(resolve(dir, directory))) {
			const name = decoder.decode(item.name);
			const folded = name.normalize('NFC').toLowerCase();
			assert(!names.has(folded), 'Ambiguous source tree names');
			names.add(folded);
			assert(!name.includes('\\') && !name.includes(':'), 'Non-portable source tree name');
			assert(!item.isSymbolicLink(), 'Unexpected link in src');
			const path = directory + '/' + name;
			if (item.isDirectory()) directories.push(path);
			else if (name.endsWith('.virune')) {
				assert(item.isFile(), 'Expected a regular Virune source');
				sources.push(path);
			}
		}
	}
	return sources.sort();
}

async function sample(dir, { includeProjectConfiguration, includeSrcEntries }) {
	const read = await createLocalProjectReader(dir);
	const srcEntries = includeSrcEntries ? await discoverSrcEntries(dir) : [];
	const manifestPath = resolve(dir, 'virune.json');
	let manifestSha256 = null;
	const project = await buildProject(dir, { write: false, additionalEntries: srcEntries, host: { readFile: async path => {
		const bytes = await read(path);
		// Replacing invalid UTF-8 would let different byte sequences share a
		// source digest with valid replacement-character text. Preserve BOMs
		// as the existing Buffer decoder did; reject malformed input.
		let text;
		try {
			text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		} catch {
			throw new Error('Expected a valid UTF-8 project file.');
		}
		// Bind the bytes actually supplied to the compiler, not a second manifest read.
		if (includeProjectConfiguration && resolve(path) === manifestPath) manifestSha256 = digest(bytes);
		return text;
	} } });
	const errors = project.diagnostics.filter(diagnostic => diagnostic.severity === 'error');
	if (errors.length > 0) throw new Error(`Invalid project (${errors.length} errors): ${errors[0].code}: ${errors[0].message}`);
	const facts = new Map();
	const sourceHashes = new Map();
	const byAnchor = new Map();
	for (const module of project.modules) {
		assert.ok(module.ast && module.semantic, 'Expected a checked module');
		const path = relative(project.root, module.source.path).split(sep).join('/');
		assert.ok(!isAbsolute(path) && path !== '..' && !path.startsWith('../'), 'A module is outside the local project');
		sourceHashes.set(path, digest(module.source.text));
		for (const { checked, declarationText } of declarationsWithSource(module)) {
			const symbol = module.semantic.symbols.get(checked.symbolId);
			assert.ok(symbol?.kind === 'function', 'Expected a checked function signature');
			const key = path + '#' + checked.name;
			const declarationAnchor = anchor(checked.span);
			assert.ok(!byAnchor.has(declarationAnchor) && !facts.has(key), 'Duplicate function identity');
			byAnchor.set(declarationAnchor, key);
			facts.set(key, {
				checked, symbols: module.semantic.symbols, public: checked.public === true, internal: checked.internal === true,
				declaredEffects: sorted(new Set(checked.effects)).join(','),
				signature: module.semantic.arena.display(symbol.typeId),
				content: digest(declarationText), targets: new Map(), unknown: new Map(),
			});
		}
	}
	for (const fact of facts.values()) {
		visitCalls(fact.checked.body, (callee, foreignCall) => {
			const symbol = callee.kind === 'IdentifierExpression' ? fact.symbols.get(callee.symbolId) : undefined;
			// Imported functions retain their origin span in the checked signature.
			// An unrecognized span is unknown rather than matched by spelling.
			const target = symbol?.kind === 'function' ? byAnchor.get(anchor(symbol.span)) : undefined;
			if (target !== undefined && !foreignCall) fact.targets.set(target, (fact.targets.get(target) ?? 0) + 1);
			else {
				const kind = foreignCall ? 'foreign' : (symbol?.kind ?? callee.kind);
				fact.unknown.set(kind, (fact.unknown.get(kind) ?? 0) + 1);
			}
		});
	}
	const configuredEntry = relative(project.root, resolve(project.root, project.config.entry)).split(sep).join('/');
	if (includeSrcEntries) {
		for (const path of [configuredEntry, ...srcEntries]) assert(sourceHashes.has(path), 'Missing entry in checked closure');
	}
	const checkedSourceClosure = sorted(sourceHashes.keys()).map(path => [path, sourceHashes.get(path)]);
	const sourceSha256 = digest(JSON.stringify(checkedSourceClosure));
	const { languageVersion, platform, target } = project.config;
	if (includeProjectConfiguration) assert.equal(typeof platform, 'string', 'Expected a scalar effective project platform');
	return {
		facts, sourceSha256, checkedSourceClosure,
		entries: { configuredEntry, discovered: srcEntries },
		configuration: { manifestSha256, languageVersion, platform, target },
	};
}

function shortestObservedPath(facts, root, changed) {
	const seen = new Set([root]);
	const queue = [[root]];
	for (let index = 0; index < queue.length; index++) {
		const path = queue[index];
		const last = path.at(-1);
		if (changed.has(last)) return path;
		for (const next of sorted(facts.get(last).targets.keys())) {
			if (seen.has(next)) continue;
			seen.add(next);
			queue.push([...path, next]);
		}
	}
	return null;
}

function summarizeCoverage(facts) {
	const unknown = new Map();
	let knownDistinctEdges = 0;
	for (const fact of facts.values()) {
		knownDistinctEdges += fact.targets.size;
		for (const [kind, count] of fact.unknown) unknown.set(kind, (unknown.get(kind) ?? 0) + count);
	}
	const unresolvedCallSites = Object.fromEntries(sorted(unknown.keys()).map(kind => [kind, unknown.get(kind)]));
	return { functions: facts.size, knownDistinctEdges, unresolvedCallSites };
}

function compareObservedTargets(base, head, common) {
	return common.flatMap(caller => {
		const before = base.get(caller).targets;
		const after = head.get(caller).targets;
		const removed = sorted([...before.keys()].filter(target => !after.has(target)));
		const added = sorted([...after.keys()].filter(target => !before.has(target)));
		// These are changes to a caller's observed set, not paired call-site
		// replacements or proof about targets outside the checked graph.
		return removed.length || added.length ? [{ caller, removed, added }] : [];
	});
}

// Only targets observed on both sides: added/removed targets already have
// set evidence. These are static checked call-site occurrences, never runtime
// execution counts or a performance estimate.
function compareObservedCallSiteCounts(base, head) {
	return sorted(base.keys()).flatMap(caller => {
		const before = base.get(caller).targets;
		const after = head.get(caller)?.targets;
		if (after === undefined) return [];
		return sorted(before.keys()).flatMap(target => {
			const oldCount = before.get(target);
			const newCount = after.get(target);
			return newCount !== undefined && oldCount !== newCount
				? [{ caller, target, before: oldCount, after: newCount }]
				: [];
		});
	});
}

// A null count means the caller is absent from the observed side, not
// that it has zero unresolved calls. Aggregate counts can hide transfers
// between callers; neither counts nor categories resolve indirect targets.
function compareUnresolvedCallSiteCounts(base, head) {
	return sorted(new Set([...base.keys(), ...head.keys()])).flatMap(caller => {
		const before = base.get(caller)?.unknown;
		const after = head.get(caller)?.unknown;
		const kinds = sorted(new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])]));
		return kinds.flatMap(kind => {
			const oldCount = before === undefined ? null : (before.get(kind) ?? 0);
			const newCount = after === undefined ? null : (after.get(kind) ?? 0);
			return oldCount !== newCount ? [{ caller, kind, before: oldCount, after: newCount }] : [];
		});
	});
}

function compareFacts(base, head) {
	const common = sorted([...base.keys()].filter(key => head.has(key)));
	const added = sorted([...head.keys()].filter(key => !base.has(key)));
	const removed = sorted([...base.keys()].filter(key => !head.has(key)));
	const implementationTextChanged = common.filter(key => base.get(key).content !== head.get(key).content);
	const publicOnBothSides = common.filter(key => base.get(key).public && head.get(key).public);
	const checkedPublicSignatureChanged = publicOnBothSides.filter(key => base.get(key).signature !== head.get(key).signature);
	const declaredPublicEffectsChanged = publicOnBothSides.filter(key => base.get(key).declaredEffects !== head.get(key).declaredEffects);
	const publicFunctionMembershipChanged = sorted([
		...added.filter(key => head.get(key).public), ...removed.filter(key => base.get(key).public),
		...common.filter(key => base.get(key).public !== head.get(key).public),
	]);
	const observedDirectTargetChanges = compareObservedTargets(base, head, common);
	const changed = new Set([
		...implementationTextChanged, ...added, ...removed, ...checkedPublicSignatureChanged,
		...observedDirectTargetChanges.map(change => change.caller),
	]);
	const publicPaths = facts => sorted(facts.keys()).filter(key => facts.get(key).public)
		.map(key => shortestObservedPath(facts, key, changed)).filter(Boolean);
	return {
		implementationTextChanged, added, removed, checkedPublicSignatureChanged,
		declaredPublicEffectsChanged, publicFunctionMembershipChanged, observedDirectTargetChanges,
		basePaths: publicPaths(base), headPaths: publicPaths(head),
		coverage: { base: summarizeCoverage(base), head: summarizeCoverage(head) },
	};
}

function compareCheckedInternalSignatureDisplays(base, head) {
	return sorted(base.keys()).flatMap(key => {
		const before = base.get(key);
		const after = head.get(key);
		if (!before.internal || before.public || !after?.internal || after.public || before.signature === after.signature) {
			return [];
		}
		return [{ function: key, before: before.signature, after: after.signature }];
	});
}

// Membership is relative to the checked import closure, not repository file
// addition/removal. Keep the exact digest input so consumers can verify it.
function compareCheckedSourceClosure(base, head) {
	const basePaths = new Set(base.map(([path]) => path));
	const headPaths = new Set(head.map(([path]) => path));
	return {
		base, head,
		entered: [...headPaths].filter(path => !basePaths.has(path)),
		exited: [...basePaths].filter(path => !headPaths.has(path)),
	};
}

// Trusted local projects only. Not a canonical Snapshot, release gate, or equivalence check.
export async function compareExperimentalProjectReview(baseDir, headDir, {
	includeInternalSignatureDisplays = false, includeObservedCallSiteCounts = false,
	includeUnresolvedCallSiteCounts = false, includeCheckedSourceClosure = false, includeProjectConfiguration = false,
	includeSrcEntries = false,
} = {}) {
	const discover = includeSrcEntries === true;
	const options = { includeProjectConfiguration: discover || includeProjectConfiguration === true, includeSrcEntries: discover };
	const base = await sample(baseDir, options);
	const head = await sample(headDir, options);
	return {
		prototype: 'checked-project-review-probe-v1',
		scope: (discover
			? 'Partial project scope: configured entry, all .virune files under the fixed src directory (including specs), and their imports. Comparison covers source functions in those modules, not test bodies or unimported modules elsewhere.'
			: 'Partial project scope: only the configured entry and its import closure are checked; comparison covers source functions in those modules. Public functions in modules outside that closure are not compared.')
			+ ' Paths follow checked direct identifier calls, at most one per observed public function and side. A missing path is not proof of no impact. An empty result does not rule out project-wide changes.',
		notAnalyzed: [
			'runtime behavior', 'transitive effects', 're-export identities', 'indirect and foreign call targets',
			'nominal type member contracts',
		],
		sourceSha256: { base: base.sourceSha256, head: head.sourceSha256 },
		...compareFacts(base.facts, head.facts),
		...(discover ? {
			experimentalSrcEntries: { profile: 'src-virune-v1', scope: 'partial', base: base.entries, head: head.entries },
		} : {}),
		...(options.includeProjectConfiguration ? {
			experimentalProjectConfiguration: {
				scope: 'Effective language version, platform and target, plus the hash of manifest bytes read by the compiler (null if not read). Not a complete input closure, dependency identity or compatibility attestation.',
				base: base.configuration, head: head.configuration,
			},
		} : {}),
		...(discover || includeCheckedSourceClosure === true ? {
			experimentalCheckedSourceClosure: compareCheckedSourceClosure(base.checkedSourceClosure, head.checkedSourceClosure),
		} : {}),
		// Opt-in display evidence only. Equal displays do not establish nominal
		// compatibility; these observations do not change the graph or its paths.
		...(includeInternalSignatureDisplays === true ? {
			experimentalCheckedInternalSignatureDisplayChanges: compareCheckedInternalSignatureDisplays(base.facts, head.facts),
		} : {}),
		...(includeObservedCallSiteCounts === true ? {
			experimentalObservedDirectCallSiteCountChanges: compareObservedCallSiteCounts(base.facts, head.facts),
		} : {}),
		...(includeUnresolvedCallSiteCounts === true ? {
			experimentalUnresolvedCallSiteCountChanges: compareUnresolvedCallSiteCounts(base.facts, head.facts),
		} : {}),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [baseDir, headDir, ...flags] = process.argv.slice(2);
	const supported = ['--call-site-counts', '--unresolved-call-site-counts', '--checked-source-closure', '--project-configuration', '--src-entries'];
	if (baseDir === undefined || headDir === undefined
		|| flags.some(flag => !supported.includes(flag))
		|| new Set(flags).size !== flags.length) {
		throw new Error('Usage: node scripts/probe-project-semantic-review.mjs <trusted-base-dir> <trusted-head-dir> ' + supported.map(flag => '[' + flag + ']').join(' '));
	}
	const options = {
		includeObservedCallSiteCounts: flags.includes('--call-site-counts'),
		includeUnresolvedCallSiteCounts: flags.includes('--unresolved-call-site-counts'),
		includeCheckedSourceClosure: flags.includes('--checked-source-closure'),
		includeProjectConfiguration: flags.includes('--project-configuration'),
		includeSrcEntries: flags.includes('--src-entries'),
	};
	process.stdout.write(JSON.stringify(await compareExperimentalProjectReview(baseDir, headDir, options), null, 2) + '\n');
}
