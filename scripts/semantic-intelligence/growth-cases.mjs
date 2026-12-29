// Read the parent and the actual edit before running the predictor.
// Only explicit construction, counted once per enclosing function. A
// constructor moved into a new helper is a different head target.
// The hash covers virune.json and the top-level src/*.virune files of
// the parent MVP. There is one selected declaration per historical PR.
const context = ['checkExpectedMatchArm', 'checkPattern', 'checkMatchArm', 'checkBlock', 'checkFor', 'checkWhile', 'checkFunction']
	.map(name => 'src/checker.virune#' + name);
const contract = 'src/project-compiler-contract.virune#';
const parser = 'src/parser.virune#';
const session = [contract + 'sessionCacheV1', contract + 'compileProjectCheckedFrontendV2'];

export const history = [
	{
		pr: 956, owner: 'src/checker.virune#CheckContext', field: 'projectDiagnostics',
		base: 'db06725b75fa725b45ec022e1938b23d9fc055bb', head: 'bd52ede9893590bdca664dc27d97d20bdcdd4d29',
		sha256: '18e55ac848638b2f8fcf31b9d93127a43b53e4ab96810029dc8dc977e723ec31',
		before: context,
	},
	{
		pr: 1046, owner: 'src/project-compiler-contract.virune#ProjectSessionCache', field: 'deltaReply',
		base: '27f0b897372e5c1d3f86d987e9d102004eabc534', head: 'db06725b75fa725b45ec022e1938b23d9fc055bb',
		sha256: '17f7f926950f4e260530d25f37d5e1de42fd37a62a5de6ec9800d17a4aa7e9e0',
		before: [...session, contract + 'compileProjectCheckedFrontendV3'],
		after: [...session, contract + 'compileCheckedFrontendVersion'],
	},
	{
		pr: 1066, owner: 'src/checker.virune#CheckContext', field: 'validationTypeArities',
		base: 'ecae25457638b83bce0463a61ad16282c2456172', head: '1733941ec46c7ba87d963786f31d47f17cb1d2bb',
		sha256: '91794e31c3eda4c7f7be5556c1a0b5a0e6e33f9b319da4b6d3e7b50b72c54d03',
		before: context,
	},
	{
		pr: 1034, owner: 'src/checker.virune#CheckContext', field: 'declarations',
		base: '723bcbcb330b073890d90fb8e0d1f33c83b88577', head: '51b718b0fd60a057f47d2102558291375a652a36',
		sha256: '53ffa154e806704faae4e1eb54d4416ad613b0bd971e2894e67c43084cf2d988',
		before: context,
	},
	{
		pr: 987, owner: 'src/checker.virune#MvpLocalRecordField', field: 'visibleName',
		base: 'd1db7dda7ed59f35423878f09aa09e0edbecfa01', head: '8b0c652e399a57e2d078cb6195462847164fc312',
		sha256: '41df68ae50b6d787986dfc0495cb58f8e4d87accb4b21af5bb5d33cfbd4e75e3',
		before: ['scopedRecordFieldsInModule', 'emptyRecordFacts', 'localFieldsFromRecord'].map(name => contract + name),
	},
	{
		pr: 919, owner: 'src/project-compiler-contract.virune#ProjectSessionCache', field: 'bodyEnabled',
		base: '6ec836e13a606d4cca35fdba49309eadfedbd2b1', head: '58fcabe73e9ea549537d68de936d48bafe8e08b8',
		sha256: '5c7ff7c6dc4914b930fa3d8c717999b771b3d51c32b9fbe6293d4d5622d5ee87',
		before: session,
		after: [...session, contract + 'compileProjectCheckedFrontendV3'],
	},
	{
		pr: 862, owner: 'src/frontend-parser-core.virune#CoreState', field: 'nodeChunks',
		base: 'd276855b1080bafcef4f84cb0e5e0c7089e71f7a', head: 'bfa7ea4ec90233896b4ec78eb1f3717a5611d382',
		sha256: 'f0d7a2a0a16ff64d139581bbe8ce89550f9087ad3a7f769a34a05f2c04e05340',
		before: ['stateWith', 'mergePatternValue', 'mergeLambdaHeaderValue', 'mergeTypeReference', 'mergeDetailedDeclaration', 'parseModule']
			.map(name => 'src/frontend-parser-core.virune#' + name),
	},
	{
		pr: 787, owner: 'src/parser.virune#Cursor', field: 'aliases',
		base: 'c0125d428ac5dfd555889f11b8c85cfe9f62d3bc', head: '63c165bae505bc3f5d2e9d2d96d987e7bd7a8d02',
		sha256: '181683d909734c7c6b16991984e1f604a0b00e8fcf708f9297e9d69cc3a0dc20',
		before: [parser + 'advance', parser + 'parseModule'],
	},
	{
		pr: 775, owner: 'src/model.virune#MvpFunction', field: 'isAsync',
		base: '6c22a5083fb75ba98cdc4a56754beae983b8974e', head: 'b3aa53acd502c4099e193ca3ef90ae354b1e851a',
		sha256: 'baf7ffe42a5e703c4e346f6b1936fcfee3d3e97cb743c6feafba4519cc23c92b',
		before: [parser + 'parseFunction', contract + 'importedSignatures'],
	},
	{
		pr: 773, owner: 'src/checker.virune#CheckContext', field: 'localRecordFields',
		base: 'c91b9f2f164ca3b43bf32538139f02bdbb40b8cb', head: 'd58384a3673b9296e8f7c364f714975efa4cb848',
		sha256: '947236af0cb7fa4f4a75561cdcef4c157046f26296df23f914d22c1500be5821',
		before: context,
	},
	{
		pr: 768, owner: 'src/emitter.virune#EmitContext', field: 'projectRuntimeVariants',
		base: '2fd0483b5552c30562b76294e8a9bc28b64076db', head: '627269bfe63490174667d25cbfb3542dae1ee15e',
		sha256: '372b122657ce764190cf4af4984c8f840f9f7e41a805dc82fabfdf14fcc2584f',
		before: ['src/emitter.virune#emitMvp'],
	},
	{
		pr: 897, owner: 'src/project-compiler-contract.virune#DirectImportedBinding', field: 'targetPath',
		base: '200ab498bf59ce66dab36ab5b6ccd341c1bcc35e', head: '67ceebefcecc45968828546a83d9da01bcba6b26',
		sha256: '8117ea8e6fcf599d355139fe271b0a766520bb630516f162aa4e631050470674',
		existing: true,
	},
	{
		pr: 870, owner: 'src/parser.virune#ParsedExpression', field: 'expressions',
		base: '3622419ba6d109994751fc902016f90cf30f428d', head: '70a03d87f980d266d6521fe66a1e977f95e324ba',
		sha256: 'f49c729a153b91f1324c273d728bee4ade26860ba83c7c080848746f49eab52c',
		existing: true,
	},
];

// The new field is absent. A fresh check is expected to point to the
// outer named function, including construction inside a nested lambda.
export const sample = {
	'left.virune': `pub record Row { name: String, count: Int }
pub fn make(name: String) -> Row => Row { name, count: 0 }
`,
	'bridge.virune': 'pub import { Row as Item } from "./left.virune"\n',
	'main.virune': `import { Item as Part } from "./bridge.virune"
record Row { name: String, count: Int }
record Empty {}
fn other() -> Row => Row { name: "a", count: 1 }
fn local(name: String) -> Part => Part { count: 1, name }
fn twice(n: Int) -> Part => if n > 0 then Part { name: "a", count: n } else Part { name: "b", count: n }
fn same(x: Part) -> Part => x with { name: x.name, count: x.count }
fn matchPart(x: Part) -> Int => match x { Part { count: n, ... } => n }
fn later() -> fn (Int) -> Part => fn (n: Int) => Part { name: "x", count: n }
fn empty() -> Empty => Empty {}
fn unrelated() -> String => "Row { count: 2 }"
`,
};

export const sampleTargets = [
	['left.virune#Row', ['left.virune#make', 'main.virune#local', 'main.virune#twice', 'main.virune#later']],
	['main.virune#Row', ['main.virune#other']],
	['main.virune#Empty', ['main.virune#empty']],
];
