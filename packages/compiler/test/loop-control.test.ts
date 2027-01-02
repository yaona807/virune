import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../src/compiler.js';

function compile(text: string) {
	return compileSource({ id: 1, path: 'loops.virune', text }, { sourceMap: false });
}

function expectError(text: string, code: string, marker: string) {
	const { diagnostics, output } = compile(text);
	const line = text.split('\n').findIndex(value => value.includes(marker)) + 1;
	assert.deepEqual(diagnostics.map(item => [item.code, item.span.start.line]), [[code, line]], text);
	assert.equal(output, undefined);
}

test('break and continue cannot target a loop outside a lambda', () => {
	for (const [control, code] of [['break', 'L2095'], ['continue', 'L2096']] as const) {
		for (const loop of ['for item in [1]', 'while run']) {
			for (const prefix of ['', 'async ']) {
				expectError(`pub fn main(run: Bool) -> Unit {
	${loop} {
		let stop = ${prefix}fn() -> Unit {
			if run {
				${control}
			}
		}
		break
	}
}
`, code, control);
			}
		}
	}
});

test('nested lambdas start outside loops even in a callback with its own loop', () => {
	expectError(`fn f() -> Unit {
	for outer in [1] {
		let step = fn() -> Unit {
			while true {
				let stop = fn() -> Unit {
					continue
				}
				break
			}
		}
		break
	}
}
`, 'L2096', 'continue');
});

test('a break makes the end of a non-Unit function or lambda reachable', () => {
	for (const body of [
		'break',
		'if stop {\n break\n }\n return 1',
		'if stop {\n continue\n } else {\n break\n }',
		'if stop {\n return 1\n } else if retry {\n break\n }\n continue',
	]) {
		const loop = `while true {\n ${body}\n }\n`;
		expectError(`fn f(stop: Bool, retry: Bool) -> Int {\n ${loop}}\n`, 'L3001', 'fn f');
		expectError(`fn f(stop: Bool, retry: Bool) -> Unit {\n let get = fn() -> Int {\n ${loop}}\n}\n`, 'L3001', 'fn()');
	}
});

test('only a reachable branch of a literal condition can break the loop', async () => {
	for (const body of [
		'if false {\n break\n }\n return 42',
		'if true {\n return 42\n }\n break',
		'if false {\n } else {\n return 42\n }\n break',
		'if true {\n return 42\n } else {\n break\n }',
		'if false {\n break\n } else if true {\n return 42\n } else {\n break\n }',
	]) {
		const text = 'pub fn main() -> Int {\n while true {\n ' + body + '\n }\n}\n';
		const { diagnostics, output } = compile(text);
		assert.deepEqual(diagnostics, [], text);
		assert.ok(output);
		const runtime = '@virune/runtime/v2/index.js';
		const code = output.code.replaceAll(runtime, import.meta.resolve(runtime));
		const api = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
		assert.equal(api.main(), 42);
	}
	for (const body of ['if true {\n break\n }', 'if false {\n return 42\n } else {\n break\n }', 'if flag {\n break\n }']) {
		expectError('fn f(flag: Bool) -> Int {\n while true {\n ' + body + '\n }\n}\n', 'L3001', 'fn f');
	}
	expectError('fn f() -> Int {\n while true {\n if false {\n let value: Int = "wrong"\n }\n return 42\n }\n}\n', 'L2043', 'wrong');
});

test('literal branch handling preserves ordinary statement reachability diagnostics', () => {
	const { diagnostics } = compile('fn f() -> Int {\n if true {\n return 42\n }\n return 0\n}\n');
	assert.deepEqual(diagnostics, []);
	expectError('fn f() -> Int {\n return 42\n return 0\n}\n', 'L3006', 'return 0');
});

test('the nearest loop consumes a break, and unreachable breaks cannot exit a loop', () => {
	for (const inner of ['while true', 'for item in [1]']) {
		expectError(`fn f() -> Int {
	while true {
		${inner} {
			break
		}
		return 1
	}
	return 2
}
`, 'L3006', 'return 2');
	}
	for (const loop of ['while flag', 'for item in [1]']) {
		expectError(`fn f(flag: Bool) -> Int {\n ${loop} {\n return 1\n }\n}\n`, 'L3001', 'fn f');
	}
	for (const transfer of ['return 1', 'continue']) {
		expectError(`fn f() -> Int {\n while true {\n ${transfer}\n break\n }\n}\n`, 'L3006', 'break');
	}
	expectError('fn f() -> Int {\n while true {\n }\n return 2\n}\n', 'L3006', 'return 2');
});

test('loop control inside a lambda and after it both reach the correct destination', async () => {
	const { diagnostics, output } = compile(`pub fn main(early: Bool) -> Int {
	let mut total = 0
	while true {
		let step = fn() -> Int {
			for item in [1, 2] {
				if item == 1 {
					continue
				}
				break
			}
			while true {
				break
			}
			return 21
		}
		total = total + step()
		if early {
			break
		}
		if total < 42 {
			continue
		}
		break
	}
	return total
}
`);
	assert.deepEqual(diagnostics, []);
	assert.ok(output);
	const runtime = '@virune/runtime/v2/index.js';
	const code = output.code.replaceAll(runtime, import.meta.resolve(runtime));
	const api = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
	assert.equal(api.main(true), 21);
	assert.equal(api.main(false), 42);
});
