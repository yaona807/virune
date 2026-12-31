// Before running the experiment, trace calls from the Virune sources by
// hand. Count every callee site once per question, including parallel sites
// and recursion before first reaching the target. A repeated line denotes
// two different calls on that line. Do not count unresolved calls as links.
const modulePath = name => 'src/' + name + '.virune';
const main = modulePath('main');
const canonical = modulePath('project-compiler-canonical');
const contract = modulePath('project-compiler-contract');
const linker = modulePath('project-linker');
const link = name => linker + '#' + name;
const at = (path, ...lines) => lines.map(line => path + ':' + line);
const sites = (...lines) => at(linker, ...lines);
const candidate = 'candidateViruneImportPath';

function local(from, to, avoid, expected) {
	return { from: link(from), to: link(to), avoid: link(avoid), expected };
}

// c3e54bd8592befc2fe5464a6c73191dace8fb10c. Keep the location labels tied
// to their sources. The first two questions cross four modules.
export const sources = {
	[main]: '6291270e543ea3ee9a5b36831e67cec69dc7d31ba5dab86e877dea4a5b257a9e',
	[canonical]: '2c839d89769f2d5e331e301e1a064580fb6a131582eb6fc5f30273d0b7bfe93f',
	[contract]: 'e8d3736b4d9678538ac0c1708e67015f50ccadfe911cd1bd1ab8c7c9cdacf98a',
	[linker]: 'fcb1f1d624f0149a4027fc95d3370977259a6b771ab86c592ac4ac253c681a5e',
};

const viaImports = [609, 445, 506];
const viaDiagnostics = [617, 574];
const viaDirectory = [199, 212, 219, 177, 125, 110];
const viaNormalization = [227, 158];
const viaQuotes = [609, 440, 140, 140];

export const questions = [
	{
		from: main + '#compileProjectMvp', to: link('collectExports'), avoid: link('linkProject'),
		expected: [...at(main, 44), ...at(canonical, 5), ...at(contract, 4336, 6161), ...sites(612)],
	},
	{
		from: main + '#compileProjectCheckedV4', to: link(candidate), avoid: link('graphDiagnostics'),
		expected: [...at(main, 66), ...at(canonical, 25), ...at(contract, 4411, 4428, 4502, 6161), ...sites(...viaImports)],
	},
	local('linkModules', candidate, 'graphDiagnostics', sites(...viaImports)),
	local('linkModules', candidate, 'collectDependencies', sites(...viaDiagnostics)),
	local('linkModules', 'charAt', candidate, sites(...viaQuotes)),
	local('linkModules', 'charAt', 'unquote', sites(...viaImports, ...viaDiagnostics, ...viaDirectory, ...viaNormalization)),
	local('linkModules', 'charAt', 'directory', sites(...viaQuotes, 445, 506, ...viaDiagnostics, ...viaNormalization)),
	local(candidate, 'charAt', 'directory', sites(...viaNormalization)),
	local(candidate, 'charAt', 'normalizeInteriorDotSegments', sites(...viaDirectory)),
	local('linkModules', 'dependencyAt', 'collectDependencies', sites(616, 343, 335, 297, 298, 294, 305, 306, 316, 320)),
	local('linkModules', 'dependencyAt', 'sortDependencies', []),
	local('linkModules', 'collectExports', 'canonicalDependencies', sites(612)),
	local('linkProjectJson', 'collectExports', 'linkProject', []),
	local('linkProject', 'collectExports', 'linkModules', []),
];

// Held separately from the current examples. #910 added an alternative
// route with the same length as the one through directory. This arbitrary
// boundary is a probe, not an architectural requirement of the linker.
export const history = {
	base: { [linker]: 'f6271c6db9a9b0d567111a69acbc3ad09f2235345b90859e873a0e73fc0abd2b' },
	head: { [linker]: '904785a228f0762e25b58300072b9ad9dce31c11a6c747244109bacdfc5fd414' },
	before: local(candidate, 'charAt', 'directory', []),
	after: local(candidate, 'charAt', 'directory', sites(185, 158)),
};
