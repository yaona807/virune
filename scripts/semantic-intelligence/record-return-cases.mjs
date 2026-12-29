// Hand-read dependencies for one result field at a time. No type data,
// summaries or AST inputs. A blank means no formal input. Multiple names
// contribute to one value. Repeated implementations are paired observations.
export const sourceHash = 'b49e8588fec86ecd94c0483f2d684d0714076f01c082ffb6db0191269af63d73';

const named = keys => Object.fromEntries(keys.split(' ').map(key => [key, key]));
const from = (value, keys) => Object.fromEntries(keys.split(' ').map(key => [key, value]));
const fixed = keys => from('', keys);
const diagnostic = names => ({ code: 'code', severity: '', message: 'message', ...named(names) });
const position = named('offset line column');
const span = named('start end');
const token = { kind: 'kind', text: 'text', span: 'start end' };
const semantic = diagnostic('span help');
const node = 'id kind text span children documentation';
const member = 'id declarationId kind name typeIds span';

export const mvp = {};
export const detached = {};

function label(target, file, cases) {
	for (const [name, fields] of Object.entries(cases)) target['src/' + file + '.virune#' + name] = fields;
}
const front = (file, cases) => label(mvp, 'frontend-' + file, cases);

// The scope survey found 72 explicit constructors and 40 forwarders with
// supported whole returns. Together these use 26 MVP modules at 3279cce.
label(mvp, 'model', { span, lexerPosition: position, lexerToken: token });
front('async-await', {
	asyncAwaitDiagnostic: diagnostic('contextId expressionId effect help'),
	fallbackContext: fixed('id kind name isAsync declaredEffects wildcard'),
});
front('control-flow', { flowDiagnostic: diagnostic('functionId nodeId help') });
front('defer-checker', {
	deferDiagnostic: diagnostic('scopeId statementId help'), fallbackScope: fixed('id kind name'),
});
front('effect-checker', {
	effectDiagnostic: diagnostic('functionId effect help'), fallbackFunction: fixed('id name declaredEffects wildcard'),
});
front('ffi', { ffiDiagnostic: diagnostic('entryKind entryId typeId help') });
front('model', {
	frontendPosition: position, frontendSpan: span,
	frontendError: { code: '', severity: '', message: 'message', span: 'valueSpan' },
	position: from('state', 'offset line column'),
	lexAdvance: { index: 'state amount', line: 'state', column: 'state amount' },
	advanceNewLine: { index: 'state width', line: 'state', column: '' },
	token,
});
front('parser-model', {
	parserPosition: position, parserSpan: span, parserDiagnostic: diagnostic('span'), frontendAstNode: named(node),
});

const conversion = {
	fallbackPosition: fixed('offset line column'), fallbackSpan: fixed('start end'),
	convertPosition: from('value', 'offset line column'), convertSpan: from('value', 'start end'),
};
const detail = from('state', 'index baseId nodes diagnostics');
for (const file of ['declaration-parser', 'lambda-parser', 'pattern-parser']) {
	front(file, {
		...conversion,
		withIndex: { ...detail, index: 'index' },
		withNodes: { ...detail, nodes: 'nodes' },
		withDiagnostics: { ...detail, diagnostics: 'diagnostics' },
		advance: detail,
	});
}
const coreKeys = 'index nodes nodeChunks diagnostics commentIndex pendingDocumentation moduleDocumentation significantSeen';
const core = from('state', coreKeys);
front('parser-core', {
	...conversion, stateWith: named(coreKeys),
	withIndex: { ...core, index: 'index' },
	withNodeBuffers: { ...core, nodes: 'nodes', nodeChunks: 'nodeChunks' },
	withDiagnostics: { ...core, diagnostics: 'diagnostics' },
	withComments: { ...core, ...named('commentIndex pendingDocumentation moduleDocumentation') },
	withSignificant: { ...core, significantSeen: 'significantSeen' },
	coreNodeChunk: { accepted: '', root: '', nodes: 'nodes', diagnostics: '' },
	convertDiagnostic: from('value', 'code severity message span'),
	advance: core,
});

front('semantic-model', {
	semanticPosition: position, semanticSpan: span, semanticDiagnostic: semantic,
});
const empty = { fallbackPosition: conversion.fallbackPosition, fallbackSpan: conversion.fallbackSpan };
const convert = { toSemanticSpan: from('value', 'start end') };
const arenaKeys = 'declarations members types instantiations instantiatedMembers diagnostics';
const state = from('state', arenaKeys);
front('semantic', {
	...empty, ...convert, semanticDiagnostic: semantic, semanticArenaDiagnostic: semantic,
	fallbackNode: fixed(node), fallbackMember: fixed(member),
	stateWith: named(arenaKeys),
	withDeclarations: { ...state, declarations: 'values' },
	withMembers: { ...state, members: 'values' },
	withTypes: { ...state, types: 'values' },
	withInstantiations: { ...state, instantiations: 'values' },
	withInstantiatedMembers: { ...state, instantiatedMembers: 'values' },
	withDiagnostics: { ...state, diagnostics: 'values' },
});
front('must-use', {
	...empty, ...convert, fallbackNode: fixed(node),
	fallbackParserPosition: empty.fallbackPosition, fallbackParserSpan: empty.fallbackSpan,
});
front('pattern-coverage', {
	...empty, fallbackMember: fixed(member), caseValue: named('id name'),
	patternError: semantic, invalidSpace: fixed('typeId kind cases'),
});
front('parallel', { parallelDiagnostic: diagnostic('entryId help') });
front('symbol-visibility', {
	fallbackModule: fixed('id name sourceNodeId'),
	fallbackSymbol: fixed('id moduleId space kind name sourceNodeId isPublic isInternal signatureTypeIds'),
	fallbackDefinition: fixed('moduleId space kind name sourceNodeId isPublic isInternal signatureTypes'),
	visibilityDiagnostic: diagnostic('moduleId name help'),
});
front('symbol-scope', { scopeDiagnostic: diagnostic('scopeId name help') });
front('type-operations', { ...empty, operationDiagnostic: semantic });

label(mvp, 'parser', {
	zeroPosition: empty.fallbackPosition, emptyExpressionArena: fixed('chunks tail count'),
	advance: from('cursor', 'tokens index aliases'),
});
label(mvp, 'project-linker', { linkDiagnostic: diagnostic('modulePath specifier') });
label(mvp, 'checker', { zeroSpan: empty.fallbackSpan, emptyMvpModule: fixed('imports functions') });
label(mvp, 'project-emitter', { emitterDiagnostic: diagnostic('sourcePath outputPath') });
label(mvp, 'project-semantic', {
	semanticDiagnostic: diagnostic('modulePath symbolName targetModulePath targetName'),
});
label(mvp, 'project-compiler-contract', {
	...empty,
	linkDiagnostic: { code: 'value', severity: '', message: 'value', sourcePath: 'value', span: '', notes: '' },
	stats: {
		parsedModules: 'counts', reusedParsedModules: 'counts', ...named('checkedModules reusedCheckedModules emittedModules'),
		reusedEmittedModules: '', invalidatedModules: '',
	},
	rejectedLowering: {
		...named('diagnostics checkedModules reusedCheckedModules checks'), modules: '', loweringParses: '', bodies: '',
	},
	sessionCacheV1: {
		deltaReply: '', checkEnabled: 'enabled', parseEnabled: '', bodyEnabled: '', checks: 'checks', loweringParses: '', bodies: '',
	},
	fieldlessDeclaration: {
		recordName: 'name', visibleName: '', fieldName: '', typeReference: 'name', identityLiteral: '',
		declaresEq: 'properties', declaresMustUse: 'properties',
	},
});

// Every labeled MVP body ends in one return. These fields additionally
// require the indicated let definitions, numbered from zero in source order.
export const locals = {};
for (const file of [
	'frontend-declaration-parser', 'frontend-lambda-parser', 'frontend-pattern-parser', 'frontend-parser-core',
	'frontend-semantic', 'frontend-must-use', 'frontend-pattern-coverage', 'frontend-type-operations',
	'project-compiler-contract',
]) label(locals, file, { fallbackSpan: { start: 0, end: 0 } });
label(locals, 'frontend-must-use', { fallbackParserSpan: { start: 0, end: 0 } });
label(locals, 'checker', { zeroSpan: { start: 0, end: 0 }, emptyMvpModule: { imports: 0, functions: 1 } });
label(locals, 'parser', { emptyExpressionArena: { chunks: 0, tail: 1 } });
label(locals, 'project-compiler-contract', { rejectedLowering: { modules: 0 } });

// Separate modules outside the normal entry. Include named inputs to
// library operations structurally. No value folding or loop unrolling.
const report = { code: 'code', severity: '', message: 'message', sourcePath: 'request', span: 'valueSpan' };
const result = { accepted: 'diagnostics', version: 'request', diagnostics: 'diagnostics' };
label(detached, 'project-entry-point', {
	diagnostic: report,
	result: { ...result, entryPath: 'request' },
	missingMainSpan: from('request', 'start end'),
});
label(detached, 'project-public-api', {
	diagnostic: report,
	result: { ...result, sourcePath: 'request' },
	lookupLocalType: from('values name', 'found isPublic'),
	malformed: {
		accepted: 'request message valueSpan', version: 'request', sourcePath: 'request', diagnostics: 'request message valueSpan',
	},
});
label(detached, 'project-import-binding', {
	bindingDiagnostic: {
		code: 'code', severity: '', message: 'message',
		...from('value', 'modulePath targetModulePath specifier importedName localName'),
	},
});
label(detached, 'project-interop-manifest', { diagnostic: diagnostic('specifier') });

// Reserve the first twelve record producers in a fifth unvisited module
// before running the follow-up straight-line comparison. The first seven
// use the same pattern as several entry modules. The last two use match.
export const parser = {};
const keys = 'index nodes diagnostics commentIndex pendingDocumentation moduleDocumentation significantSeen depth';
const prior = from('state', keys);
label(parser, 'frontend-parser', {
	makeState: named(keys),
	withIndex: { ...prior, index: 'index' },
	withNodes: { ...prior, nodes: 'nodes' },
	withDiagnostics: { ...prior, diagnostics: 'diagnostics' },
	withComments: { ...prior, ...named('commentIndex pendingDocumentation moduleDocumentation') },
	withSignificant: { ...prior, significantSeen: 'significantSeen' },
	withDepth: { ...prior, depth: 'depth' },
	...empty,
	fallbackToken: fixed('kind text span'),
	tokenAt: from('tokens index', 'kind text span'),
	commentAt: from('comments index', 'kind text span'),
});
