// Manually read function / nominal field pairs by operation. Multiplicity
// within a function does not affect this question. Projections in potential
// interpolations are positives even though they have no checked field node.
// No lambda-body attribution. "carry" names the other slots of a with-result.
export const fieldFixture = {
	'left.virune': `pub record Bill { value: Int, extra: Int }
pub fn make(value: Int) -> Bill => Bill { value, extra: 0 }
`,
	'bridge.virune': `pub import { Bill as Price, make } from "./left.virune"
`,
	'right.virune': `pub record Bill { value: String }
pub fn label(x: Bill) -> String => x.value
`,
	'main.virune': `import { Price as Cost, make } from "./bridge.virune"
import { Bill } from "./right.virune"
record Box { value: Cost }
record Callback { run: fn (Int) -> Int }
type Alias = Cost
fn second(x: String) -> Bill => Bill { value: x }
fn wrap(n: Int) -> Box => Box { value: make(n) }
fn chain(value: Box) -> Int => value.value.value + value.value.extra
fn replace(x: Alias) -> Cost => x with { value: x.extra + x.extra }
fn both(x: Cost) -> Cost => x with { value: x.value, extra: x.value }
fn destruct(x: Cost) -> Int => match x { Cost { value: v, ... } => v }
fn nested(x: Box) -> Int => match x { Box { value: Cost { extra: v, ... } } => v }
fn text(x: Bill) -> String => "example: {x.value}"
fn other(x: Cost) -> String => "a.value"
fn delayed(x: Box) -> fn (Int) -> Int => fn (i: Int) => x.value.extra + i
fn invoke(cb: Callback) -> Int => cb.run(1)
fn through(n: Int) -> Int => (n |> make).value
pub fn root(n: Int) -> Int => chain(wrap(n)) + through(n)
`,
};

// Every unlisted field / function / operation combination is negative.
const left = 'left.virune#Bill.';
const right = 'right.virune#Bill.';
const box = 'main.virune#Box.value';
export const fixtureRoles = {
	'left.virune#make': { init: [left + 'value', left + 'extra'] },
	'right.virune#label': { select: [right + 'value'] },
	'main.virune#second': { init: [right + 'value'] },
	'main.virune#wrap': { init: [box] },
	'main.virune#chain': { select: [box, left + 'value', left + 'extra'] },
	'main.virune#replace': { select: [left + 'extra'], override: [left + 'value'], carry: [left + 'extra'] },
	'main.virune#both': { select: [left + 'value'], override: [left + 'value', left + 'extra'] },
	'main.virune#destruct': { pattern: [left + 'value'] },
	'main.virune#nested': { pattern: [box, left + 'extra'] },
	'main.virune#text': { select: [right + 'value'] },
	'main.virune#invoke': { select: ['main.virune#Callback.run'] },
	'main.virune#through': { select: [left + 'value'] },
};

// All named functions, including those with no uses. The source hashes and
// function inventory for these two applications are in call-cases.mjs.
export const applicationRoles = {
	'examples/user-directory': {
		createUser: { init: ['User.id', 'User.name', 'User.email'] },
		displayUser: { select: ['User.email', 'User.name'] },
		findUser: { select: ['User.id'] },
		main: { select: ['User.name'] },
	},
	'selfhost/kernel': {
		validateSourcePosition: { select: ['SourcePosition.offset', 'SourcePosition.line', 'SourcePosition.column'] },
		validateSourceSpan: {
			select: ['SourceSpan.start', 'SourceSpan.end', 'SourcePosition.offset'],
			init: ['SourceSpan.start', 'SourceSpan.end'],
		},
		emptyArena: { init: ['Arena.values'] },
		allocateArena: { select: ['Arena.values'], init: ['ArenaAllocation.arena', 'ArenaAllocation.id', 'Arena.values'] },
		lookupArena: { select: ['Arena.values'] },
		buildStringTable: { init: ['StringEntry.id', 'StringId.value', 'StringEntry.value', 'StringTable.entries'] },
		buildNumberTable: { init: ['NumberEntry.id', 'NumberId.value', 'NumberEntry.value', 'NumberTable.entries'] },
		findStringId: { select: ['StringTable.entries', 'StringEntry.value', 'StringEntry.id'] },
		findNumberId: { select: ['NumberTable.entries', 'NumberEntry.value', 'NumberEntry.id'] },
		stringValues: { select: ['StringTable.entries', 'StringEntry.value'] },
		numberValues: { select: ['NumberTable.entries', 'NumberEntry.value'] },
		canonicalizeKernelModel: {
			select: ['KernelModel.strings', 'KernelModel.numbers'],
			override: ['KernelModel.strings', 'KernelModel.numbers'],
			carry: ['version', 'positions', 'spans', 'tokens', 'diagnostics', 'nodes', 'symbols', 'types'].map(f => 'KernelModel.' + f),
		},
		runArenaProbe: {
			select: ['ArenaAllocation.arena', 'ArenaAllocation.id', 'Arena.values'],
			init: ['ArenaProbe.first', 'ArenaProbe.second', 'ArenaProbe.count', 'ArenaProbe.missingRejected'],
		},
		encodeCanonicalTables: { init: ['CanonicalTables.strings', 'CanonicalTables.numbers'] },
	},
};

// Separate transport slice introduced in #1026. All nine fields of the two
// records, all named functions in these two modules at 58ebdc9. The node
// values on the RHS in the two adapters have DIFFERENT owners.
const linker = 'src/project-linker.virune#';
const contract = 'src/project-compiler-contract.virune#';
const node = 'LinkNode.';
const mod = 'LinkModule.';
const initialized = ['id', 'kind', 'text', 'start', 'end', 'children'].map(f => node + f)
	.concat([mod + 'path', mod + 'source', mod + 'nodes']);
export const transport = {
	files: {
		'src/project-linker.virune': 'fcb1f1d624f0149a4027fc95d3370977259a6b771ab86c592ac4ac253c681a5e',
		'src/project-compiler-contract.virune': 'e8d3736b4d9678538ac0c1708e67015f50ccadfe911cd1bd1ab8c7c9cdacf98a',
	},
	owner: linker,
	fields: initialized,
	roles: {
		[linker + 'importSourceText']: { select: [node + 'children', node + 'id', node + 'kind', node + 'text'] },
		[linker + 'collectDependencies']: { select: [mod + 'nodes', mod + 'path', node + 'kind', node + 'text'] },
		[linker + 'hasPublicPrefix']: { select: [node + 'start', node + 'end'] },
		[linker + 'collectExports']: { select: [mod + 'source', mod + 'nodes', mod + 'path', node + 'kind', node + 'text'] },
		[linker + 'moduleExists']: { select: [mod + 'path'] },
		[linker + 'linkModules']: { select: [mod + 'path'] },
		[linker + 'linkProject']: { init: initialized },
		[contract + 'typedLinkerModules']: { init: initialized },
	},
};
