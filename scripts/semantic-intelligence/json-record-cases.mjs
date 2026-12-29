// Expected record definitions from reading the sources. Each row is a
// conversion, including when one function contains both directions.
export const example = {
	'model.virune': `pub record Entry derives Json {
	@jsonName("external")
	value: String
}
pub fn item() -> Entry => Entry { value: "a" }
`,
	'bridge.virune': 'pub import { Entry as Remote, item } from "./model.virune"\n',
	'main.virune': `import { Remote as Stored, item } from "./bridge.virune"

record Entry derives Json { value: String }
type Alias = Stored
enum Change derives Json {
	Created(List<Alias>)
	Deleted
}
record Batch derives Json {
	current: Entry
	updates: List<Change>
}
record Row derives Json { data: Batch? }

fn read(raw: Unknown) -> Result<Row, List<JsonError>> => Json.decode<Row>(raw)
fn write(v: Row) -> Result<String, List<JsonError>> => Json.encode(v)
fn pack() -> Result<String, List<JsonError>> => Json.encode(item())
fn primitive(v: Entry) -> Result<String, List<JsonError>> => Json.encode(v.value)
fn local(v: Entry) -> Result<String, List<JsonError>> => Json.encode<Entry>(v)
fn remote(v: Stored) -> Result<String, List<JsonError>> => Json.encode<List<Stored>>([v])
fn swap(raw: Unknown, v: Entry) -> Result<String, List<JsonError>> {
	let decoded = Json.decode<Stored>(raw)?
	return Json.encode<Entry>(v)
}
fn multiple(v: Stored, w: Entry) -> Result<String, List<JsonError>> {
	let first = Json.encode(v)?
	return Json.encode(w)
}
fn parse(s: String) -> Result<Unknown, List<JsonError>> => Json.parse(s)
`,
};

const here = 'main.virune#Entry';
const there = 'model.virune#Entry';
const row = ['main.virune#Row', 'main.virune#Batch', here, there];
export const small = [
	['read', 'decode', row],
	['write', 'encode', row],
	['pack', 'encode', [there]],
	['primitive', 'encode', []],
	['local', 'encode', [here]],
	['remote', 'encode', [there]],
	['swap', 'decode', [there]],
	['swap', 'encode', [here]],
	['multiple', 'encode', [there]],
	['multiple', 'encode', [here]],
];

const tables = ['StringTable', 'StringEntry', 'StringId', 'NumberTable', 'NumberEntry', 'NumberId'];
const model = ['KernelModel', 'SourcePosition', 'SourceSpan', 'Token', 'Diagnostic',
	'NodeEntry', 'NodeId', 'SymbolEntry', 'SymbolId', 'TypeEntry', 'TypeId', ...tables];
export const kernel = [
	['encodeCanonicalTables', 'encode', ['CanonicalTables', ...tables]],
	['decodeKernelModel', 'decode', model],
	['encodeCanonicalKernelModel', 'decode', model],
	['encodeCanonicalKernelModel', 'encode', model],
].map(([name, op, keys]) => [name, op, keys.map(key => 'src/main.virune#' + key)]);

const span = ['src/model.virune#MvpPosition', 'src/model.virune#MvpSpan'];
export const mvp = {
	'src/frontend-lexer.virune': [
		['lexFrontendJson', 'encode', ['LexResult', 'Token', 'Comment', 'Span', 'Position', 'Diagnostic']
			.map(kind => 'src/frontend-model.virune#Frontend' + kind)],
	],
	'src/project-entry-point.virune': [
		['validateProjectEntryPointJson', 'decode', ['src/project-entry-point.virune#ProjectEntryPointRequest', ...span]],
		['validateProjectEntryPointJson', 'encode', ['src/project-entry-point.virune#ProjectEntryPointResult',
			'src/project-entry-point.virune#ProjectEntryPointDiagnostic', ...span]],
	],
};
