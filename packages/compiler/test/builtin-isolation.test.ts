import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../src/experimental-api.js';
import { PendingNamed } from '../src/types/pending-named.js';

test('registration reserves IDs but materializes only the requested builtin, once', t => {
	const calls = t.mock.method(PendingNamed.prototype, 'materialize');
	const result = compileSource({ id: 1, path: 'leaf.virune', text: 'pub fn value() -> Int => 1\n' });
	assert.deepEqual(result.diagnostics, []);
	const { arena, namedTypes, globalScope } = result.semantic!;
	assert.equal(namedTypes.get('HttpBody'), 28);
	assert.equal(arena.map(arena.string, arena.string), 29);
	assert.equal(namedTypes.get('HttpResponse'), 30);
	assert.equal(namedTypes.get('FileHandle'), 31);
	assert.equal(globalScope.lookup('Some')!.typeId, 37);
	assert.equal(calls.mock.callCount(), 0);

	const originalInt = arena.int;
	(arena as { int: number }).int = arena.bool;
	(namedTypes as Map<string, number>).set('HttpBody', arena.invalid);
	const response = arena.get(30);
	assert.ok(response.kind === 'named');
	assert.deepEqual([...response.fields!], [['status', originalInt], ['ok', arena.bool], ['headers', 29], ['body', 28]]);
	assert.deepEqual(structuredClone(response), response);
	(response.fields as Map<string, number>).delete('body');
	assert.equal(arena.get(30), response);
	assert.equal(response.fields!.has('body'), false);
	assert.equal(calls.mock.callCount(), 1);

	const id = namedTypes.get('Int64')!;
	arena.setNamedDetails(id, { underlying: arena.bool });
	const integer = arena.get(id);
	assert.ok(integer.kind === 'named');
	assert.equal(integer.underlying, arena.bool);
	assert.deepEqual(integer.derives, new Set(['Eq', 'Hash', 'Debug']));
	arena.setNamedDetails(id, { mustUse: true });
	assert.equal(integer.mustUse, true);
	assert.equal(calls.mock.callCount(), 2);
});

const program = `pub fn some() -> Option<Int> => Some(1)
pub fn empty() -> Option<String> => None
pub fn success() -> Result<Int, String> => Ok(1)
pub fn failure() -> Result<Int, String> => Err("error")
`;

test('builtin types, symbols and generic arguments belong to one experimental model', () => {
	const compile = (id: number) => compileSource({ id, path: 'builtin.virune', text: program });
	const invalid = () => compileSource({ id: 3, path: 'invalid.virune', text: 'pub fn bad() -> Int => Some(1)\n' });
	const before = invalid();
	assert.ok(before.diagnostics.some(item => item.severity === 'error'));
	const first = compile(1);
	assert.deepEqual(first.diagnostics, []);
	assert.ok(first.output && first.semantic);
	const a = first.semantic;
	const some = a.globalScope.lookup('Some')!;
	const signature = a.arena.get(some.typeId);
	assert.ok(signature.kind === 'function');
	const body = a.arena.get(a.namedTypes.get('HttpBody')!);
	assert.ok(body.kind === 'named');
	// JS clients can mutate even TypeScript-readonly collections.
	(body.variants!.get('Bytes') as number[]).length = 0;
	(body.derives as Set<string>).clear();
	(signature.typeParameters as string[]).push('Extra');
	a.arena.setNamedDetails(a.namedTypes.get('Int64')!, { underlying: a.arena.bool });
	some.typeId = a.arena.invalid;
	a.globalScope.lookup('List')!.typeId = a.arena.string;

	const second = compile(2);
	assert.deepEqual(invalid().diagnostics, before.diagnostics);
	assert.deepEqual(second.diagnostics, []);
	assert.deepEqual(second.output, first.output);
	const b = second.semantic!;
	assert.notEqual(b.arena, a.arena);
	assert.notEqual(b.globalScope, a.globalScope);
	assert.equal(b.globalScope.lookup('List')!.typeId, b.arena.unknown);
	assert.equal(b.globalScope.lookup('List')!.span.fileId, 2);
	assert.equal(some.span.fileId, 1);
	const next = b.arena.get(b.globalScope.lookup('Some')!.typeId);
	assert.ok(next.kind === 'function');
	assert.deepEqual(next.typeParameters, ['T']);
	assert.notEqual(b.arena.get(next.parameters[0]!), a.arena.get(signature.parameters[0]!));
	const int64 = b.arena.get(b.namedTypes.get('Int64')!);
	assert.ok(int64.kind === 'named');
	assert.equal(int64.underlying, b.arena.bigint);
	const http = b.arena.get(b.namedTypes.get('HttpBody')!);
	assert.ok(http.kind === 'named');
	assert.deepEqual(http.variants!.get('Bytes'), [b.namedTypes.get('Bytes')]);
	assert.deepEqual(http.derives, new Set(['Eq', 'Hash', 'Debug']));
});
