import assert from 'node:assert/strict';
import test from 'node:test';
import { formatSource } from '../src/index.js';

test('formatter remains idempotent when adjacent comments produce overlapping edits', async () => {
	const { lex } = await import('@virune/compiler/experimental');
	const sources = [
		`fn commented() -> Unit {
	// leading
	let values = [
		1, // first
	,	// second
		2,
	]
	return Unit
}
`,
		`fn commented() -> Unit {
	// leading
	let values = [
		1, // first
		,// second
		25,
	]
	return Unit
}
`,
		`fn commented() -> Unit {
	// leading
	let values = [
		1, // first
	,	// second result
		2,
	]
	return Unit
}
`,
	];

	for (const [index, source] of sources.entries()) {
		const first = formatSource(source);
		const second = formatSource(first.text);
		assert.deepEqual(first.errors, [], `fixture ${index}`);
		assert.deepEqual(second.errors, [], `fixture ${index}`);
		assert.equal(second.text, first.text, `fixture ${index}`);
		assert.deepEqual(
			lex(first.text).comments.map(comment => comment.image),
			lex(source).comments.map(comment => comment.image),
			`fixture ${index}`,
		);
		assert.doesNotMatch(first.text, /\/\/ first\n\s*\n/u, `fixture ${index}`);
	}
});

test('large files retain declaration documentation after removed punctuation', () => {
	// More than 2,000 significant tokens exercise the large-file alignment.
	const padding = Array.from({ length: 220 }, (_, index) =>
		`fn padding${index}() -> Int {\n\treturn 1\n}`,
	).join('\n');
	const codeBeforePadding = [
		'fn first() -> Int {\n\treturn (1)\n}',
		'import {\n\tfoo,\n} from "./foo.virune"',
	];
	for (const prefix of codeBeforePadding) {
		const source = `${prefix}\n${padding}\n/// Keep with last.\nfn last() -> Int {\n\treturn 2\n}\n`;
		const result = formatSource(source);
		assert.deepEqual(result.errors, []);
		assert.equal(result.changed, true);
		assert.match(result.text, /\/\/\/ Keep with last\.\nfn last\(\)/u);
		const second = formatSource(result.text);
		assert.deepEqual(second.errors, []);
		assert.equal(second.text, result.text);
		assert.equal(second.changed, false);
	}
});

test('large files keep closing braces and trailing comments around inserted commas', () => {
	const padding = Array.from({ length: 220 }, (_, index) =>
		`fn padding${index}() -> Int {\n\treturn 1\n}`,
	).join('\n');
	for (const depth of [2, 8, 24]) {
		const locals = depth === 24 ? Array.from({ length: 420 }, (_, index) => `\tlet local${index} = 1\n`).join('') : '';
		const literal = `${'R { value: '.repeat(depth)}1${' }'.repeat(depth)}`;
		const source = `fn nested() -> Unit {
	let value = ${literal} // keep
${locals}	return Unit
}
${padding}
`;
		const first = formatSource(source);
		assert.deepEqual(first.errors, [], `depth ${depth}`);
		assert.equal(first.changed, true);
		assert.match(first.text, /\n\t\} \/\/ keep\n\t(?:return Unit|let local0)/u);
		const second = formatSource(first.text);
		assert.deepEqual(second.errors, []);
		assert.equal(second.text, first.text);
	}
});

test('large files preserve field commas before trailing comments', () => {
	const padding = Array.from({ length: 220 }, (_, index) => `fn padding${index}() -> Int {\n\treturn 1\n}`).join('\n');
	const source = `fn make() -> R {
	return R {
		value: 1, // keep
	}
}
${padding}
`;
	const first = formatSource(source);
	assert.deepEqual(first.errors, []);
	assert.match(first.text, /value: 1, \/\/ keep/u);
	assert.deepEqual(formatSource(first.text), { text: first.text, changed: false, errors: [] });
});

test('large files keep declaration documentation after a long else-if chain', () => {
	const chain = Array.from({ length: 11 }, () => 'if a {\n\t\treturn 1\n\t}').join(' else ');
	const padding = Array.from({ length: 220 }, (_, index) =>
		`${index === 2 ? '/// Only padding2.\n' : ''}fn padding${index}() -> Int {\n\treturn 1\n}`,
	).join('\n');
	const source = `fn choose(a: Bool) -> Int {\n\t${chain} else {\n\t\treturn 2\n\t}\n}\n${padding}\n`;
	const first = formatSource(source);
	assert.deepEqual(first.errors, []);
	assert.match(first.text, /\/\/\/ Only padding2\.\nfn padding2\(/u);
	assert.deepEqual(formatSource(first.text), { text: first.text, changed: false, errors: [] });
});
