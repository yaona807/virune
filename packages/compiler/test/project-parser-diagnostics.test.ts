import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../src/compiler.js';
import { parseSource } from '../src/project/project.js';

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
