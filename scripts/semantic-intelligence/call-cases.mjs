// Hand-read named function bodies, independent of the checker and queries.
// A repeated target represents another site. An empty row is a negative case.
// Lambdas have their own execution context. Never attribute their calls to
// the creator, even when the closure is passed to a known function.
export const synthetic = {
	'leaf.virune': `pub fn leaf(x: Int) -> Int => x + 1
`,
	'bridge.virune': `pub import { leaf as expose } from "./leaf.virune"
`,
	'main.virune': `import { expose as applyOne } from "./bridge.virune"
fn leaf(x: Int) -> Int => x - 1
fn left(x: Int) -> Int => applyOne(x) + applyOne(x)
fn right(x: Int) -> Int => x |> applyOne
fn both(x: Int) -> Int => left(x) + right(x)
fn explicit(x: Int) -> Int => x |> applyOne()
fn loopA(x: Int) -> Int => if x == 0 then 0 else loopB(x - 1)
fn loopB(x: Int) -> Int => if x == 0 then 0 else loopA(x - 1)
fn invoke(cb: fn (Int) -> Int, x: Int) -> Int => cb(x)
fn pass(x: Int) -> Int => invoke(leaf, x)
fn deferred(x: Int) -> Int => invoke(fn (n: Int) => leaf(n), x)
fn fake() -> String => "left(0) and right(0)"
pub fn root(x: Int) -> Int => both(x) + leaf(x) + loopA(x)
`,
};

export const syntheticCalls = {
	'leaf.virune#leaf': [],
	'main.virune#leaf': [],
	'main.virune#left': ['leaf.virune#leaf', 'leaf.virune#leaf'],
	'main.virune#right': ['leaf.virune#leaf'],
	'main.virune#both': ['main.virune#left', 'main.virune#right'],
	'main.virune#explicit': ['leaf.virune#leaf'],
	'main.virune#loopA': ['main.virune#loopB'],
	'main.virune#loopB': ['main.virune#loopA'],
	'main.virune#invoke': [],
	'main.virune#pass': ['main.virune#invoke'],
	'main.virune#deferred': ['main.virune#invoke'],
	'main.virune#fake': [],
	'main.virune#root': ['main.virune#both', 'main.virune#leaf', 'main.virune#loopA'],
};

// Unmodified entry closures at 666d3ac9cb701151508c4c947169fad7380b4a30.
// Each contains only src/main.virune. Keep these evaluations opt-in.
export const realCases = [
	{
		directory: 'examples/user-directory',
		sha256: 'effa34dd3ae59cae43f879d611b0a698bfc05c326ab0f1f81672c9292ed75e5a',
		calls: {
			createUser: [], displayUser: [], findUser: [],
			main: ['createUser', 'createUser', 'displayUser', 'findUser'],
		},
	},
	{
		directory: 'selfhost/kernel',
		sha256: 'ab8f91f364e2fd8b572b3b194221cfc7ae9799f735a05e336a404f2b0e41370c',
		calls: {
			validateSourcePosition: [],
			validateSourceSpan: ['validateSourcePosition', 'validateSourcePosition'],
			emptyArena: [], allocateArena: [], lookupArena: [],
			insertString: ['insertString'], insertNumber: ['insertNumber'],
			buildStringTable: ['insertString'], buildNumberTable: ['insertNumber'],
			findStringId: [], findNumberId: [], stringValues: [], numberValues: [],
			canonicalizeKernelModel: ['buildStringTable', 'stringValues', 'buildNumberTable', 'numberValues'],
			runArenaProbe: ['allocateArena', 'emptyArena', 'allocateArena', 'lookupArena', 'lookupArena', 'lookupArena'],
			encodeCanonicalTables: ['buildStringTable', 'buildNumberTable'],
			decodeKernelModel: [],
			encodeCanonicalKernelModel: ['canonicalizeKernelModel'],
		},
	},
];
