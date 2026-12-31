// Hand-read git diffs for selfhost/mvp/src. Count edits within named
// functions (including signatures), including additions and deletions.
// Exclude imports, type declarations, blank lines between declarations and
// non-Virune files. Each touched function present before the change is a
// separate seed. All other touched functions are the co-edit targets.
// These are observations of editing, not labels of runtime behavior.
const contract = name => 'src/project-compiler-contract.virune#' + name;
const checker = name => 'src/checker.virune#' + name;
const linker = name => 'src/project-linker.virune#' + name;

// A different question, traced by following calls in main.virune through
// project-compiler-canonical and project-compiler-contract. The MVP path
// goes straight to compileProjectWithFrontend. The others pass through
// compilePreparedFrontend, and V3/V4 also use compileCheckedFrontendVersion
// in the later linker case. No other main.virune functions reach these sites.
const projectRoots = [
	'compileProjectMvp', 'compileProjectFrontendV1', 'compileProjectCheckedV1',
	'compileProjectCheckedV2', 'compileProjectCheckedV3',
];
const laterRoots = [...projectRoots, 'compileProjectCheckedV4'];

export const cases = [
	{
		pr: 970, kind: 'arity diagnostic span',
		base: '82b70e9f8b7700ef03589a1e8f0a7a56855521bd',
		head: '8e351dfbe59a1c6944e3f2c5234f2f77f0b57e5c',
		modified: [contract('lowerProjectSources')],
		probes: [
			{ target: contract('lowerProjectSources'), base: projectRoots, head: projectRoots },
		],
	},
	{
		pr: 978, kind: 'return mismatch location',
		base: '946c963fdce784665985fc633a19f06127dc95a2',
		head: '2eeefbebbb43b35485eabf0dc72fbc8925e7bb77',
		modified: [checker('checkReturn'), contract('returnMismatchDiagnostics')],
		added: [checker('checkReturnedExpression')],
		probes: [
			{ target: contract('returnMismatchDiagnostics'), base: projectRoots, head: projectRoots },
		],
	},
	{
		pr: 1026, kind: 'typed linker handoff',
		base: 'bd52ede9893590bdca664dc27d97d20bdcdd4d29',
		head: '19fc3c0a8b56004b051e2f7dcb318e3fa130816d',
		modified: [
			contract('compileProjectWithFrontend'),
			...['importSourceText', 'collectDependencies', 'hasPublicPrefix', 'collectExports',
				'moduleExists', 'resolveViruneImport', 'graphDiagnostics', 'linkProject'].map(linker),
		],
		added: [contract('typedLinkerModules'), linker('linkModules')],
		removed: [contract('linkerModules')],
		probes: [
			// The JSON adapter still exists after this edit. It no longer
			// lies on the direct path from the project entry points.
			{ target: linker('linkProjectJson'), base: laterRoots, head: [] },
			{ target: linker('linkModules'), base: null, head: laterRoots },
		],
	},
	{
		pr: 1076, kind: 'formatting control',
		base: 'f8787dbd88723e1cd9030573d2406ac53be6f583',
		head: '0c79726c9d29f950980b8a006d3d644a39192507',
		modified: [
			...['checkInferredValidation', 'checkValidationCollect', 'checkReturnedExpression'].map(checker),
			'src/model.virune#decomposeMvpTypeSpelling', 'src/model.virune#validationArgumentName',
			'src/parser.virune#parseBaseType',
			...['checkerTypeArities', 'standaloneMvpDiagnostic', 'checkStandaloneValidationJson'].map(contract),
		],
		probes: [],
	},
	{
		pr: 1077, kind: 'record field diagnostics',
		base: '831ed9dd0f12292ffd9fe98cd2a8a00e8a2d815c',
		head: '90572d5751bb6e361304a9872a6aef5d78fbacc7',
		modified: [
			checker('failedReturnDiagnostics'), checker('checkStatement'),
			contract('lowerProjectSources'), contract('recordEntryDiagnostics'),
		],
		added: [
			...['invalidFieldOperand', 'binaryFieldDiagnostics', 'failedValueDiagnostics',
				'valueStatementDiagnostics'].map(checker),
			contract('recordDiagnosticSpan'),
		],
		probes: [
			{ target: contract('lowerProjectSources'), base: projectRoots, head: projectRoots },
		],
	},
];
