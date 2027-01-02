import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../src/compiler.js';
import { parseSource } from '../src/project/project.js';
import { ViruneParser } from '../src/syntax/parser.js';
import { lex } from '../src/syntax/tokens.js';

test('project parser reports EOF at the real end of the source', () => {
	for (const text of [
		'pub fn main() -> Int {\n    return 42',
		'pub fn main() -> Int {\n    return 42\n',
		'//! 日本語😀\nfn main() -> Int {\n    return 42\r\n',
	]) {
		const source = { path: 'src/main.virune', id: 1, text };
		const single = compileSource(source, { emit: false }).diagnostics;
		const project = parseSource(source).diagnostics;
		assert.deepEqual(project, single);
		const endOfFile = project.find(item => item.code === 'L0002' && item.message.includes('end of file'));
		assert(endOfFile);
		const lines = text.split('\n');
		assert.deepEqual(endOfFile.span.start, {
			offset: text.length, line: lines.length, column: lines.at(-1)!.length + 1,
		});
		assert.deepEqual(endOfFile.span.start, endOfFile.span.end);
	}
});

test('project parser preserves the existing span and message of a concrete token', () => {
	const text = 'pub fn main( -> Int {\n';
	const source = { path: 'src/main.virune', id: 1, text };
	const project = parseSource(source).diagnostics;
	const arrow = project.find(item => item.message === 'Expected RParen, received ->');
	assert(arrow);
	assert.deepEqual(arrow.span, {
		fileId: source.id,
		start: { offset: 13, line: 1, column: 14 },
		end: { offset: 14, line: 1, column: 15 },
	});
	assert.equal(project.length, 2);
	assert.deepEqual(project[1]?.span.start, { offset: text.length, line: 2, column: 1 });
});

test('expression spans and node order survive empty precedence levels between operators', () => {
	const text = '// 🎲\r\nfn f() -> Int => 10 - 2 * 3 + 4 |> convert\r\n';
	const parsed = parseSource({ id: 1, path: 'src/main.virune', text });
	assert.deepEqual(parsed.diagnostics, []);
	const fn = parsed.ast?.declarations[0];
	assert.ok(fn?.kind === 'FunctionDeclaration');
	const pipeline = fn.body;
	assert.ok(pipeline.kind === 'PipelineExpression');
	const sum = pipeline.left;
	assert.ok(sum.kind === 'BinaryExpression' && sum.operator === '+');
	const difference = sum.left;
	assert.ok(difference.kind === 'BinaryExpression' && difference.operator === '-');
	const product = difference.right;
	assert.ok(product.kind === 'BinaryExpression' && product.operator === '*');
	// The fold visits all operands at one precedence level before allocating its operators.
	const order = [difference.left, product.left, product.right, product, sum.right, difference, sum, pipeline.right, pipeline];
	const ids = order.map(node => node.id);
	assert.deepEqual(ids, [...new Set(ids)].sort((a, b) => a - b));
	assert.deepEqual(order.map(({ span }) => text.slice(span.start.offset, span.end.offset + 1)), [
		'10', '2', '3', '2 * 3', '4', '10 - 2 * 3', '10 - 2 * 3 + 4', 'convert', '10 - 2 * 3 + 4 |> convert',
	]);
});

test('control blocks follow uppercase values without turning them into records', () => {
	const lines = [
		'// 🌤',
		'enum Mode derives Eq { On, Off }',
		'pub fn main() -> Int {',
		'\tlet mode = On',
		'\tlet Active = true',
		'\tlet Items = [1, 2]',
		'\tif mode == On {',
		'\t\tif Active {} else {}',
		'\t}',
		'\twhile !Active {',
		'\t\tbreak',
		'\t}',
		'\tfor item in Items {',
		'\t\tdiscard item',
		'\t}',
		'\treturn match Active {',
		'\t\ttrue => 42',
		'\t\tfalse => 0',
		'\t}',
		'}',
		'',
	];
	for (const eol of ['\n', '\r\n']) {
		const source = { id: 1, path: 'src/main.virune', text: lines.join(eol) };
		const parsed = parseSource(source);
		assert.deepEqual(parsed.diagnostics, []);
		const fn = parsed.ast?.declarations[1];
		assert.ok(fn?.kind === 'FunctionDeclaration' && fn.body.kind === 'BlockStatement');
		const branch = fn.body.statements[3];
		assert.ok(branch?.kind === 'IfStatement' && branch.condition.kind === 'BinaryExpression');
		const value = branch.condition.right;
		assert.ok(value.kind === 'IdentifierExpression');
		assert.equal(source.text.slice(value.span.start.offset, value.span.end.offset + 1), 'On');
		assert.deepEqual(compileSource(source).diagnostics, []);
	}
});

test('a contextual aggregate can start a statement immediately after a control block', () => {
	for (const control of ['if Ready', 'while Ready', 'for item in Items']) {
		for (const object of ['{ n: 42 }', '{\n return: 42, child: Empty {},\n }', '{}']) {
			const text = 'fn run() -> Unit {\n ' + control + ' {} ' + object + ' |> increment()\n}\n';
			const parsed = parseSource({ id: 1, path: 'src/main.virune', text });
			assert.deepEqual(parsed.diagnostics, [], text);
			const fn = parsed.ast?.declarations[0];
			assert.ok(fn?.kind === 'FunctionDeclaration' && fn.body.kind === 'BlockStatement');
			const [branch, call] = fn.body.statements;
			assert.ok(branch?.kind === 'IfStatement' || branch?.kind === 'WhileStatement' || branch?.kind === 'ForStatement');
			assert.equal((branch.kind === 'ForStatement' ? branch.iterable : branch.condition).kind, 'IdentifierExpression');
			assert.ok(call?.kind === 'ExpressionStatement' && call.expression.kind === 'PipelineExpression');
			assert.equal(call.expression.left.kind, 'ContextualAggregateExpression');
		}
	}
});

test('an empty record before a real block stays in the condition', () => {
	for (const block of ['{ return 1\n }', '{} { n: 42 } |> increment()\n', '{} (f)()\n']) {
		const text = 'fn run() -> Int {\n if item == Empty {} ' + block + '\n return 0\n}\n';
		const parsed = parseSource({ id: 1, path: 'src/main.virune', text });
		assert.deepEqual(parsed.diagnostics, [], text);
		const fn = parsed.ast?.declarations[0];
		assert.ok(fn?.kind === 'FunctionDeclaration' && fn.body.kind === 'BlockStatement');
		const branch = fn.body.statements[0];
		assert.ok(branch?.kind === 'IfStatement' && branch.condition.kind === 'BinaryExpression');
		assert.equal(branch.condition.right.kind, 'RecordExpression');
	}
});

test('a block lambda in a condition has its own assignment targets', () => {
	const text = 'fn run() -> Unit {\n if fn() -> Bool { E{}[x] = v\n return true\n }() {}\n}\n';
	const parsed = parseSource({ id: 1, path: 'src/main.virune', text });
	assert.deepEqual(parsed.diagnostics, []);
	const fn = parsed.ast?.declarations[0];
	assert.ok(fn?.kind === 'FunctionDeclaration' && fn.body.kind === 'BlockStatement');
	const branch = fn.body.statements[0];
	assert.ok(branch?.kind === 'IfStatement' && branch.condition.kind === 'CallExpression');
	const lambda = branch.condition.callee;
	assert.ok(lambda.kind === 'LambdaExpression' && lambda.body.kind === 'BlockStatement');
	const target = lambda.body.statements[0];
	assert.ok(target?.kind === 'IndexAssignmentStatement' && target.target.kind === 'RecordExpression');
});

test('a view expression child following an empty control block stays a sibling', () => {
	for (const control of ['if Ready', 'for item in items by Key']) {
		for (const child of ['user.name', 'if flag then Empty {} else Empty {}']) {
			const text = 'component Card() uses JavaScript {\n return view {\n '
				+ control + ' {} { ' + child + ' }\n }\n}\n';
			const parsed = parseSource({ id: 1, path: 'src/main.virune', text });
			assert.deepEqual(parsed.diagnostics, [], control);
			const component = parsed.ast?.declarations[0];
			assert.ok(component?.kind === 'ComponentDeclaration');
			const result = component.body.statements[0];
			assert.ok(result?.kind === 'ReturnStatement' && result.value?.kind === 'ViewExpression');
			assert.equal(result.value.body.children.length, 2);
			assert.equal(result.value.body.children[1]?.kind, 'ViewExpressionChild');
		}
	}
});

test('an expression after an empty block can contain a match of its own', () => {
	const text = 'fn f() -> Int {\n if Ready {} -match s { A => 1, B => 2 }\n return 42\n}\n';
	const parsed = parseSource({ id: 1, path: 'src/main.virune', text });
	assert.deepEqual(parsed.diagnostics, []);
	const fn = parsed.ast?.declarations[0];
	assert.ok(fn?.kind === 'FunctionDeclaration' && fn.body.kind === 'BlockStatement');
	assert.deepEqual(fn.body.statements.map(s => s.kind), ['IfStatement', 'ExpressionStatement', 'ReturnStatement']);
});

test('empty record lookahead reuses nested view decisions and stops at the next possible block', () => {
	class CountingParser extends ViruneParser {
		reads = 0;
		protected override LA(offset: number) {
			this.reads++;
			return super.LA(offset);
		}
	}
	const parser = new CountingParser();
	const reads = (text: string) => {
		const tokens = lex(text);
		assert.deepEqual(tokens.errors, []);
		parser.input = [...tokens.tokens];
		parser.reads = 0;
		parser.module();
		assert.deepEqual(parser.errors, []);
		return parser.reads;
	};
	const nested = (n: number) => 'component Card() uses JavaScript {\n return '
		+ 'view {\n if Ready {} { '.repeat(n) + 'title' + ' }\n }'.repeat(n) + '\n}\n';
	const chain = (n: number) => 'fn f() -> Int {\n if ' + Array<string>(n).fill('Empty {}(x).ready').join(' && ') + ' {}\n return 1\n}\n';
	assert.ok(reads(nested(10)) < 6 * reads(nested(5)));
	assert.ok(reads(chain(128)) < 8 * reads(chain(32)));
});

test('record fields and nested expressions keep their own braces before a block', () => {
	for (const statement of [
		'if x == Unit { return 1\n}',
		'if x == Box { n: 1 } {}',
		'if x == Box { n } {}',
		'if x == Box { by } {}',
		'if x == Box { children: 1 } {}',
		'return match Box { by: 2 } { Box { by } => by }',
		'return view { if Empty {} { by() {} } }',
		'if x == Box<Int> { n } {}',
		'if Empty {} == Empty {} {}',
		'if Empty {}.ready {}',
		'if Empty {}(value) == Flag {}',
		'if (fn() => Empty {})().ready {}',
		'if read(Empty {}) && Active {}',
		'if if useA then A else B {}',
		'if Active {} if Ready {}',
		'if Ready { work()\n}',
		'if Ready { n = 1\n}',
		'if Ready { // comment\n\tn\n}',
		'return match Status { On => 42, Off => 0 }',
		'return match None { Some(x) => x, None => 0 }',
		'return match Empty {} { _ => 0 }',
		'return view { if Active {} for item in Items by Key {} }',
	]) {
		const text = 'fn f() -> Int {\n\t' + statement + '\n}\n';
		assert.deepEqual(parseSource({ id: 1, path: 'src/main.virune', text }).diagnostics, [], statement);
	}
});
