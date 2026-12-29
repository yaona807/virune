import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../src/compiler.js';
import { checkModule, parseSource, type RecordExpression } from '../src/experimental-api.js';
import { evaluatePureFunction } from '../src/reference/evaluator.js';
import { lowerToHir } from '../src/hir/lower.js';
import { EffectRegistry } from '../src/checker/effect-registry.js';
import { TypeArena } from '../src/types/types.js';
import { compileSource as compilePublicSource, type Diagnostic } from '../src/public-api.js';

const source = (text: string) => ({ id: 1, path: 'test.virune', text });

test('typed HIR records resolved types, symbols, and MIR control flow', () => {
	const result = compileSource(source('fn classify(value: Int) -> String {\n\tif value > 0 {\n\t\treturn "positive"\n\t}\n\treturn "other"\n}\n'), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
	const hir = lowerToHir(result.ast!, result.semantic!);
	assert.ok(hir.nodeTypes.size > 0);
	assert.ok(hir.symbolReferences.size > 0);
	assert.equal(hir.mirFunctions.length, 1);
	assert.ok(hir.mirFunctions[0]!.blocks.some(block => block.terminator.kind === 'branch'));
});

test('list literal diagnostics include both brackets and all items', () => {
	for (const [literal, code] of [['[]', 'L2030'], ['[1]', 'L2043'], ['[1, 2]', 'L2043']] as const) {
		const text = 'fn take(value: String) -> String => value\nfn wrong() -> String => take(' + literal + ')\n';
		const result = compileSource(source(text), { emit: false });
		const diagnostic = result.diagnostics.find(item => item.code === code);
		assert.ok(diagnostic, JSON.stringify(result.diagnostics));
		const start = text.indexOf(literal);
		assert.deepEqual(diagnostic.span.start, { offset: start, line: 2, column: start - text.indexOf('fn wrong') + 1 });
		assert.deepEqual(diagnostic.span.end, { offset: start + literal.length - 1, line: 2, column: start - text.indexOf('fn wrong') + literal.length + 1 });
	}
});

test('a record argument of the wrong type highlights the complete constructor', () => {
	for (const [declaration, literal] of [
		['record Token { value: Int }', 'Token { value: 42 }'],
		['record Box<T> { value: T }', 'Box<Int> { value: 42 }'],
	] as const) {
		const text = [declaration, 'fn take(value: String) -> String => value', `fn wrong() -> String => take(${literal})`, ''].join('\n');
		const { diagnostics } = compilePublicSource(source(text), { emit: false });
		assert.deepEqual(diagnostics.map(d => d.code), ['L2043']);
		const start = text.indexOf(literal);
		assert.deepEqual([diagnostics[0]!.span.start.offset, diagnostics[0]!.span.end.offset], [start, start + literal.length - 1]);
	}
});

test('record call diagnostics distinguish the constructor from the missing-field anchor after cloning', () => {
	for (const [declaration, padding, literal, fieldAnchor] of [
		['record Token { value: Int }', '  ', 'Token {}', '{}'],
		['record Token { value: Int }', '', 'Token   {}', '{}'],
		['record Box<T> { value: T }', '', 'Box<Int> {}', '<Int>'],
	] as const) {
		const text = [declaration, 'fn take(value: String) -> String => value', `fn wrong() -> String => take(${padding}${literal})`, ''].join('\n');
		const parsed = parseSource(source(text));
		assert.deepEqual(parsed.diagnostics, []);
		assert.ok(parsed.ast);
		const ctor = text.lastIndexOf(literal);
		const field = ctor + literal.indexOf(fieldAnchor);
		const expected = [
			['L2027', field, field + fieldAnchor.length - 1],
			['L2043', ctor, ctor + literal.length - 1],
		];
		const ranges = (ds: readonly Diagnostic[]) => ds.map(d => [d.code, d.span.start.offset, d.span.end.offset]);
		assert.deepEqual(ranges(compilePublicSource(source(text), { emit: false }).diagnostics), expected);
		const ast = structuredClone(parsed.ast);
		assert.deepEqual(ranges(checkModule(ast).diagnostics.items), expected);

		// Hand-built ASTs without parser metadata retain their supplied diagnostic span.
		const wrong = ast.declarations.at(-1);
		assert.ok(wrong?.kind === 'FunctionDeclaration' && wrong.body.kind === 'CallExpression');
		const argument = wrong.body.arguments[0];
		assert.ok(argument?.kind === 'RecordExpression');
		const record: RecordExpression = { kind: argument.kind, id: argument.id, span: argument.span, name: argument.name, typeArguments: argument.typeArguments, entries: argument.entries };
		const manual = { ...ast, declarations: [...ast.declarations.slice(0, -1), { ...wrong, body: { ...wrong.body, arguments: [record] } }] };
		assert.deepEqual(ranges(checkModule(manual).diagnostics.items), [
			['L2027', field, field + fieldAnchor.length - 1],
			['L2043', field, field + fieldAnchor.length - 1],
		]);
	}
});

test('TypeArena interns composite types and preserves nominal identity', () => {
	const arena = new TypeArena();
	assert.equal(arena.list(arena.int), arena.list(arena.int));
	assert.equal(arena.result(arena.string, arena.int), arena.result(arena.string, arena.int));
	const first = arena.add({ kind: 'named', name: 'User', definitionId: 'a#User', declarationKind: 'record', arguments: [] });
	const second = arena.add({ kind: 'named', name: 'User', definitionId: 'b#User', declarationKind: 'record', arguments: [] });
	assert.equal(arena.equals(first, second), false);
});


test('invalid types and built-in effects remain compiler-internal domains', () => {
	const arena = new TypeArena();
	assert.equal(arena.display(arena.invalid), '<invalid>');
	assert.equal(arena.get(arena.invalid).kind, 'primitive');

	const effects = new EffectRegistry();
	effects.registerBuiltin('Console');
	assert.equal(effects.has('Console'), true);
	assert.equal(effects.get('Console')?.builtin, true);
	assert.equal(effects.has('Audit'), false);
});

test('parser diagnostics at end of file always use finite in-range positions', () => {
	const text = 'fn broken() -> List<Int> { return [';
	const result = compileSource(source(text), { emit: false });
	assert.ok(result.diagnostics.length > 0);
	for (const diagnostic of result.diagnostics) {
		assert.ok(Number.isFinite(diagnostic.span.start.offset));
		assert.ok(Number.isFinite(diagnostic.span.end.offset));
		assert.ok(diagnostic.span.start.offset >= 0);
		assert.ok(diagnostic.span.end.offset >= diagnostic.span.start.offset);
		assert.ok(diagnostic.span.end.offset <= text.length);
	}
});

test('compiler fuzz: parser and checker never throw for deterministic malformed input corpus', () => {
	let state = 0x5eed1234;
	const next = (): number => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state;
	};
	const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789{}[]()<>+-*/?:,\n\t "@';
	const iterations = Number.parseInt(process.env.VIRUNE_FUZZ_ITERATIONS ?? '1000', 10);
	for (let caseIndex = 0; caseIndex < iterations; caseIndex++) {
		const length = next() % 160;
		let text = '';
		for (let index = 0; index < length; index++) text += alphabet[next() % alphabet.length];
		assert.doesNotThrow(() => compileSource(source(text), { emit: false }), `fuzz case ${caseIndex}`);
	}
});


test('reference evaluator agrees with the pure language core', () => {
	const result = compileSource(source(`fn fibonacci(value: Int) -> Int {
	if value <= 1 {
		return value
	}
	return fibonacci(value - 1) + fibonacci(value - 2)
}
`), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
	assert.equal(evaluatePureFunction(result.ast!, 'fibonacci', [10]), 55);
});

test('await followed by propagation binds as Try(Await(expression))', () => {
	const result = compileSource(source(`async fn load() -> Result<Int, String> => Ok(1)

async fn run() -> Result<Int, String> {
	let value = await load()?
	return Ok(value)
}
`), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
	const run = result.ast?.declarations.find(item => item.kind === 'FunctionDeclaration' && item.name === 'run');
	assert.equal(run?.kind, 'FunctionDeclaration');
	if (run?.kind !== 'FunctionDeclaration' || run.body.kind !== 'BlockStatement') return;
	const statement = run.body.statements[0];
	assert.equal(statement?.kind, 'LetStatement');
	if (statement?.kind !== 'LetStatement') return;
	assert.equal(statement.value.kind, 'TryExpression');
	assert.equal(statement.value.kind === 'TryExpression' ? statement.value.operand.kind : undefined, 'AwaitExpression');
});

test('Unit functions may fall through without an explicit return', () => {
	const result = compileSource(source('fn remember(value: Int) -> Unit {\n\tlet remembered = value\n}\n'), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
});

test('sync functions forward their task context to async calls', () => {
	const result = compileSource(source(`async fn load() -> Int {
	return 1
}

fn create() {
	return load()
}
`));
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
	assert.match(result.output?.code ?? '', /function create\(\$ctx = rootTaskContext\(\)\)/u);
	assert.match(result.output?.code ?? '', /load\(\$ctx\)/u);
});


test('stable compiler API omits AST and semantic internals', () => {
	const result = compilePublicSource(source('fn value() -> Int {\n\treturn 1\n}\n'));
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
	assert.equal('ast' in result, false);
	assert.equal('semantic' in result, false);
	assert.match(result.output?.code ?? '', /function value/u);
});

test('removed protocol keywords are rejected by the parser', () => {
	const result = compileSource(source('protocol Display {\n\tfn display(value: String) -> String\n}\n'), { emit: false });
	assert.ok(result.diagnostics.some(item => item.severity === 'error'));
});

test('strategy records provide explicit generic behaviour composition', () => {
	const result = compileSource(source(`record Encoder<T> {
	encode: fn(T) -> String
}

fn encodeValue<T>(value: T, encoder: Encoder<T>) -> String {
	return encoder.encode(value)
}
`), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
});

test('a non-generic record literal can contain a recursive optional field', () => {
	const result = compileSource(source(`record Cell {
	item: Int,
	next: Cell?
}

pub fn main() -> Int => Cell { item: 42, next: Some(Cell { item: 1, next: None }) }.item
`));
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
	assert.ok(result.output);
});

test('recursive record literals still diagnose incorrect field types without emitting', () => {
	const result = compileSource(source(`record Cell {
	item: Int,
	next: Cell?
}

pub fn main() -> Int => Cell { item: 42, next: Some("wrong") }.item
`));
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error').map(item => item.code), ['L2043']);
	assert.equal(result.output, undefined);
});

test('generic record construction accepts explicit type arguments', () => {
	const result = compileSource(source(`record Encoder<T> {
	encode: fn(T) -> String
}

record User {
	name: String
}

fn encodeUser(user: User) -> String => user.name

fn createEncoder() -> Encoder<User> {
	return Encoder<User> { encode: encodeUser }
}
`), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
});

test('explicit generic record construction participates in call inference', () => {
	const result = compileSource(source(`record Encoder<T> {
	encode: fn(T) -> String
}

record User {
	name: String
}

fn encodeUser(user: User) -> String => user.name

fn encode<T>(value: T, encoder: Encoder<T>) -> String {
	return encoder.encode(value)
}

fn main() -> String {
	return encode(User { name: "Virune" }, Encoder<User> { encode: encodeUser })
}
`), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
});

test('explicit generic record construction remains checked against its expected type', () => {
	const result = compileSource(source(`record Encoder<T> {
	encode: fn(T) -> String
}

record User {
	name: String
}

fn encodeUser(user: User) -> String => user.name

fn createEncoder() -> Encoder<Int> {
	return Encoder<User> { encode: encodeUser }
}
`), { emit: false });
	assert.ok(result.diagnostics.some(item => item.code === 'L2043'));
});

test('records containing Float cannot derive structural Eq', () => {
	const result = compileSource(source(`record Measurement derives Eq {
	value: Float
}
`), { emit: false });
	assert.ok(result.diagnostics.some(item => item.code === 'L2061'));
});

test('nested list and record patterns distinguish values, fields and list lengths', () => {
	for (const [type, first, second, argument] of [
		['(List<Int>, Int)', '([1], _)', '([2], _)', [[2], 0]],
		['(List<Int>, Int)', '([1], _)', '([1, ..._], _)', [[1, 2], 0]],
		['(List<Int>, Int)', '([], _)', '([_, ...tail], _)', [[1], 0]],
		['(Box, Int)', '(Box { n: 1 }, _)', '(Box { n: 2 }, _)', [{ n: 2, m: 3 }, 0]],
		['(Box, Int)', '(Box { n: 1 }, _)', '(Box { m: 1 }, _)', [{ n: 2, m: 1 }, 0]],
		['List<Int>?', 'Some([1])', 'Some([2])', { $tag: 'Some', $values: [[2]] }],
	] as const) {
		const text = `record Box { n: Int, m: Int }\nfn pick(x: ${type}) -> Int => match x { ${first} => 1, ${second} => 2, _ => 0 }\n`;
		const result = compileSource(source(text));
		assert.deepEqual(result.diagnostics, [], text);
		assert.equal(evaluatePureFunction(result.ast!, 'pick', [argument]), 2, text);
	}
});

test('nested list and record patterns diagnose equal shapes independently of binding names and field order', () => {
	for (const [type, first, second] of [
		['(List<Int>, Int)', '([1], _)', '([1], _)'],
		['(List<Int>, Int)', '([x, ...rest], _)', '([_, ..._], _)'],
		['(Box, Int)', '(Box { n: 1, m: y }, _)', '(Box { m: _, n: 1 }, _)'],
	] as const) {
		const text = `record Box { n: Int, m: Int }\nfn pick(value: ${type}) -> Int => match value { ${first} => 1, ${second} => 2, _ => 0 }\n`;
		const result = compileSource(source(text));
		assert.deepEqual(result.diagnostics.map(item => item.code), ['L3002'], text);
		assert.equal(result.diagnostics[0]!.span.start.offset, text.lastIndexOf(second) + 1, text);
	}
});

test('tuple annotations and tuple patterns preserve element types', () => {
	const result = compileSource(source(`fn swap(pair: (String, Int)) -> (Int, String) {
	return match pair {
		(name, age) => (age, name)
	}
}
`), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
	assert.deepEqual(evaluatePureFunction(result.ast!, 'swap', [['Alice', 26]]), [26, 'Alice']);
});

test('Validation is a transparent Result with a List error', () => {
	const result = compileSource(source(`fn normalize(value: Validation<Int, String>) -> Result<Int, List<String>> {
	return value
}
`), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
});

test('documentation comments are classified and attached to supported AST nodes', async () => {
	const { lex } = await import('../src/syntax/tokens.js');
	const lexical = lex('//! module\n/// function\n//// ordinary\n// ordinary\n');
	assert.deepEqual(lexical.comments.map(comment => comment.tokenType.name), [
		'ModuleDocumentationComment',
		'DocumentationComment',
		'LineComment',
		'LineComment',
	]);

	const result = compileSource(source(`//! User services.
//!
//! Provides lookup operations.

/// A user record.
record User {
	/// Stable user name.
	name: String
}

/// Lookup state.
enum Status {
	/// The request is pending.
	Pending
	/// The request failed.
	Failed(String)
}

/// Finds a user.
///
/// Returns a placeholder user.
fn findUser(id: Int) -> User {
	return User { name: "Virune" }
}

/// JavaScript bindings.
extern js "example" {
	/// Reads a value.
	fn read() -> Result<String, JsError> = "read"
}
`), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
	assert.equal(result.ast?.documentation?.text, 'User services.\n\nProvides lookup operations.');
	const user = result.ast?.declarations.find(item => item.kind === 'RecordDeclaration');
	assert.equal(user?.documentation?.text, 'A user record.');
	assert.equal(user?.kind === 'RecordDeclaration' ? user.fields[0]?.documentation?.text : undefined, 'Stable user name.');
	const status = result.ast?.declarations.find(item => item.kind === 'EnumDeclaration');
	assert.equal(status?.kind === 'EnumDeclaration' ? status.variants[0]?.documentation?.text : undefined, 'The request is pending.');
	assert.equal(status?.kind === 'EnumDeclaration' ? status.variants[1]?.documentation?.text : undefined, 'The request failed.');
	const findUser = result.ast?.declarations.find(item => item.kind === 'FunctionDeclaration' && item.name === 'findUser');
	assert.equal(findUser?.kind === 'FunctionDeclaration' ? findUser.documentation?.text : undefined, 'Finds a user.\n\nReturns a placeholder user.');
	const extern = result.ast?.declarations.find(item => item.kind === 'ExternDeclaration');
	assert.equal(extern?.documentation?.text, 'JavaScript bindings.');
	assert.equal(extern?.kind === 'ExternDeclaration' ? extern.functions[0]?.documentation?.text : undefined, 'Reads a value.');
});

test('documentation comments allow blank lines and attributes before declarations', () => {
	const result = compileSource(source(`/// Operation result.

@mustUse
record Operation {
	value: String
}
`), { emit: false });
	assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
	const operation = result.ast?.declarations[0];
	assert.equal(operation?.kind === 'RecordDeclaration' ? operation.documentation?.text : undefined, 'Operation result.');
});

test('documentation diagnostics reject orphan, misplaced, unsupported, and duplicate groups', () => {
	const cases = [
		{ code: 'L0010', text: '/// orphan\n' },
		{ code: 'L0010', text: 'fn first() -> Int => 1 /// trailing\nfn second() -> Int => 2\n' },
		{ code: 'L0011', text: 'fn value() -> Int => 1\n//! misplaced\n' },
		{ code: 'L0012', text: '/// import docs\nimport { User } from "./user.virune"\n' },
		{ code: 'L0012', text: 'fn run() -> Unit {\n\t/// local docs\n\tlet value = 1\n}\n' },
		{ code: 'L0013', text: '/// first\n\n/// second\nfn value() -> Int => 1\n' },
		{ code: 'L0013', text: '//! first\n\n//! second\nfn value() -> Int => 1\n' },
	];
	for (const item of cases) {
		const result = compileSource(source(item.text), { emit: false });
		assert.equal(result.diagnostics.some(diagnostic => diagnostic.code === item.code), true, `${item.code}: ${item.text}`);
	}
});

test('ordinary comments break documentation association and documentation never changes emitted JavaScript', () => {
	const separated = compileSource(source('/// docs\n// ordinary\nfn value() -> Int => 1\n'), { emit: false });
	assert.equal(separated.diagnostics.some(item => item.code === 'L0010'), true);

	const withoutDocumentation = compileSource(source('fn value() -> Int => 1\n'));
	const withDocumentation = compileSource(source('/// Value.\nfn value() -> Int => 1\n'));
	assert.deepEqual(withDocumentation.diagnostics.filter(item => item.severity === 'error'), []);
	assert.equal(withDocumentation.output?.code, withoutDocumentation.output?.code);
});

test('record fields and bindings cannot resolve inherited JavaScript properties as builtin members', () => {
	for (const [binding, field] of [['constructor', 'name'], ['entry', 'constructor'], ['entry', 'toString'], ['entry', '__proto__']] as const) {
		const declaration = 'record Entry { ' + field + ': String }\n';
		const read = 'fn read(' + binding + ': Entry) -> String => ' + binding + '.' + field + '\n';
		const result = compileSource(source(declaration + read), { emit: false });
		assert.deepEqual(result.diagnostics, [], read);
		const invalid = compileSource(source('record Entry { other: String }\n' + read), { emit: false });
		assert.deepEqual(invalid.diagnostics.map(item => item.code), ['L2014'], read);
	}
});

test('builtin namespaces expose only declared members', () => {
	for (const field of ['constructor', '__proto__', 'toString']) {
		const result = compileSource(source('fn read() -> String => String.' + field + '\n'), { emit: false });
		assert.deepEqual(result.diagnostics.map(item => item.code), ['L2014'], field);
	}
});

test('integer patterns keep the safe range and the individual bounds after cloning the AST', () => {
	const unsafe = '0x20_0000_0000_0000';
	const larger = '9_007_199_254_740_993';
	for (const [pattern, invalid] of [
		['0..=9_007_199_254_740_991', []],
		[unsafe, [unsafe]],
		[`0..=${unsafe}`, [unsafe]],
		[`${unsafe}..=${larger}`, [unsafe, larger]],
	] as const) {
		const text = `// 🌱\r\nfn within(n: Int) -> Bool => match n { ${pattern} => true, _ => false }\r\n`;
		const expected = invalid.map(token => ['L2065', text.indexOf(token), text.indexOf(token) + token.length - 1]);
		const ranges = (items: readonly Diagnostic[]) => items.map(d => [d.code, d.span.start.offset, d.span.end.offset]);
		const parsed = parseSource(source(text));
		assert.deepEqual(parsed.diagnostics, []);
		assert.ok(parsed.ast);
		assert.deepEqual(ranges(compilePublicSource(source(text), { emit: false }).diagnostics), expected, text);
		assert.deepEqual(ranges(checkModule(structuredClone(parsed.ast)).diagnostics.items), expected, text);
	}
});

test('variant pattern diagnostics cover the name and delimiters even without payload bindings', () => {
	for (const [pattern, code] of [['Some()', 'L2032'], ['Some(a, b)', 'L2032'], ['Other(_)', 'L2031']] as const) {
		const text = 'fn read(value: Int?) -> Int => match value { ' + pattern + ' => 1, None => 0 }\n';
		const result = compileSource(source(text), { emit: false });
		const diagnostic = result.diagnostics.find(item => item.code === code);
		assert.ok(diagnostic, JSON.stringify(result.diagnostics));
		const start = text.indexOf(pattern);
		assert.deepEqual(diagnostic.span.start, { offset: start, line: 1, column: start + 1 });
		assert.deepEqual(diagnostic.span.end, { offset: start + pattern.length - 1, line: 1, column: start + pattern.length + 1 });
	}
});

test('expression return mismatches cover the complete body without changing the AST anchor', () => {
	for (const expression of ['value', '(value)', '(((value)))', 'value + 2', 'if true then value else 2', '(if true then (value) else (2))']) {
		const text = '// 🚀\r\nfn wrong(value: Int) -> String => ' + expression + '\r\n';
		const start = text.indexOf(expression, text.indexOf('=>'));
		const offsets = (items: readonly Diagnostic[]) => items.map(item => [item.code, item.span.start.offset, item.span.end.offset]);
		const expected = [['L2043', start, start + expression.length - 1]];
		assert.deepEqual(offsets(compilePublicSource(source(text), { emit: false }).diagnostics), expected, expression);
		const ast = parseSource(source(text)).ast;
		assert.ok(ast);
		assert.deepEqual(offsets(checkModule(structuredClone(ast)).diagnostics.items), expected, expression);
	}
});
