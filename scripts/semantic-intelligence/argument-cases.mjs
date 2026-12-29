// Hand-traced dependencies of values on normal returns. A call to an
// unsupported function makes the caller unknown even in a dropped argument.
// Call sites are counted per selected local definition, predicate or return.
export const files = {
	'lib.virune': `pub fn first(x: Int, skip: Int) -> Int => x
pub fn last(skip: Int, y: Int) -> Int => y
pub fn fixed(x: Int) -> Int => 42
pub fn select(x: Int, y: Int, flag: Bool, skip: Int) -> Int {
	if flag {
		return x
	}
	return y
}
pub fn wrap(a: Int, b: Int, c: Int) -> Int => last(b, first(a, c))
`,
	'bridge.virune': 'pub import { first as pick, last, fixed, select, wrap } from "./lib.virune"\n',
	'main.virune': `import { pick as keep, last, fixed, select, wrap } from "./bridge.virune"
fn first(x: Int, y: Int) -> Int => y
fn distinct(x: Int, y: Int, z: Int) -> Int {
	let kept = keep(x, z)
	let other = keep(y, z)
	return kept
}
fn swapped(x: Int, y: Int) -> Int => keep(y, x)
fn shadow(x: Int, y: Int) -> Int => first(x, y)
fn pipeline(x: Int, y: Int) -> Int => x |> last(y)
fn bare(x: Int) -> Int => x |> fixed
fn different(x: Int, y: Int, z: Int) -> Int => keep(x, z) + keep(y, z)
fn nested(x: Int, y: Int, z: Int) -> Int => keep(wrap(z, y, x), last(x, y))
fn decision(a: Int, b: Int, c: Int, flag: Bool) -> Int => select(a, b, flag, c)
fn loop(n: Int, initial: Int, extra: Int) -> Int {
	let mut i = 0
	let mut value = initial
	while i < n {
		value = keep(value + i, extra)
		i = i + 1
	}
	return value
}
fn branch(x: Int, y: Int, z: Int) -> Int {
	if keep(z, y) > 0 {
		return x
	}
	return 42
}
fn indirect(f: fn (Int) -> Int, x: Int) -> Int => f(x)
fn recur(x: Int) -> Int => if x == 0 then 0 else recur(x - 1)
fn callsRecur(x: Int) -> Int => keep(x, recur(x))
fn invalidInner(x: Int, s: String) -> Int => keep(x, String.length(s))
fn effectful(x: Int) -> Int uses Console => x
async fn pending(x: Int) -> Int => x
`,
};

// [contributing parameter names, selected source lines, selected calls].
// Two calls to the same function are separate evidence.
export const expected = {
	'lib.virune#first': [['x'], [1], 0],
	'lib.virune#last': [['y'], [2], 0],
	'lib.virune#fixed': [[], [3], 0],
	'lib.virune#select': [['x', 'y', 'flag'], [5, 6, 8], 0],
	'lib.virune#wrap': [['a'], [10], 2],
	'main.virune#first': [['y'], [2], 0],
	'main.virune#distinct': [['x'], [4, 6], 1],
	'main.virune#swapped': [['y'], [8], 1],
	'main.virune#shadow': [['y'], [9], 1],
	'main.virune#pipeline': [['y'], [10], 1],
	'main.virune#bare': [[], [11], 1],
	'main.virune#different': [['x', 'y'], [12], 2],
	'main.virune#nested': [['z'], [13], 2],
	'main.virune#decision': [['a', 'b', 'flag'], [14], 1],
	'main.virune#loop': [['n', 'initial'], [16, 17, 18, 19, 20, 22], 1],
	'main.virune#branch': [['x', 'z'], [25, 26, 28], 1],
};

export const unsupported = ['indirect', 'recur', 'callsRecur', 'invalidInner', 'effectful', 'pending']
	.map(name => 'main.virune#' + name);

// MVP at 58ebdc923467ec01a2b7176666f52ceae804ca3d. Expect all inputs on
// these examples, including both operands of the two comparison functions.
// Check the local sites, not an assertion of feasible runtime invocation.
export const real = {
	'builtin-names': {
		sha256: '22580987da9ba51e0f89fd83ef4aaccd4890033c9297592aa6389f53368a3037',
		cases: {
			builtinDeclaredTypeArity: [['name'], [15, 16, 17, 19, 20, 22], 1],
			builtinTypeApplicationArity: [['name'], [26, 27, 28, 30, 31, 33, 34, 36], 1],
			builtinSourceTypeArity: [['name'], [42], 1],
			builtinSourceReferenceArity: [['name'], [47, 48, 50], 1],
		},
	},
	'frontend-semantic': {
		sha256: 'ec7a8f16948eeba662b114a11cbd4f9480f5316887dcbed90e6774f90765e154',
		cases: { builtinArity: [['name'], [316], 1], isBuiltinDataTypeName: [['name'], [320], 1] },
	},
	'project-import-binding': {
		sha256: 'f85f4ce544ec3dcaf99dec02443ba911f70c8b48a51a006824601b9ffdbf9663',
		cases: { bindingKey: [['value'], [49], 2], bindingLessThan: [['left', 'right'], [53], 2] },
	},
	'project-emitter': {
		sha256: '7b795f917e579ccda7af75f8b8f599de117402b2971ae5abbae20fb7a476e44b',
		cases: { exportLessThan: [['left', 'right'], [154], 2] },
	},
};
