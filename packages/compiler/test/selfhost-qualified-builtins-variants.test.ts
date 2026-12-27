import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProject } from '../src/project/project.js';
import { snapshotProjectBuild } from '../src/selfhost/bootstrap-artifact-snapshot.js';
import {
	loadBootstrapCompilerCandidate,
	materializeBootstrapCompilerCandidate,
} from '../src/selfhost/bootstrap-execution-probe.js';
import { kernelInputFromProjectBuild } from '../src/selfhost/bootstrap-stage-runner.js';
import { compileWithLegacyKernel } from '../src/selfhost/legacy-adapter.js';
import { compileWithProjectCompilerBoundary } from '../src/selfhost/project-compiler-adapter.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const mvpRoot = join(repositoryRoot, 'selfhost', 'mvp');
const temporaryRoot = join(repositoryRoot, '.test-tmp');
const snapshotOptions = {
	stage: 'stage0' as const,
	compilerVersion: '1.0.0',
	runtimeAbi: '1',
	interopAbi: '1',
	seedSha256: '8'.repeat(64),
};

test('generated compiler resolves required qualified builtins and enum variants', async () => {
	await mkdir(temporaryRoot, { recursive: true });
	const build = await buildProject(mvpRoot, { write: false });
	const errors = build.diagnostics.filter(item => item.severity === 'error');
	assert.deepEqual(errors.map(item => `${item.code}:${item.message}`), []);
	const artifact = snapshotProjectBuild(build, snapshotOptions);
	const root = await materializeBootstrapCompilerCandidate(artifact, temporaryRoot);
	try {
		const module = await loadBootstrapCompilerCandidate(root, 'dist/main.js');
		const input = kernelInputFromProjectBuild(build);
		// Both token enums export variants such as EndOfFile. Keep their
		// namespaces separate and resolve the actual bootstrap declarations.
		const model = input.sources.find(source => source.path === 'src/model.virune');
		const frontendModel = input.sources.find(source => source.path === 'src/frontend-model.virune');
		assert.ok(model && frontendModel);
		const frontend = {
			...input,
			entryPath: 'src/main.virune',
			sources: [frontendModel, {
				path: 'src/main.virune',
				text: [
					'import { FrontendTokenKind, FrontendCommentKind } from "./frontend-model.virune"',
					'pub fn commentKind() -> FrontendCommentKind {',
					'\treturn FrontendCommentKind.Ordinary',
					'}',
					'',
					'pub fn frontendTokenKind() -> FrontendTokenKind {',
					'\treturn FrontendTokenKind.EndOfFile',
					'}',
					'',
				].join('\n'),
			}],
		};
		const builtins = {
			...input,
			entryPath: 'src/main.virune',
			sources: [model, {
				path: 'src/main.virune',
				text: [
					'import { MvpStatement, MvpHirStatement, MvpType, MvpSpan, MvpModule, MvpFunction, MvpTokenKind, MvpListElementType, MvpExpression } from "./model.virune"',
					'pub fn listResult() -> Int {',
					'\tlet values: List<Int> = [1, 2]',
					'\tlet expanded = List.append(values, 3)',
					'\tlet selected = match List.get(expanded, 0) {',
					'\t\tSome(value) => value',
					'\t\tNone => 0',
					'\t}',
					'\treturn selected + List.length(expanded) + String.length("x")',
					'}',
					'',
					'pub fn stringResult(value: String) -> Int {',
					'\tlet sliced = String.slice(value, 0, None)',
					'\tlet points = String.codePoints(sliced)',
					'\treturn String.length(sliced) + List.length(points)',
					'}',
					'',
					'pub fn remainingBuiltins(value: String, values: List<String>) -> Bool {',
					'\tlet combined = List.concat(values, ["z"])',
					'\tlet joined = String.join(combined, ",")',
					'\tlet tail = List.last(values)',
					'\tlet formatted = Debug.format(List.length(values))',
					'\treturn List.isEmpty(values) || List.isNotEmpty(combined) || String.contains(joined, value) || String.startsWith(joined, value) || match tail { Some(item) => String.contains(formatted, item), None => false }',
					'}',
					'',
					'pub fn impossible() -> Int {',
					'\treturn panic("boom")',
					'}',
					'',
					'pub fn statementValue(spanValue: MvpSpan) -> MvpStatement {',
					'\treturn MvpStatement.LetValue("value", false, Some(MvpType.IntType), 0, spanValue)',
					'}',
					'',
					'pub fn hirStatementValue(spanValue: MvpSpan) -> MvpHirStatement {',
					'\treturn MvpHirStatement.HirLet("value", false, MvpType.IntType, 0, spanValue)',
					'}',
					'',
					'pub fn functionCount(moduleValue: MvpModule) -> Int {',
					'\treturn List.length(moduleValue.functions)',
					'}',
					'',
					'pub fn firstFunction(moduleValue: MvpModule) -> MvpFunction? {',
					'\treturn List.get(moduleValue.functions, 0)',
					'}',
					'',
					'pub fn tokenKind() -> MvpTokenKind {',
					'\treturn MvpTokenKind.EndOfFile',
					'}',
					'',
					'pub fn typeValue() -> MvpType {',
					'\treturn MvpType.ListType(MvpListElementType.IntElement)',
					'}',
					'',
					'pub fn contextualExpression(spanValue: MvpSpan, flag: Bool) -> MvpExpression {',
					'\treturn MvpExpression {',
					'\t\tkind: "contextual",',
					'\t\ttext: "",',
					'\t\tliteralType: if flag then Some(MvpType.IntType) else None,',
					'\t\tchildren: if flag then [] else [0],',
					'\t\tspan: spanValue,',
					'\t}',
					'}',
					'',
					'pub fn statementIfPayloadSize(value: MvpStatement) -> Int {',
					'\treturn match value {',
					'\t\tIfValue(_, consequentIds, alternateIds, _) => List.length(consequentIds) + List.length(alternateIds)',
					'\t\t_ => 0',
					'\t}',
					'}',
					'',
					'pub fn hirIfPayloadSize(value: MvpHirStatement) -> Int {',
					'\treturn match value {',
					'\t\tHirIf(_, consequentIds, alternateIds, _) => List.length(consequentIds) + List.length(alternateIds)',
					'\t\t_ => 0',
					'\t}',
					'}',
					'',
				].join('\n'),
			}],
		};
		for (const request of [frontend, builtins]) {
			const stable = await compileWithLegacyKernel(request);
			assert.equal(stable.accepted, true, JSON.stringify(stable.diagnostics));
			const accepted = compileWithProjectCompilerBoundary(module, request);
			assert.equal(accepted.accepted, true, JSON.stringify(accepted.diagnostics, null, 2));
			assert.deepEqual(accepted.diagnostics, []);
		}

		const invalidField = compileWithProjectCompilerBoundary(module, {
			...input,
			entryPath: 'src/main.virune',
			sources: [model, {
				path: 'src/main.virune',
				text: [
					'import { MvpExpression, MvpSpan } from "./model.virune"',
					'pub fn invalidField(spanValue: MvpSpan) -> MvpExpression {',
					'\treturn MvpExpression {',
					'\t\tkind: "invalid",',
					'\t\ttext: "",',
					'\t\tliteralType: None,',
					'\t\tchildren: ["wrong"],',
					'\t\tspan: spanValue,',
					'\t}',
					'}',
					'',
				].join('\n'),
			}],
		});
		assert.equal(invalidField.accepted, false);
		assert.ok(invalidField.diagnostics.some(item => item.code === 'L2043'));


		const rejected = compileWithProjectCompilerBoundary(module, {
			...input,
			entryPath: 'src/main.virune',
			sources: [{
				path: 'src/main.virune',
				text: 'pub fn invalid() -> Int {\n\treturn missing\n}\n',
			}],
		});
		assert.equal(rejected.accepted, false);
		assert.ok(rejected.diagnostics.some(item => item.code === 'L1010' && item.message.includes('missing')));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
