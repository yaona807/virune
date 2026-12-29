import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '@virune/compiler/experimental';
import { changes } from './effect-cases.mjs';
import { callEffects, noNewCallEffects } from './effect-guard.mjs';

function facts(text, path = 'fixture.virune') {
	return callEffects(compileSource({ id: 1, path, text }, { emit: false, platform: 'node' }));
}

for (const [label, before, after, expected] of changes) {
	test('call capability guard, ' + label, () => {
		const base = facts(before);
		const head = facts(after);
		const result = noNewCallEffects(base, head, 'focus');
		if (expected === null) {
			assert.equal(result.decision, 'unknown');
			assert.ok(result.reason);
		} else if (!expected.length) {
			assert.equal(result.decision, 'no-new-call-type-effect');
		} else {
			assert.equal(result.decision, 'added');
			assert.deepEqual([...new Set(result.witnesses.map(s => s.effect))].sort(), expected);
			for (const witness of result.witnesses) {
				assert.equal(after.slice(0, witness.offset).split('\n').length, witness.line);
				assert.ok(head.functions.get('focus').sites.includes(witness));
			}
		}
		assert.deepEqual(noNewCallEffects(facts(before), facts(after), 'focus'), result);
	});
}

test('recover a callable result in a chain of parenthesized pipeline calls', () => {
	const row = facts(`fn log() -> Unit uses Console {
	Console.print("event")
}
fn give(x: Int) -> fn() -> Unit uses Console {
	return log
}
fn take(action: fn() -> Unit uses Console) -> Unit {
	return Unit
}
fn focus() -> Unit uses Console {
	1 |> give() |> take()
}
`).functions.get('focus');
	assert.deepEqual(row.sites.map(s => [s.role, s.effect]), [['argument', 'Console']]);
	assert.deepEqual(row.unknown, []);
});

test('a lambda body belongs to a different function', () => {
	const row = facts(`fn focus() -> Unit {
	let deferred = fn() -> Unit uses Console {
		Console.print("later")
	}
	return Unit
}
`).functions.get('focus');
	assert.deepEqual(row.sites, []);
	assert.deepEqual(row.unknown.map(g => g.reason), ['nested-lambda']);
});

test('preserve the declared external boundary even when called through a local alias', () => {
	const source = `extern js "node:os" {
	fn host() -> Result<String, JsError> uses JavaScript = "hostname"
}
fn focus() -> Result<String, JsError> uses JavaScript {
	return host()
}
`;
	for (const text of [source, source.replace('return host()', 'let read = host\n\treturn read()')]) {
		const proof = facts(text);
		const row = proof.functions.get('focus');
		assert.deepEqual(row.sites.map(s => s.effect), ['JavaScript']);
		assert.deepEqual(row.unknown.map(s => s.reason), ['external-boundary']);
		assert.equal(noNewCallEffects(proof, proof, 'focus').decision, 'unknown');
	}
});

test('a missing declaration, a different slot or a failed check cannot yield a negative decision', () => {
	const one = facts('fn f() -> Int => 1\n');
	const two = facts('fn f() -> Int => 1\n', 'other.virune');
	assert.equal(noNewCallEffects(one, one, 'gone').decision, 'unknown');
	assert.throws(() => noNewCallEffects(one, two, 'f'), /same module path/);
	assert.throws(() => facts('fn f() -> Int => unknownName\n'), /checked module/);
	assert.throws(() => callEffects({}), /checked module/);
});
