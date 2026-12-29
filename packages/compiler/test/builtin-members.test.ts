import assert from 'node:assert/strict';
import test from 'node:test';
import { builtinMember } from '../src/checker/builtin-members.js';
import type { TypeId } from '../src/source.js';
import { TypeArena } from '../src/types/types.js';

test('field lookup constructs only the requested builtin signature', () => {
	class CountingArena extends TypeArena {
		functions = 0;
		public override function(...args: Parameters<TypeArena['function']>): TypeId {
			this.functions++;
			return super.function(...args);
		}
	}
	const arena = new CountingArena();
	const types = new Map<string, TypeId>();
	for (const name of ['value', 'constructor', 'toString', '__proto__']) {
		assert.equal(builtinMember(arena, types, name, 'map'), undefined);
		assert.equal(builtinMember(arena, types, 'List', name), undefined);
	}
	assert.equal(arena.functions, 0);
	const append = builtinMember(arena, types, 'List', 'append');
	assert.ok(append !== undefined);
	assert.equal(arena.display(append), 'fn(List<T>, T) -> List<T>');
	assert.equal(arena.functions, 1);
});

test('generic builtin variables are shared within a signature and fresh on the next lookup', () => {
	const arena = new TypeArena();
	function mapSignature() {
		const id = builtinMember(arena, new Map(), 'List', 'map');
		assert.ok(id !== undefined);
		const signature = arena.get(id);
		assert.equal(signature.kind, 'function');
		assert.deepEqual(signature.typeParameters, ['T', 'U']);
		const input = arena.get(signature.parameters[0]!);
		const mapper = arena.get(signature.parameters[1]!);
		const output = arena.get(signature.result);
		assert.equal(input.kind, 'list');
		assert.equal(mapper.kind, 'function');
		assert.equal(output.kind, 'list');
		assert.equal(input.element, mapper.parameters[0]);
		assert.equal(output.element, mapper.result);
		assert.notEqual(input.element, output.element);
		return { input: input.element, output: output.element };
	}
	const first = mapSignature();
	const second = mapSignature();
	assert.notEqual(first.input, second.input);
	assert.notEqual(first.output, second.output);
});

test('builtin lookup uses current named types and preserves async effects', () => {
	const arena = new TypeArena();
	const types = new Map<string, TypeId>();
	for (const duration of [arena.int, arena.float]) {
		types.set('Duration', duration);
		const sleep = builtinMember(arena, types, 'Timer', 'sleep');
		assert.ok(sleep !== undefined);
		assert.deepEqual(arena.get(sleep), {
			kind: 'function', parameters: [duration], result: arena.unit,
			typeParameters: [], async: true, effects: ['Timer'],
		});
	}
});
