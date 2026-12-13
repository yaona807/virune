import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildProject } from '../packages/compiler/dist/src/project/project.js';
import { compareExperimentalProjectReview } from './probe-project-semantic-review.mjs';

async function project(context, helperText, mainText) {
	const root = await mkdtemp(join(tmpdir(), 'virune-project-review-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, 'src'));
	await writeFile(join(root, 'virune.json'), JSON.stringify({
		languageVersion: '1.0', platform: 'node', sourceDir: 'src', outDir: 'dist', entry: 'src/main.virune',
		target: 'es2022', sourceMap: false, sourcesContent: false,
	}));
	await writeFile(join(root, 'src', 'helper.virune'), helperText);
	await writeFile(join(root, 'src', 'main.virune'), mainText);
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
