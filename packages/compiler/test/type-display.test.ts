import assert from 'node:assert/strict';
import test from 'node:test';
import type { TypeId } from '../src/source.js';
import { TypeArena } from '../src/types/types.js';
import { displaySignatureMismatch, displaySignatureType } from '../src/types/type-display.js';
import * as experimental from '../src/experimental-api.js';

test('nested TypeArena display retains override dispatch and existing exports', () => {
	class CustomizedArena extends TypeArena {
		public override display(id: TypeId): string { return id === this.int ? 'CustomInt' : super.display(id); }
	}
	const arena = new CustomizedArena();
	assert.equal(arena.display(arena.list(arena.option(arena.int))), 'List<Option<CustomInt>>');
	assert.equal(arena.display(arena.function([arena.list(arena.int)], arena.int, [], false, ['IO'])), 'fn(List<CustomInt>) -> CustomInt uses IO');
	assert.equal('formatType' in experimental, false);
	assert.equal('displayTypeNode' in experimental, false);
	assert.equal('displaySignatureMismatch' in experimental, false);
	assert.equal('displaySignatureType' in experimental, false);
});

test('diagnostic name projection checks both the binding spelling and its definition identity', () => {
	const arena = new TypeArena();
	const visible = arena.add({ kind: 'named', name: 'Token', definitionId: 'opaque-visible#Token', declarationKind: 'record', arguments: [] });
	const hidden = arena.add({ kind: 'named', name: '$import_example_Token', definitionId: 'opaque-hidden#Token', declarationKind: 'record', arguments: [] });
	const names = new Map([
		['Token', { definitionId: 'different#Token', displayName: 'Unexpected' }],
		['$import_example_Token', { definitionId: 'opaque-hidden#Token', displayName: 'Token' }],
	]);
	assert.equal(displaySignatureType(arena, visible, names), 'Token');
	assert.equal(displaySignatureType(arena, arena.list(hidden), names), 'List<Token>');
	assert.deepEqual(displaySignatureMismatch(arena, visible, arena.int, names), ['Token', 'Int']);
	assert.deepEqual(displaySignatureMismatch(arena, hidden, visible, names), ['Token', 'Token']);
	assert.deepEqual(displaySignatureMismatch(arena, arena.list(hidden), arena.list(visible), names), ['List<Token>', 'List<Token>']);
	assert.equal(arena.display(hidden), '$import_example_Token');
	assert.equal(arena.equals(hidden, visible), false);
});
