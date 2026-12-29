// Hand-read uses of Eq. A reference to a type need not compare it.
// A comparison of a container can depend on a type never spelled at the site.
export const example = {
	'a.virune': `pub record Ticket derives Eq {
	id: Int
}
pub fn current() -> Ticket => Ticket { id: 1 }
`,
	'b.virune': `pub record Ticket derives Eq {
	id: Int
}
`,
	'bridge.virune': 'pub import { Ticket as Primary, current } from "./a.virune"\n',
	'main.virune': `import { Primary, current } from "./bridge.virune"
import { Ticket as Other } from "./b.virune"

type Cache = List<Primary>
newtype Boxed = Primary

record Pair derives Eq {
	first: Primary
	next: Primary?
	last: Other
}

enum Message derives Eq {
	Loaded(Pair)
	Failed(Other)
	Idle
}

record Bag derives Eq {
	entries: Cache
	more: (List<Other>, Primary?)
}

record Tree derives Eq {
	label: Primary
	children: List<Tree>
}

record Log {
	item: Other
}

fn matchTags(x: Primary, y: Other) -> Bool => x == x && y != y
fn quiet(x: Primary, y: Other) -> Bool => x.id == y.id
fn hidden() -> Bool => current() == current()
fn boxed(a: Boxed, b: Boxed) -> Bool => a == b
fn list(xs: Cache, ys: Cache) -> Bool => xs != ys
fn deep(x: List<Result<Primary?, Other>>) -> Bool => x == x
fn changed(x: Pair, y: Pair) -> Bool => x != y
fn inspect(x: Message) -> Bool => x == x
fn same(x: Bag) -> Bool => x == x
fn read(log: Log) -> Bool => log.item == log.item
test "inferred" {
	expect(current() == current())
}
`,
};

// One row per provider. List owners which need the provider's Eq and
// source lines with a comparison needing it (including a test).
export const exampleUses = {
	'a.virune#Ticket': [['Bag', 'Pair', 'Tree'], [33, 35, 36, 37, 38, 44]],
	'b.virune#Ticket': [['Bag', 'Message', 'Pair'], [33, 38, 42]],
	'main.virune#Pair': [['Message'], [39]],
	'main.virune#Message': [[], [40]],
	'main.virune#Bag': [[], [41]],
	'main.virune#Tree': [[], []],
};

// All Eq providers in selfhost/kernel/src/main.virune. The comparisons
// in that module and its tests are of primitives.
export const kernelUses = {
	SourcePosition: ['KernelModel', 'SourceSpan'],
	SourceSpan: ['Diagnostic', 'KernelModel', 'NodeEntry', 'Token'],
	TokenKind: ['Token'],
	Token: ['KernelModel'],
	DiagnosticSeverity: ['Diagnostic'],
	Diagnostic: ['KernelModel'],
	NodeId: ['NodeEntry'],
	SymbolId: ['SymbolEntry'],
	TypeId: ['TypeEntry'],
	StringId: ['StringEntry'],
	NumberId: ['NumberEntry'],
	NodeEntry: ['KernelModel'],
	SymbolEntry: ['KernelModel'],
	TypeEntry: ['KernelModel'],
	ModelError: [],
	StringEntry: ['StringTable'],
	NumberEntry: ['NumberTable'],
	StringTable: ['CanonicalTables', 'KernelModel'],
	NumberTable: ['CanonicalTables', 'KernelModel'],
	KernelModel: [],
	ArenaProbe: [],
	CanonicalTables: [],
};

// Among the first eight types in selfhost/mvp/src/frontend-model.virune.
// Comparisons are in that file, then src/frontend-lexer.spec.virune.
export const frontendUses = {
	FrontendPosition: [['FrontendSpan'], [], []],
	FrontendSpan: [['FrontendComment', 'FrontendDiagnostic', 'FrontendToken'], [], []],
	FrontendTokenKind: [['FrontendToken'], [
		'kind == FrontendTokenKind.IntLiteral',
		'value.kind != FrontendTokenKind.NewLine',
		'value.kind == FrontendTokenKind.EndOfFile',
		'lexTokenAt(tokens, index).kind != FrontendTokenKind.NewLine',
		'value.kind == FrontendTokenKind.NewLine',
		'value.kind == FrontendTokenKind.NewLine',
		'value.kind == FrontendTokenKind.NewLine',
	], []],
	FrontendCommentKind: [['FrontendComment'], ['kind == FrontendCommentKind.Ordinary'], []],
	FrontendToken: [['FrontendLexResult'], [], [
		'unpackFrontendTokens(value.texts, value.metadata) == tokens',
		'List.concat(first, rest) == tokens',
	]],
	FrontendComment: [['FrontendLexResult'], [], []],
	FrontendDiagnostic: [['FrontendLexResult'], [], []],
	FrontendLexResult: [[], [], []],
};
