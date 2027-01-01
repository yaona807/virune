import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fsPromises, { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildProject } from '../packages/compiler/dist/src/project/project.js';
import { compareExperimentalProjectReview } from './probe-project-semantic-review.mjs';
import { measureProjectReviewCase, scoreProjectReviewObservations } from './measure-project-semantic-review-case.mjs';
import { compiledJsTreeSha256 } from './semantic-compiled-identity.mjs';
import { createLocalProjectReader } from './semantic-local-project-reader.mjs';

async function project(context, helperText, mainText, typesText) {
	const root = await mkdtemp(join(tmpdir(), 'virune-project-review-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, 'src'));
	await writeFile(join(root, 'virune.json'), JSON.stringify({
		languageVersion: '1.0', platform: 'node', sourceDir: 'src', outDir: 'dist', entry: 'src/main.virune',
		target: 'es2022', sourceMap: false, sourcesContent: false,
	}));
	await writeFile(join(root, 'src', 'helper.virune'), helperText);
	await writeFile(join(root, 'src', 'main.virune'), mainText);
	if (typesText !== undefined) await writeFile(join(root, 'src', 'types.virune'), typesText);
	return root;
}

const application = `import { calculate as fromHelper } from "./helper.virune"
fn calculate(value: Int) -> Int => value + 100
pub fn compiler(value: Int) -> Int {
	let decoy = calculate(value)
	return fromHelper(value) + decoy
}
pub fn opaque(fnValue: fn (Int) -> Int) -> Int => fnValue(42)
`;
const helper = amount => `pub fn calculate(value: Int) -> Int {
	return value + ${amount}
}
`;

test('body-only changes are visible through a checked cross-module alias without changing ABI', async t => {
	const before = await project(t, helper(1), application);
	const after = await project(t, helper(2), application);
	const result = await compareExperimentalProjectReview(before, after);
	assert.notEqual(result.sourceSha256.base, result.sourceSha256.head);
	assert.deepEqual(result.implementationTextChanged, ['src/helper.virune#calculate']);
	assert.deepEqual(result.observedDirectTargetChanges, []);
	assert.deepEqual(result.checkedPublicSignatureChanged, []);
	assert.deepEqual(result.declaredPublicEffectsChanged, []);
	assert.deepEqual(result.headPaths, [
		['src/helper.virune#calculate'],
		['src/main.virune#compiler', 'src/helper.virune#calculate'],
	]);
	assert.deepEqual(result.basePaths, result.headPaths);
	assert.deepEqual(result.coverage.head.unresolvedCallSites, { parameter: 1 });
});

test('an unimported public addition stays outside the declared entry closure', async t => {
	const entry = 'pub fn main() -> Int => 0\n';
	const before = await project(t, helper(1), entry);
	const after = await project(t, helper(1), entry);
	await writeFile(join(after, 'src', 'detached.virune'), 'pub fn other() -> Int => 1\n');
	const result = await compareExperimentalProjectReview(before, after);
	assert.equal(result.sourceSha256.base, result.sourceSha256.head);
	assert.deepEqual(result.added, []);
	assert.deepEqual(result.publicFunctionMembershipChanged, []);
	assert.deepEqual(result.headPaths, []);
	assert.match(result.scope, /configured entry and its import closure/u);
	assert.match(result.scope, /Public functions in modules outside that closure are not compared/u);
	assert.match(result.scope, /A missing path is not proof of no impact/u);
});

test('src entries discover detached public functions independently on both sides', async t => {
	const entry = 'pub fn main() -> Int => 0\n';
	const before = await project(t, helper(1), entry);
	const after = await project(t, helper(1), entry);
	await mkdir(join(after, 'src', 'ffi'));
	const binding = 'extern js "node:os" {\n\tfn nativeHostname() -> Result<String, JsError> uses JavaScript = "hostname"\n}\n'
		+ 'pub fn hostname() -> Result<String, JsError> uses JavaScript => nativeHostname()\n';
	await writeFile(join(after, 'src', 'ffi', 'node-os.virune'), binding);
	await writeFile(join(after, 'src', 'ffi', 'ignored.virune.example'), 'invalid');
	const options = { includeSrcEntries: true };
	const result = await compareExperimentalProjectReview(before, after, options);
	const key = 'src/ffi/node-os.virune#hostname';
	assert.deepEqual(result.publicFunctionMembershipChanged, [key]);
	assert.deepEqual(result.added, [key]);
	assert.deepEqual(result.headPaths, [[key]]);
	assert.deepEqual(result.coverage.head.unresolvedCallSites, { extern: 1 });
	assert.match(result.scope, /Partial project scope/);
	assert.doesNotMatch(result.scope, /only the configured entry/);
	const paths = ['src/helper.virune', 'src/main.virune'];
	assert.deepEqual(result.experimentalSrcEntries, {
		profile: 'src-virune-v1', scope: 'partial',
		base: { configuredEntry: 'src/main.virune', discovered: paths },
		head: { configuredEntry: 'src/main.virune', discovered: ['src/ffi/node-os.virune', ...paths] },
	});
	const closure = result.experimentalCheckedSourceClosure;
	assert.deepEqual(closure.entered, ['src/ffi/node-os.virune']);
	assert.deepEqual(closure.head[0], ['src/ffi/node-os.virune', createHash('sha256').update(binding).digest('hex')]);
	assert.equal(result.experimentalProjectConfiguration.head.platform, 'node');
	const reverse = await compareExperimentalProjectReview(after, before, options);
	assert.deepEqual(reverse.removed, [key]);
	assert.deepEqual(reverse.experimentalCheckedSourceClosure.exited, closure.entered);
	assert.deepEqual(reverse.experimentalSrcEntries.base, result.experimentalSrcEntries.head);
	const cli = ['scripts/probe-project-semantic-review.mjs', before, after, '--src-entries'];
	assert.deepEqual(JSON.parse(execFileSync(process.execPath, cli, { encoding: 'utf8' })), result);
	assert.throws(() => execFileSync(process.execPath, [...cli, '--src-entries'], { stdio: 'pipe' }),
		error => error.status !== 0 && error.stdout.length === 0);
});

test('src entries are independent of sourceDir and enumeration order, including non-function inputs', async t => {
	const entry = 'pub fn main() -> Int => 0\n';
	const before = await project(t, helper(1), entry);
	const after = await project(t, helper(1), entry);
	const files = ['z.spec.virune', 'A.virune'];
	for (const root of [before, after]) {
		for (const file of root === before ? files : [...files].reverse()) {
			await writeFile(join(root, 'src', file), 'pub record Item { value: Int }\n');
		}
	}
	const options = { includeSrcEntries: true };
	const control = await compareExperimentalProjectReview(before, after, options);
	assert.deepEqual(control, await compareExperimentalProjectReview(after, before, options));
	assert.deepEqual(control.experimentalSrcEntries.head.discovered,
		['src/A.virune', 'src/helper.virune', 'src/main.virune', 'src/z.spec.virune']);
	await writeFile(join(after, 'virune.json'), '{"sourceDir":"other"}');
	await writeFile(join(after, 'src', 'z.spec.virune'), 'pub record Item { value: String }\n');
	const result = await compareExperimentalProjectReview(before, after, options);
	assert.deepEqual(result.experimentalSrcEntries, control.experimentalSrcEntries);
	assert.notEqual(result.sourceSha256.base, result.sourceSha256.head);
	assert.deepEqual(result.implementationTextChanged, []);
	assert.deepEqual(result.publicFunctionMembershipChanged, []);
	assert.notEqual(result.experimentalProjectConfiguration.base.manifestSha256,
		result.experimentalProjectConfiguration.head.manifestSha256);
});

test('src entries reject unusable detached inputs instead of falling back to the entry closure', async t => {
	const entry = 'pub fn main() -> Int => 0\n';
	const before = await project(t, helper(1), entry);
	const after = await project(t, helper(1), entry);
	const options = { includeSrcEntries: true };
	await writeFile(join(after, 'src', 'helper.virune'), 'pub fn bad() -> Int => false\n');
	assert.deepEqual((await compareExperimentalProjectReview(before, after)).added, []);
	await assert.rejects(compareExperimentalProjectReview(before, after, options), /Invalid project/);
	const cli = ['scripts/probe-project-semantic-review.mjs', before, after, '--src-entries'];
	assert.throws(() => execFileSync(process.execPath, cli, { stdio: 'pipe' }),
		error => error.status !== 0 && error.stdout.length === 0);
	await writeFile(join(after, 'src', 'helper.virune'), Buffer.from([0xff]));
	await assert.rejects(compareExperimentalProjectReview(before, after, options), /valid UTF-8/);
	await writeFile(join(after, 'src', 'helper.virune'), helper(1));
	await symlink(before, join(after, 'src', 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(compareExperimentalProjectReview(before, after, options), /link/);
});

test('src entries retain a configured entry elsewhere and its imports separately from discovery', async t => {
	const root = await project(t, helper(1), 'pub fn main() -> Int => 0\n');
	await writeFile(join(root, 'virune.json'), '{"entry":"outside.virune"}');
	await writeFile(join(root, 'outside.virune'), 'import { read } from "./lib.virune"\npub fn run() -> Int => read()\n');
	await writeFile(join(root, 'lib.virune'), 'pub fn read() -> Int => 1\n');
	await writeFile(join(root, 'detached.virune'), 'invalid');
	const report = await compareExperimentalProjectReview(root, root, { includeSrcEntries: true });
	assert.deepEqual(report.experimentalSrcEntries.head, {
		configuredEntry: 'outside.virune', discovered: ['src/helper.virune', 'src/main.virune'],
	});
	assert.deepEqual(report.experimentalCheckedSourceClosure.head.map(([path]) => path),
		['lib.virune', 'outside.virune', 'src/helper.virune', 'src/main.virune']);
	assert.equal(report.coverage.head.functions, 4);
	assert.deepEqual(report.added, []);
});

test('src entries reject ambiguous source names and a linked src root', async t => {
	const entry = 'pub fn main() -> Int => 0\n';
	const before = await project(t, helper(1), entry);
	const after = await project(t, helper(1), entry);
	const options = { includeSrcEntries: true };
	const source = join(after, 'src');
	const alias = join(source, 'Helper.virune');
	// Create the second spelling only on a case-sensitive filesystem.
	const created = await writeFile(alias, helper(2), { flag: 'wx' }).then(() => true, error => {
		if (error.code !== 'EEXIST') throw error;
		return false;
	});
	if (created) await assert.rejects(compareExperimentalProjectReview(before, after, options), /Ambiguous/);
	await fsPromises.rename(source, join(after, 'original'));
	await symlink(join(after, 'original'), source, process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(compareExperimentalProjectReview(before, after, options), /link/);
});

test('project evidence rejects malformed UTF-8 rather than hashing replacement text', async t => {
	// Two invalid encodings and the valid replacement character would all
	// decode to the same string with Buffer.toString('utf8').
	const entry = 'pub fn main() -> String => "�"\n';
	const valid = await project(t, helper(1), entry);
	const invalidHead = await project(t, helper(1), Buffer.concat([
		Buffer.from('pub fn main() -> String => "'), Buffer.from([0xff]), Buffer.from('"\n'),
	]));
	const invalidBase = await project(t, helper(1), Buffer.concat([
		Buffer.from('pub fn main() -> String => "'), Buffer.from([0xfe]), Buffer.from('"\n'),
	]));
	const options = { includeCheckedSourceClosure: true, includeProjectConfiguration: true };
	const result = await compareExperimentalProjectReview(valid, valid, options);
	assert.equal(result.experimentalCheckedSourceClosure.base[0][1], createHash('sha256').update(entry).digest('hex'));
	assert.equal(result.sourceSha256.base, result.sourceSha256.head);
	await assert.rejects(compareExperimentalProjectReview(valid, invalidHead, options), /Invalid project.*valid UTF-8/);
	await assert.rejects(compareExperimentalProjectReview(invalidBase, valid, options), /Invalid project.*valid UTF-8/);
	await assert.rejects(compareExperimentalProjectReview(invalidBase, invalidHead), /Invalid project.*valid UTF-8/);
	assert.throws(() => execFileSync(process.execPath, [
		'scripts/probe-project-semantic-review.mjs', valid, invalidHead, '--checked-source-closure',
	], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), error =>
		error.status !== 0 && error.stdout === '' && /valid UTF-8/.test(error.stderr));
});

test('invalid UTF-8 in an imported source or project manifest produces no report', async t => {
	const entry = 'import { label } from "./helper.virune"\npub fn main() -> String => label()\n';
	const base = await project(t, 'pub fn label() -> String => "日本語"\n', entry);
	const head = await project(t, Buffer.concat([
		Buffer.from('pub fn label() -> String => "'), Buffer.from([0xc3]), Buffer.from('"\n'),
	]), entry);
	await assert.rejects(compareExperimentalProjectReview(base, head), /Invalid project.*valid UTF-8/);
	await writeFile(join(head, 'src', 'helper.virune'), 'pub fn label() -> String => "日本語"\n');
	await writeFile(join(head, 'virune.json'), Buffer.concat([
		Buffer.from('{"languageVersion":"1.0","extra":"'), Buffer.from([0xff]), Buffer.from('"}'),
	]));
	await assert.rejects(compareExperimentalProjectReview(base, head, { includeProjectConfiguration: true }), /Invalid project.*valid UTF-8/);
});

test('type-only import removal contracts checked scope without changing function coverage', async t => {
	const entry = 'pub fn main() -> Int => 0\n';
	const types = 'pub record Payload { value: Int }\n';
	const before = await project(t, types, 'import { Payload } from "./helper.virune"\nrecord Local { payload: Payload }\n' + entry);
	const after = await project(t, types, entry);
	const options = { includeCheckedSourceClosure: true };
	const ordinary = await compareExperimentalProjectReview(before, after);
	const result = await compareExperimentalProjectReview(before, after, options);
	assert.deepEqual(result.coverage.base, result.coverage.head);
	assert.deepEqual(result.implementationTextChanged, []);
	assert.deepEqual(result.added, []);
	assert.deepEqual(result.removed, []);
	const { experimentalCheckedSourceClosure: closure, ...unchanged } = result;
	assert.deepEqual(unchanged, ordinary);
	assert.deepEqual(closure.exited, ['src/helper.virune']);
	assert.deepEqual(closure.entered, []);
	assert.deepEqual(closure.base.map(([path]) => path), ['src/helper.virune', 'src/main.virune']);
	assert.deepEqual(closure.head.map(([path]) => path), ['src/main.virune']);
	const sha256 = value => createHash('sha256').update(value).digest('hex');
	assert.equal(closure.base[0][1], sha256(types));
	for (const side of ['base', 'head']) assert.equal(sha256(JSON.stringify(closure[side])), result.sourceSha256[side]);
	const reverse = (await compareExperimentalProjectReview(after, before, options)).experimentalCheckedSourceClosure;
	assert.deepEqual(reverse, { base: closure.head, head: closure.base, entered: closure.exited, exited: [] });
	const control = (await compareExperimentalProjectReview(before, before, options)).experimentalCheckedSourceClosure;
	assert.deepEqual(control, { base: closure.base, head: closure.base, entered: [], exited: [] });
});

test('project configuration distinguishes equal checked sources across different effective platforms', async t => {
	const entry = 'pub fn main() -> Int => 0\n';
	const before = await project(t, helper(1), entry);
	const after = await project(t, helper(1), entry);
	const baseManifest = '{"platform":"node"}\n';
	const headManifest = '{"platform":"browser"}\n';
	await writeFile(join(before, 'virune.json'), baseManifest);
	await writeFile(join(after, 'virune.json'), headManifest);
	const ordinary = await compareExperimentalProjectReview(before, after);
	assert.deepEqual(ordinary, await compareExperimentalProjectReview(before, before));
	const options = { includeProjectConfiguration: true };
	const result = await compareExperimentalProjectReview(before, after, options);
	const { experimentalProjectConfiguration: configuration, ...unchanged } = result;
	assert.deepEqual(unchanged, ordinary);
	const sha256 = value => createHash('sha256').update(value).digest('hex');
	assert.deepEqual(configuration.base, { manifestSha256: sha256(baseManifest), languageVersion: '1.0', platform: 'node', target: 'es2022' });
	assert.deepEqual(configuration.head, { manifestSha256: sha256(headManifest), languageVersion: '1.0', platform: 'browser', target: 'es2022' });
	assert.match(configuration.scope, /Not a complete input closure/);
	const cli = JSON.parse(execFileSync(process.execPath, ['scripts/probe-project-semantic-review.mjs', before, after, '--project-configuration'], { encoding: 'utf8' }));
	assert.deepEqual(cli, result);
	const reverse = (await compareExperimentalProjectReview(after, before, options)).experimentalProjectConfiguration;
	assert.deepEqual(reverse, { ...configuration, base: configuration.head, head: configuration.base });
	await writeFile(join(after, 'virune.json'), ' { "platform": "node" }\n');
	const formatted = (await compareExperimentalProjectReview(before, after, options)).experimentalProjectConfiguration;
	assert.equal(formatted.base.platform, formatted.head.platform);
	assert.notEqual(formatted.base.manifestSha256, formatted.head.manifestSha256);
	await rm(join(after, 'virune.json'));
	const missing = (await compareExperimentalProjectReview(before, after, options)).experimentalProjectConfiguration;
	assert.deepEqual(missing.head, { ...configuration.base, manifestSha256: null });
	// The current compiler accepts this malformed platform via string coercion
	// but keeps the array value. Do not publish it as a valid scalar profile.
	await writeFile(join(after, 'virune.json'), '{"platform":["node"]}\n');
	assert.deepEqual(await compareExperimentalProjectReview(before, after), ordinary);
	await assert.rejects(compareExperimentalProjectReview(before, after, options), /Expected a scalar effective project platform/);
});

test('an unimported public sibling is compared when its module is in the entry closure', async t => {
	const before = await project(t, helper(1), application);
	const after = await project(t, helper(1) + 'pub fn unreferenced() -> Int => 1\n', application);
	const result = await compareExperimentalProjectReview(before, after);
	assert.notEqual(result.sourceSha256.base, result.sourceSha256.head);
	assert.deepEqual(result.added, ['src/helper.virune#unreferenced']);
	assert.deepEqual(result.publicFunctionMembershipChanged, ['src/helper.virune#unreferenced']);
	assert.deepEqual(result.basePaths, []);
	assert.deepEqual(result.headPaths, [['src/helper.virune#unreferenced']]);
});

test('a same-source control does not depend on the project directory', async t => {
	const before = await project(t, helper(1), application);
	const after = await project(t, helper(1), application);
	const result = await compareExperimentalProjectReview(before, after);
	assert.equal(result.sourceSha256.base, result.sourceSha256.head);
	assert.deepEqual(result.implementationTextChanged, []);
	assert.deepEqual(result.headPaths, []);
	assert.deepEqual(result, await compareExperimentalProjectReview(after, before));
});

test('an invalid project fails closed rather than returning an empty comparison', async t => {
	const valid = await project(t, helper(1), application);
	const invalid = await project(t, helper(1), 'pub fn compiler() -> Int => missing\n');
	await assert.rejects(compareExperimentalProjectReview(valid, invalid), /Invalid project/u);
});

test('pipeline calls include bare targets and do not double-count explicit calls', async t => {
	const piped = `import { calculate as fromHelper } from "./helper.virune"
pub fn bare(value: Int) -> Int => value |> fromHelper
pub fn explicit(value: Int) -> Int => value |> fromHelper()
pub fn indirectBare(fnValue: fn (Int) -> Int) -> Int => 42 |> fnValue
pub fn indirectExplicit(fnValue: fn (Int) -> Int) -> Int => 42 |> fnValue()
`;
	const before = await project(t, helper(1), piped);
	const after = await project(t, helper(2), piped);
	const result = await compareExperimentalProjectReview(before, after);
	assert.deepEqual(result.headPaths, [
		['src/helper.virune#calculate'],
		['src/main.virune#bare', 'src/helper.virune#calculate'],
		['src/main.virune#explicit', 'src/helper.virune#calculate'],
	]);
	assert.deepEqual(result.basePaths, result.headPaths);
	assert.equal(result.coverage.head.knownDistinctEdges, 2);
	assert.deepEqual(result.coverage.head.unresolvedCallSites, { parameter: 2 });
});

test('an import-only retarget is visible through unchanged callers', async t => {
	const helpers = `${helper(1)}${helper(2).replace('calculate', 'alternate')}`;
	const callers = `import { calculate as chosen } from "./helper.virune"
fn forward(value: Int) -> Int => chosen(value)
pub fn entry(value: Int) -> Int => forward(value)
`;
	const before = await project(t, helpers, callers);
	const after = await project(t, helpers, callers.replace('calculate as', 'alternate as'));
	const result = await compareExperimentalProjectReview(before, after);
	assert.deepEqual(result.implementationTextChanged, []);
	assert.deepEqual(result.checkedPublicSignatureChanged, []);
	assert.equal(result.coverage.base.knownDistinctEdges, result.coverage.head.knownDistinctEdges);
	assert.deepEqual(result.observedDirectTargetChanges, [{
		caller: 'src/main.virune#forward',
		removed: ['src/helper.virune#calculate'],
		added: ['src/helper.virune#alternate'],
	}]);
	assert.deepEqual(result.basePaths, [['src/main.virune#entry', 'src/main.virune#forward']]);
	assert.deepEqual(result.headPaths, result.basePaths);
});

test('unchanged function signatures do not establish nominal member compatibility', async t => {
	const api = fieldType => `pub record Payload { value: ${fieldType} }
pub fn echo(input: List<Payload>) -> List<Payload> => input
`;
	const before = await project(t, '', api('Int'));
	const after = await project(t, '', api('String'));
	const result = await compareExperimentalProjectReview(before, after);
	assert.notEqual(result.sourceSha256.base, result.sourceSha256.head);
	assert.deepEqual(result.checkedPublicSignatureChanged, []);
	assert.deepEqual(result.headPaths, []);
	assert.ok(result.notAnalyzed.includes('nominal type member contracts'));

	const client = 'pub fn example() -> Payload => Payload { value: 1 }\n';
	const clientBefore = await project(t, '', api('Int') + client);
	const clientAfter = await project(t, '', api('String') + client);
	assert.deepEqual((await buildProject(clientBefore, { write: false })).diagnostics, []);
	const rejected = await buildProject(clientAfter, { write: false });
	assert.deepEqual(rejected.diagnostics.map(item => item.code), ['L2043']);
});

test('unchanged function signatures do not establish enum exhaustiveness', async t => {
	const api = variants => `pub enum Phase { ${variants} }
pub fn echo(input: List<Phase>) -> List<Phase> => input
`;
	const beforeApi = api('Ready, Closed');
	const afterApi = api('Ready, Closed, Paused');
	const probeEntry = `import { Phase, echo } from "./helper.virune"
pub fn forward(input: List<Phase>) -> List<Phase> => echo(input)
`;
	const before = await project(t, beforeApi, probeEntry);
	const after = await project(t, afterApi, probeEntry);
	const result = await compareExperimentalProjectReview(before, after);
	assert.notEqual(result.sourceSha256.base, result.sourceSha256.head);
	assert.deepEqual(result.implementationTextChanged, []);
	assert.deepEqual(result.checkedPublicSignatureChanged, []);
	assert.deepEqual(result.observedDirectTargetChanges, []);
	assert.deepEqual(result.basePaths, []);
	assert.deepEqual(result.headPaths, []);
	assert.ok(result.notAnalyzed.includes('nominal type member contracts'));

	const client = `import { Phase } from "./helper.virune"
pub fn example(value: Phase) -> Int => match value { Ready => 1, Closed => 0 }
`;
	const clientBefore = await project(t, beforeApi, client);
	const clientAfter = await project(t, afterApi, client);
	assert.deepEqual((await buildProject(clientBefore, { write: false })).diagnostics, []);
	assert.deepEqual((await buildProject(clientAfter, { write: false })).diagnostics.map(item => item.code), ['L3004']);
});

const packageInternalAlias = `import { Count as Scalar } from "./types.virune"
internal fn answer(value: Scalar) -> Scalar => value
`;
const countAlias = type => `pub type Count = ${type}\n`;
const internalSignatureDisplayOption = { includeInternalSignatureDisplays: true };
const expectedInternalAnswerChange = [{
	function: 'src/helper.virune#answer', before: 'fn(Int) -> Int', after: 'fn(String) -> String',
}];

test('PR 927 package-internal alias signatures are opt-in checked display evidence', async t => {
	const main = `import { answer as class } from "./helper.virune"
pub fn main() -> Int => if class(42) == class(42) then 42 else 0
`;
	const before = await project(t, packageInternalAlias, main, countAlias('Int'));
	const after = await project(t, packageInternalAlias, main.replaceAll('class(42)', 'class("ok")'), countAlias('String'));
	const bad = await project(t, packageInternalAlias, main, countAlias('String'));

	const baseline = await compareExperimentalProjectReview(before, after);
	const { experimentalCheckedInternalSignatureDisplayChanges, ...existing } =
		await compareExperimentalProjectReview(before, after, internalSignatureDisplayOption);
	assert.deepEqual(experimentalCheckedInternalSignatureDisplayChanges, expectedInternalAnswerChange);
	assert.deepEqual(existing, baseline);
	assert.deepEqual(existing.implementationTextChanged, ['src/main.virune#main']);
	assert.deepEqual(existing.checkedPublicSignatureChanged, []);
	assert.deepEqual(existing.observedDirectTargetChanges, []);
	assert.deepEqual((await buildProject(bad, { write: false })).diagnostics.map(item => item.code), ['L2043', 'L2043']);
	await assert.rejects(compareExperimentalProjectReview(before, bad, internalSignatureDisplayOption), /^Error: Invalid project \(2 errors\): L2043:/u);
});

test('internal display changes do not invent paths through private or opaque calls', async t => {
	const main = `import { answer as class } from "./helper.virune"
import { Count } from "./types.virune"
fn forward(value: Count) -> Bool => class(value) == class(value)
pub fn opaque(fnValue: fn (Int) -> Int) -> Int => fnValue(42)
pub fn main() -> Int => 0
`;
	const before = await project(t, packageInternalAlias, main, countAlias('Int'));
	const after = await project(t, packageInternalAlias, main, countAlias('String'));
	const { experimentalCheckedInternalSignatureDisplayChanges, ...existing } =
		await compareExperimentalProjectReview(before, after, internalSignatureDisplayOption);
	assert.deepEqual(experimentalCheckedInternalSignatureDisplayChanges, expectedInternalAnswerChange);
	assert.deepEqual(existing.implementationTextChanged, []);
	assert.deepEqual(existing.checkedPublicSignatureChanged, []);
	assert.deepEqual(existing.observedDirectTargetChanges, []);
	assert.deepEqual(existing.basePaths, []);
	assert.deepEqual(existing.headPaths, []);
	assert.deepEqual(existing.coverage.base, { functions: 4, knownDistinctEdges: 1, unresolvedCallSites: { parameter: 1 } });
	assert.deepEqual(existing.coverage.head, existing.coverage.base);
});

test('observed direct call-site multiplicity is opt-in and not a runtime invocation count', async t => {
	const helpers = helper(1);
	const beforeEntry = `import { calculate as chosen } from "./helper.virune"
fn calculate(value: Int) -> Int => value + 100
pub fn entry(value: Int) -> Int => chosen(value) + chosen(value) + calculate(value)
pub fn indirect(call: fn (Int) -> Int) -> Int => call(1) + call(2)
pub fn piped(value: Int) -> Int => (value |> chosen) + (value |> chosen())
`;
	const afterEntry = beforeEntry
		.replace('chosen(value) + chosen(value)', 'chosen(value)')
		.replace('call(1) + call(2)', 'call(1)')
		.replace('(value |> chosen) + (value |> chosen())', 'value |> chosen()');
	const before = await project(t, helpers, beforeEntry);
	const after = await project(t, helpers, afterEntry);
	const baseline = await compareExperimentalProjectReview(before, after);
	assert.deepEqual(baseline.observedDirectTargetChanges, []);
	assert.equal(baseline.coverage.base.knownDistinctEdges, baseline.coverage.head.knownDistinctEdges);
	const option = { includeObservedCallSiteCounts: true };
	const { experimentalObservedDirectCallSiteCountChanges: counts, ...existing } =
		await compareExperimentalProjectReview(before, after, option);
	assert.deepEqual(existing, baseline);
	assert.deepEqual(counts, [
		{ caller: 'src/main.virune#entry', target: 'src/helper.virune#calculate', before: 2, after: 1 },
		{ caller: 'src/main.virune#piped', target: 'src/helper.virune#calculate', before: 2, after: 1 },
	]);
	const reverse = await compareExperimentalProjectReview(after, before, option);
	assert.deepEqual(reverse.experimentalObservedDirectCallSiteCountChanges,
		counts.map(({ caller, target, before, after }) => ({ caller, target, before: after, after: before })));
	assert.deepEqual((await compareExperimentalProjectReview(before, before, option)).experimentalObservedDirectCallSiteCountChanges, []);
});

test('new and removed direct targets remain in set evidence rather than repeated count evidence', async t => {
	const helpers = helper(1) + helper(2).replace('calculate', 'alternate');
	const callers = `import { calculate as chosen } from "./helper.virune"
pub fn entry(value: Int) -> Int => chosen(value) + chosen(value)
`;
	const before = await project(t, helpers, callers);
	const after = await project(t, helpers, callers.replace('calculate as', 'alternate as'));
	const result = await compareExperimentalProjectReview(before, after, { includeObservedCallSiteCounts: true });
	assert.deepEqual(result.observedDirectTargetChanges, [{
		caller: 'src/main.virune#entry',
		removed: ['src/helper.virune#calculate'],
		added: ['src/helper.virune#alternate'],
	}]);
	assert.deepEqual(result.experimentalObservedDirectCallSiteCountChanges, []);
});

test('unresolved call-site changes reveal transfers hidden by aggregate coverage', async t => {
	const before = await project(t, helper(1), `
pub fn first(callback: fn (Int) -> Int) -> Int => callback(1)
pub fn second(callback: fn (Int) -> Int) -> Int => 0
`);
	const after = await project(t, helper(1), `
pub fn first(callback: fn (Int) -> Int) -> Int => 0
pub fn second(callback: fn (Int) -> Int) -> Int => callback(1)
`);
	const baseline = await compareExperimentalProjectReview(before, after);
	assert.deepEqual(baseline.coverage.base.unresolvedCallSites, { parameter: 1 });
	assert.deepEqual(baseline.coverage.base, baseline.coverage.head);
	const option = { includeUnresolvedCallSiteCounts: true };
	const { experimentalUnresolvedCallSiteCountChanges: counts, ...existing } =
		await compareExperimentalProjectReview(before, after, option);
	assert.deepEqual(existing, baseline);
	assert.deepEqual(counts, [
		{ caller: 'src/main.virune#first', kind: 'parameter', before: 1, after: 0 },
		{ caller: 'src/main.virune#second', kind: 'parameter', before: 0, after: 1 },
	]);
	const reverse = await compareExperimentalProjectReview(after, before, option);
	assert.deepEqual(reverse.experimentalUnresolvedCallSiteCountChanges,
		counts.map(({ caller, kind, before, after }) => ({ caller, kind, before: after, after: before })));
	assert.deepEqual((await compareExperimentalProjectReview(before, before, option)).experimentalUnresolvedCallSiteCountChanges, []);
});

test('unresolved observations distinguish absent callers from observed zero counts', async t => {
	const before = await project(t, helper(1), `
pub fn main() -> Int => 0
fn removed(callback: fn (Int) -> Int) -> Int => callback(1)
`);
	const after = await project(t, helper(1), `
pub fn main() -> Int => 0
fn added(callback: fn (Int) -> Int) -> Int => callback(1)
`);
	const result = await compareExperimentalProjectReview(before, after, { includeUnresolvedCallSiteCounts: true });
	assert.deepEqual(result.experimentalUnresolvedCallSiteCountChanges, [
		{ caller: 'src/main.virune#added', kind: 'parameter', before: null, after: 1 },
		{ caller: 'src/main.virune#removed', kind: 'parameter', before: 1, after: null },
	]);
	assert.deepEqual(result.added, ['src/main.virune#added']);
	assert.deepEqual(result.removed, ['src/main.virune#removed']);
});

test('project corpus observations distinguish matched, mismatched and missing facts', () => {
	assert.throws(() => scoreProjectReviewObservations({}, {}), /At least one recorded observation/);
	const checks = scoreProjectReviewObservations({ equal: [], wrong: [1], missing: [] }, { equal: [], wrong: [2] });
	assert.deepEqual(checks, [
		{ fact: 'equal', expected: [], observed: [], matches: true },
		{ fact: 'wrong', expected: [1], observed: [2], matches: false },
		{ fact: 'missing', expected: [], observed: null, matches: false },
	]);
});

test('unmatched project identity is rejected rather than scored', async t => {
	const root = await mkdtemp(join(tmpdir(), 'project-case-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await writeFile(join(root, 'virune.json'), '{}');
	await assert.rejects(measureProjectReviewCase('not-a-case', root, root), /Unknown or duplicate project review case/);
	await assert.rejects(measureProjectReviewCase('pr-1088-lexer-position-boundaries', root, root), /Project manifests differ/);
	// Pinned case manifest bytes, not the working project's current settings.
	const manifest = '{\n\t"languageVersion": "1.0",\n\t"platform": "node",\n\t"sourceDir": "src",\n\t"outDir": "dist",\n\t"entry": "src/main.virune",\n\t"target": "es2022",\n\t"sourceMap": true,\n\t"sourcesContent": true,\n\t"test": {\n\t\t"include": ["**/*.spec.virune"]\n\t}\n}\n';
	await writeFile(join(root, 'virune.json'), manifest);
	await mkdir(join(root, 'src'));
	await writeFile(join(root, 'src', 'main.virune'), 'pub fn main() -> Int => 0\n');
	await assert.rejects(measureProjectReviewCase('pr-1088-lexer-position-boundaries', root, root), /Checked source closure differs/);
	// The initial manifest checks must not attest a different manifest read
	// later by the analyzer. Change only the bytes in the local test project
	// immediately before the third read (the first compiler read).
	const manifestPath = await realpath(join(root, 'virune.json'));
	const originalOpen = fsPromises.open;
	let manifestReads = 0;
	const mockedOpen = t.mock.method(fsPromises, 'open', async (path, ...args) => {
		if (path === manifestPath && ++manifestReads === 3) {
			await writeFile(manifestPath, manifest.replace('"platform": "node"', '"platform": "browser"'));
		}
		return originalOpen(path, ...args);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(measureProjectReviewCase('pr-1088-lexer-position-boundaries', root, root), /Compiler-read project manifests differ/);
		assert.ok(manifestReads >= 3);
	} finally {
		mockedOpen.mock.restore();
		syncBuiltinESMExports();
	}
});


test('local compiled JS inventories are path-relative, ordered, and byte-sensitive', async t => {
	const roots = await Promise.all([mkdtemp(join(tmpdir(), 'local-build-a-')), mkdtemp(join(tmpdir(), 'local-build-b-'))]);
	t.after(() => Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))));
	for (const [index, root] of roots.entries()) {
		await mkdir(join(root, 'dist', 'nested'), { recursive: true });
		const sources = [['a.js', 'export const a = 1;'], ['nested/z.js', 'export const z = 2;']];
		for (const [path, text] of index === 0 ? sources : sources.reverse()) {
			await writeFile(join(root, 'dist', path), text);
		}
		await writeFile(join(root, 'dist', 'ignored.d.ts'), String(index));
	}
	const sha256 = value => createHash('sha256').update(value).digest('hex');
	const expected = sha256(JSON.stringify([
		['dist/a.js', sha256('export const a = 1;')],
		['dist/nested/z.js', sha256('export const z = 2;')],
	]));
	assert.equal(compiledJsTreeSha256(roots[0], 'dist'), expected);
	assert.equal(compiledJsTreeSha256(roots[1], 'dist'), expected);
	await writeFile(join(roots[1], 'dist', 'a.js'), 'export const a = 1; // changed bytes');
	assert.notEqual(compiledJsTreeSha256(roots[1], 'dist'), expected);
	await rm(join(roots[1], 'dist', 'a.js'));
	await rm(join(roots[1], 'dist', 'nested', 'z.js'));
	assert.throws(() => compiledJsTreeSha256(roots[1], 'dist'), /No build output/);
});

test('local project reads reject lexical and physical root escapes before reading bytes', async t => {
	const parent = await mkdtemp(join(tmpdir(), 'project-read-boundary-'));
	t.after(() => rm(parent, { recursive: true, force: true }));
	const root = join(parent, 'project');
	const sibling = join(parent, 'project-other');
	await mkdir(root);
	await mkdir(sibling);
	await writeFile(join(root, 'source.virune'), 'local');
	await writeFile(join(sibling, 'source.virune'), 'outside');
	const read = await createLocalProjectReader(root);
	assert.equal((await read(join(root, 'source.virune'))).toString(), 'local');
	await assert.rejects(read(join(sibling, 'source.virune')), /outside the local root/);
	await symlink(sibling, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(read(join(root, 'linked', 'source.virune')), /resolves outside the local root/);
	await assert.rejects(read(root), /not a regular file/);
	await symlink(root, join(parent, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
	const alias = await createLocalProjectReader(join(parent, 'alias'));
	assert.equal((await alias(join(parent, 'alias', 'source.virune'))).toString(), 'local');
	// Some filesystems allow a case-only sibling. Others resolve the spelling
	// to the same physical directory, in which case there is no escape fixture.
	const caseSibling = join(parent, 'Project');
	await mkdir(caseSibling, { recursive: true });
	const rootStat = await stat(root, { bigint: true });
	const siblingStat = await stat(caseSibling, { bigint: true });
	if (rootStat.dev !== siblingStat.dev || rootStat.ino !== siblingStat.ino) {
		await writeFile(join(caseSibling, 'outside.virune'), 'case-only sibling');
		await symlink(caseSibling, join(root, 'case-link'), process.platform === 'win32' ? 'junction' : 'dir');
		await assert.rejects(read(join(root, 'case-link', 'outside.virune')), /resolves outside the local root/);
	}
});

test('project reader rejects a POSIX FIFO without waiting for a writer', { skip: process.platform === 'win32' }, async t => {
	const root = await mkdtemp(join(tmpdir(), 'project-read-fifo-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const fifo = join(root, 'source.virune');
	execFileSync('mkfifo', [fifo]);
	// Run in a bounded subprocess so a blocking-open regression fails instead
	// of leaving the test worker waiting forever on the FIFO.
	const readerUrl = new URL('./semantic-local-project-reader.mjs', import.meta.url).href;
	execFileSync(process.execPath, ['--input-type=module', '-e', `
		import assert from 'node:assert/strict';
		import { createLocalProjectReader } from ${JSON.stringify(readerUrl)};
		const [root, fifo] = process.argv.slice(1);
		const read = await createLocalProjectReader(root);
		await assert.rejects(read(fifo), /not a regular file/);
	`, root, fifo], { timeout: 5000 });
});

test('a source directory link outside the checked project produces no report', async t => {
	const outside = await mkdtemp(join(tmpdir(), 'project-outside-source-'));
	t.after(() => rm(outside, { recursive: true, force: true }));
	await writeFile(join(outside, 'external.virune'), 'pub fn imported() -> Int => 7\n');
	const base = await project(t, helper(1), 'pub fn main() -> Int => 0\n');
	const head = await project(t, helper(1), 'import { imported } from "./linked/external.virune"\npub fn main() -> Int => imported()\n');
	await symlink(outside, join(head, 'src', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(compareExperimentalProjectReview(base, head, { includeCheckedSourceClosure: true }), /Invalid project.*resolves outside the local root/);
});

test('corpus runner rejects a manifest link outside the local project even when its bytes match', async t => {
	const parent = await mkdtemp(join(tmpdir(), 'project-manifest-boundary-'));
	t.after(() => rm(parent, { recursive: true, force: true }));
	const outside = join(parent, 'outside');
	const root = join(parent, 'project');
	await mkdir(outside);
	await mkdir(root);
	const manifest = '{\n\t"languageVersion": "1.0",\n\t"platform": "node",\n\t"sourceDir": "src",\n\t"outDir": "dist",\n\t"entry": "src/main.virune",\n\t"target": "es2022",\n\t"sourceMap": true,\n\t"sourcesContent": true,\n\t"test": {\n\t\t"include": ["**/*.spec.virune"]\n\t}\n}\n';
	await writeFile(join(outside, 'virune.json'), manifest);
	await symlink(join(outside, 'virune.json'), join(root, 'virune.json'), 'file');
	await assert.rejects(measureProjectReviewCase('pr-1088-lexer-position-boundaries', root, root), /resolves outside the local root/);
});


test('linked package metadata cannot introduce a source outside the local project', async t => {
	const outside = await mkdtemp(join(tmpdir(), 'project-outside-package-'));
	t.after(() => rm(outside, { recursive: true, force: true }));
	await writeFile(join(outside, 'package.json'), JSON.stringify({ name: 'outside-pkg', virune: './module.virune' }));
	await writeFile(join(outside, 'module.virune'), 'pub fn imported() -> Int => 7\n');
	const entry = 'import { imported } from "outside-pkg"\npub fn main() -> Int => imported()\n';
	const base = await project(t, helper(1), entry);
	const head = await project(t, helper(1), entry);
	await mkdir(join(base, 'node_modules', 'outside-pkg'), { recursive: true });
	await writeFile(join(base, 'node_modules', 'outside-pkg', 'package.json'), JSON.stringify({ name: 'outside-pkg', virune: './module.virune' }));
	await writeFile(join(base, 'node_modules', 'outside-pkg', 'module.virune'), 'pub fn imported() -> Int => 7\n');
	await mkdir(join(head, 'node_modules'));
	await symlink(outside, join(head, 'node_modules', 'outside-pkg'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.deepEqual((await compareExperimentalProjectReview(base, base)).publicFunctionMembershipChanged, []);
	await assert.rejects(compareExperimentalProjectReview(base, head), /Invalid project.*L4003/);
});
