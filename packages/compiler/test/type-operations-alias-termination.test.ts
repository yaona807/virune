import assert from 'node:assert/strict';
import test from 'node:test';
import { TypeOperations } from '../src/checker/type-operations.js';
import { DiagnosticBag } from '../src/diagnostics/diagnostic.js';
import { TypeArena } from '../src/types/types.js';

function setup() {
	const arena = new TypeArena();
	const types = new TypeOperations({ arena, diagnostics: new DiagnosticBag() });
	const alias = (name: string) => arena.add({
		kind: 'named', name, definitionId: name, declarationKind: 'alias', arguments: [],
	});
	return { arena, types, alias };
}

test('assignability gives no positive proof for a repeated alias comparison', () => {
	const { arena, types, alias } = setup();
	const left = alias('Left');
	const right = alias('Right');
	arena.setNamedDetails(left, { underlying: right });
	arena.setNamedDetails(right, { underlying: left });
	assert.equal(types.isAssignable(arena.int, left), false);
	assert.equal(types.isAssignable(left, arena.int), false);
	assert.equal(types.isAssignable(left, left), true);
});

test('independent repeated comparisons and terminating alias paths retain their result', () => {
	const { arena, types, alias } = setup();
	const count = alias('Count');
	const quantity = alias('Quantity');
	arena.setNamedDetails(count, { underlying: arena.int });
	arena.setNamedDetails(quantity, { underlying: count });
	assert.equal(types.isAssignable(quantity, arena.int), true);
	assert.equal(types.isAssignable(arena.int, arena.option(quantity)), true);
	assert.equal(types.isAssignable(quantity, arena.string), false);
	const callable = alias('Callable');
	arena.setNamedDetails(callable, { underlying: arena.function([quantity, quantity], quantity) });
	assert.equal(types.isAssignable(callable, arena.function([arena.int, arena.int], arena.int)), true);
});
