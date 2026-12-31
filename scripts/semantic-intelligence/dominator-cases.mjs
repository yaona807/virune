// Hand traces on 29dedd14df687527320117ac804283fe2226580f, focusing
// on three recent changes. Only the named calls in the entry closure count.
const file = name => 'src/' + name + '.virune';
export const hashes = {
  [file('main')]: '6291270e543ea3ee9a5b36831e67cec69dc7d31ba5dab86e877dea4a5b257a9e',
  [file('project-compiler-canonical')]: '2c839d89769f2d5e331e301e1a064580fb6a131582eb6fc5f30273d0b7bfe93f',
  [file('project-compiler-contract')]: 'd825606711ff987846bed314c327481c181557fbd379b3fd509a0af790b93926',
  [file('frontend-ffi')]: '00eb964e0960b461981ca8e37d9aeaefd90957b96629979968cc06d7d4d16e9f',
  [file('frontend-parser-core')]: '6145151d0caa7c5f2e1d2dfff41382ce2012de59b45a6adc389b135436f7e0d4',
  [file('frontend-parser-model')]: 'f657499f9a35b3bcaf5b4f9d0b2f5c95d5165356d195a9c1cc3963cc4eac6e57',
  [file('checker')]: '57368088ec1471aa579c24baa511ff1ad3318836e65d423c5fc3dcc34983f2fe',
  [file('builtin-names')]: '22580987da9ba51e0f89fd83ef4aaccd4890033c9297592aa6389f53368a3037',
};

const id = module => name => file(module) + '#' + name;
const main = id('main'), canonical = id('project-compiler-canonical');
const project = id('project-compiler-contract'), ffi = id('frontend-ffi');
const core = id('frontend-parser-core'), model = id('frontend-parser-model');
const check = id('checker'), builtin = id('builtin-names');

// Alternating function and caller line. A null means that there is no
// particular site between those two unavoidable functions. They need
// not call one another directly. Keep both endpoints out of the score.
function trace(from, ...steps) {
  const sites = [], chain = [from];
  for (let i = 0; i < steps.length; i += 2) {
    const line = steps[i], callee = steps[i + 1];
    if (line !== null) sites.push({ caller: chain.at(-1), line, callee });
    chain.push(callee);
  }
  return { from, to: chain.at(-1), functions: chain.slice(1, -1), sites };
}

const compile = project('compileProjectWithFrontend');
const placement = project('moduleFfiPlacementDiagnostics');
const keyword = project('unsafeKeywordDiagnostics');
const directory = ffi('inFfiDirectory');
const parse = core('parseModule');
const members = model('documentFrontendMembers');
const operand = check('checkDebugOperand');
const missing = check('missingDebug');
const component = check('missingDebugComponent');
const supports = check('builtinSupportsDebug');
const inputs = check('recoverCallInputs');

export const questions = [
  // #1149. Two callers into the directory check. The module and extern
  // branches also invoke the same diagnostic function at different sites.
  trace(main('compileProjectMvp'), 44, canonical('compileProjectMvpCanonicalJson'),
    5, project('compileProjectMvpJson'), 4342, compile, 6259, placement, null, directory),
  trace(main('compileProjectCheckedV4'), 66, canonical('compileProjectCheckedCanonicalJsonV4'),
    25, project('compileProjectCheckedFrontendV4'), 4417, project('compileCheckedFrontendVersion'),
    4434, project('compilePreparedFrontend'), 4508, compile, 6259, placement, 4570, ffi('unsafeModulePlacement')),
  trace(compile, 6259, placement, null, keyword),
  trace(placement, null, keyword, 4557, project('sourceDiagnostic')),
  trace(placement, 4576, ffi('unsafeExternPlacement')),
  trace(placement, null, directory),
  trace(main('checkFrontendFfiContract'), 136, ffi('checkFrontendFfiJson'), 575, ffi('checkFrontendFfi'),
    563, ffi('buildExterns'), null, directory),
  trace(ffi('buildExterns'), 468, ffi('unsafeModulePlacement')),
  trace(ffi('unsafeExternPlacement'), 427, directory),
  { from: keyword, to: directory, unlinked: true },

  // #1153. Several calls to comment accessors. documentMemberNodes
  // recurses through two different calls before it can construct a node.
  trace(main('parseFrontendContract'), 76, core('parseFrontendCore'), 2833, parse,
    2756, core('documentationGroups'), 361, core('documentationLines')),
  trace(parse, 2756, core('documentationGroups'), null, core('documentationCommentAt')),
  trace(parse, null, core('ingestCommentsBefore'), 373, model('documentationBefore')),
  trace(parse, null, core('takeDocumentation'), 377, model('declarationDocumentation')),
  trace(parse, null, model('documentationGroupAt')),
  trace(parse, null, model('duplicateDocumentation')),
  trace(core('parseFrontendCore'), 2833, parse, 2822, members,
    371, model('nestedDocumentationTargets'), 344, model('recordBodyHasSyntaxError')),
  trace(parse, 2822, members, null, model('documentedNodeAt')),
  trace(members, 403, model('documentMemberNodes'), 268, model('frontendAstNode')),
  trace(core('ingestCommentsBefore'), 373, model('documentationBefore'), null, model('documentationGroupAt')),
  { from: model('documentationGroupAt'), to: parse, unlinked: true },

  // #1160. Recovery can call checkDebugOperand directly or via expression
  // checking and checkDebugFormatCall. Only one way into the recursive
  // component test remains on first arrival, despite its self call.
  trace(check('recoverCalleeErrors'), 6441, check('recoverCalleeAt'), null, inputs,
    null, operand, 4656, missing, 4604, component, 4631, supports),
  trace(check('recoverCalleeAt'), null, inputs, null, operand),
  trace(inputs, null, operand, 4656, missing),
  trace(check('checkDebugFormatCall'), 4643, operand, 4656, missing, 4604, component),
  trace(operand, 4656, missing, 4604, component, 4631, supports),
  trace(missing, 4604, component, 4631, supports, 4636, builtin('isFixedIntegerNamespace')),
  trace(component, null, builtin('builtinGenericTypeArity')),
  trace(component, 4631, builtin('builtinSourceTypeArity'), 42, builtin('builtinTypeApplicationArity'),
    26, builtin('builtinDeclaredTypeArity')),
  { from: supports, to: component, unlinked: true },
];
