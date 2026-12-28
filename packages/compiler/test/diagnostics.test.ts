import assert from 'node:assert/strict';
import test from 'node:test';
import { presentDiagnostics } from '../src/diagnostics/guidance.js';
import { DiagnosticBag } from '../src/diagnostics/diagnostic.js';
import { compileSource, DIAGNOSTIC_SCHEMA_VERSION, DIAGNOSTIC_SOURCE, diagnosticCategory, diagnosticCategoryDescription, diagnosticsToDocument, explainDiagnosticCode, isDiagnosticCode, qualifyDiagnosticCode, renderDiagnostic } from '../src/public-api.js';
import type { Diagnostic, SourceFile } from '../src/public-api.js';

const primary: SourceFile = { id: 1, path: 'src/main.virune', text: 'fn main() -> String {\n\treturn 1\n}\n' };
const related: SourceFile = { id: 2, path: 'src/types.virune', text: 'type Name = String\n' };

const span = {
	fileId: primary.id,
	start: { offset: 23, line: 2, column: 9 },
	end: { offset: 24, line: 2, column: 10 },
};

test('stable diagnostic codes use the virune namespace and documented ranges', () => {
	assert.equal(isDiagnosticCode('L2043'), true);
	assert.equal(isDiagnosticCode('LTEST'), false);
	assert.equal(diagnosticCategory('L0002'), 'syntax');
	assert.equal(diagnosticCategory('L2043'), 'type-system');
	assert.equal(diagnosticCategory('L4201'), 'module');
	assert.equal(diagnosticCategory('L9001'), 'internal');
	assert.equal(qualifyDiagnosticCode('L2043'), 'virune/L2043');
	assert.match(explainDiagnosticCode('L2043') ?? '', /incompatible type/u);
});

test('structured diagnostics normalize related locations, help, fix IDs, and causes', () => {
	const diagnostic: Diagnostic = {
		code: 'L2043',
		severity: 'error',
		message: 'Expected String but received Int',
		span,
		related: [{
			message: 'The return type is declared here',
			span: {
				fileId: related.id,
				start: { offset: 12, line: 1, column: 13 },
				end: { offset: 18, line: 1, column: 19 },
			},
		}],
		help: 'Return a String or change the declared return type.',
		fixes: [{ id: 'change-return-value', title: 'Return a String', kind: 'replace', text: '"1"' }],
		cause: { kind: 'internal', name: 'TypeMismatch', message: 'Types were not assignable.' },
	};
	const document = diagnosticsToDocument([diagnostic], new Map([[primary.id, primary], [related.id, related]]));
	assert.equal(document.schemaVersion, DIAGNOSTIC_SCHEMA_VERSION);
	assert.equal(document.diagnostics.length, 1);
	assert.deepEqual(document.diagnostics[0], {
		source: DIAGNOSTIC_SOURCE,
		code: 'L2043',
		qualifiedCode: 'virune/L2043',
		category: 'type-system',
		severity: 'error',
		message: 'Expected String but received Int',
		file: 'src/main.virune',
		range: { start: { line: 2, column: 9 }, end: { line: 2, column: 10 } },
		related: [{
			message: 'The return type is declared here',
			file: 'src/types.virune',
			range: { start: { line: 1, column: 13 }, end: { line: 1, column: 19 } },
		}],
		help: 'Return a String or change the declared return type.',
		fixIds: ['change-return-value'],
		cause: { kind: 'internal', name: 'TypeMismatch', message: 'Types were not assignable.' },
	});
});

test('fixes without explicit IDs receive deterministic qualified IDs', () => {
	const diagnostic: Diagnostic = {
		code: 'L2043',
		severity: 'hint',
		message: 'A fix is available',
		span,
		fixes: [{ title: 'Apply fix', kind: 'replace', text: '"1"' }],
	};
	const document = diagnosticsToDocument([diagnostic], new Map([[primary.id, primary]]));
	assert.deepEqual(document.diagnostics[0]?.fixIds, ['virune/L2043/fix-1']);
});

test('a multiline call diagnostic keeps the end column on the closing parenthesis line', () => {
	const text = 'fn id(x: Int) -> Int {\n\treturn x\n}\n\npub fn main() -> Int {\n\treturn id(\n\t)\n}\n';
	const source = { ...primary, text };
	const { diagnostics } = compileSource(source, { emit: false });
	assert.deepEqual(diagnostics.map(item => item.code), ['L2013']);
	assert.deepEqual(diagnostics[0]?.span.end, { offset: text.lastIndexOf(')'), line: 7, column: 3 });
});

test('diagnostic columns are ordered only within the same normalized line', () => {
	for (const [line, column, expectedLine, expectedColumn] of [
		[3, 2, 3, 2], [3, 0, 3, 1], [3, Number.NaN, 3, 1],
		[2, 2, 2, 9], [1, 2, 2, 9], [Number.NaN, 2, 2, 9],
	] as const) {
		const bag = new DiagnosticBag();
		bag.error('L2013', 'test', { ...span, end: { offset: 24, line, column } });
		assert.deepEqual(bag.items[0]?.span.end, { offset: 24, line: expectedLine, column: expectedColumn });
	}
});

test('high-frequency safety diagnostics provide actionable help without changing their stable identity', () => {
	const effectSource: SourceFile = {
		id: 3,
		path: 'effect.virune',
		text: 'fn writeMessage(message: String) -> Unit {\n\tConsole.print(message)\n\treturn Unit\n}\n',
	};
	const effect = compileSource(effectSource, { emit: false }).diagnostics.find(item => item.code === 'L2076');
	assert.ok(effect);
	assert.equal(effect.severity, 'error');
	assert.match(effect.help ?? '', /uses clause/u);
	assert.equal(effect.fixes, undefined);

	const mustUseSource: SourceFile = {
		id: 4,
		path: 'must-use.virune',
		text: 'fn loadValue() -> Result<Int, String> {\n\treturn Ok(1)\n}\n\nfn main() -> Unit {\n\tloadValue()\n\treturn Unit\n}\n',
	};
	const mustUse = compileSource(mustUseSource, { emit: false }).diagnostics.find(item => item.code === 'L2097');
	assert.ok(mustUse);
	assert.equal(mustUse.severity, 'error');
	assert.match(mustUse.help ?? '', /discard <expression>/u);
	assert.deepEqual(mustUse.fixes, [{
		id: 'discard-must-use-value',
		title: 'Discard this value explicitly',
		kind: 'insert',
		span: mustUse.span,
		text: 'discard ',
	}]);
	assert.match(renderDiagnostic(mustUse, mustUseSource), /help: .*discard <expression>/u);
	const document = diagnosticsToDocument([mustUse], new Map([[mustUseSource.id, mustUseSource]]));
	assert.equal(document.diagnostics[0]?.help, mustUse.help);
	assert.deepEqual(document.diagnostics[0]?.fixIds, ['discard-must-use-value']);

	const openEffectSource: SourceFile = {
		id: 5,
		path: 'open-effect.virune',
		text: 'record Action {\n\trun: fn() -> Unit uses *\n}\n',
	};
	const openEffect = compileSource(openEffectSource, { emit: false }).diagnostics.find(item => item.code === 'L2113');
	assert.ok(openEffect);
	assert.equal(openEffect.severity, 'error');
	assert.match(openEffect.help ?? '', /non-escaping/u);
	assert.equal(openEffect.fixes, undefined);
});

test('unsafe FFI, platform, and JavaScript interop diagnostics expose correction choices without speculative fixes', () => {
	const codes = ['L4006', 'L4007', 'L4008', 'L4009', 'L4204', 'L4212', 'L4213'] as const;
	const bag = new DiagnosticBag();
	for (const code of codes) bag.error(code, 'test diagnostic', span);
	assert.equal(bag.items.length, codes.length);
	const shown = presentDiagnostics(bag.items);
	for (const diagnostic of shown) {
		assert.ok(diagnostic.help?.length);
		assert.equal(diagnostic.fixes, undefined);
		const category = diagnosticCategory(diagnostic.code);
		assert.ok(category);
		assert.notEqual(explainDiagnosticCode(diagnostic.code), diagnosticCategoryDescription(category));
	}
	assert.match(shown.find(item => item.code === 'L4007')?.help ?? '', /unsafe module/u);
	assert.match(shown.find(item => item.code === 'L4008')?.help ?? '', /src\/ffi\//u);
	assert.match(shown.find(item => item.code === 'L4204')?.help ?? '', /Unknown.*unsafe extern js/u);
});

test('platform advice belongs to the failing builtin, not every diagnostic with the same code', () => {
	for (const [code, body, platform] of [
		['L4010', 'Path.join(["a", "b"])', 'node'],
		['L4011', 'Storage.get("key")', 'browser'],
	] as const) {
		const text = `fn run() -> Unit uses Storage {\n	discard ${body}\n	return Unit\n}\n`;
		const result = compileSource({ ...primary, text }, { platform: 'neutral', emit: false });
		const diagnostic = result.diagnostics.find(item => item.code === code);
		assert.ok(diagnostic);
		assert.ok(diagnostic.help?.includes(`the ${platform} platform`));
		assert.equal(diagnostic.fixes, undefined);
		const bag = new DiagnosticBag();
		bag.error(code, 'Signature visibility mismatch', span);
		assert.equal(presentDiagnostics(bag.items)[0]?.help, undefined);
	}
});

test('explicit producer help and fixes are not replaced by catalog guidance', () => {
	const bag = new DiagnosticBag();
	bag.error('L2097', 'Source-specific', span, { help: 'Source-specific guidance', fixes: [] });
	assert.equal(presentDiagnostics(bag.items)[0]?.help, 'Source-specific guidance');
	assert.deepEqual(presentDiagnostics(bag.items)[0]?.fixes, []);
	assert.deepEqual(bag.items[0]?.fixes, []);
});
