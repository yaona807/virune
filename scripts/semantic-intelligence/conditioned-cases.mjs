// Hand-read at a499acbb0ec832bc37c26da30c48b75b00547e39. A position
// is the source line and the local spelling of a named call, with
// multiplicity. Unspecified inputs can vary. Count only the first
// activation of the selected function, not calls inside the callees.
export const expectedSources = {
	'builtin-names': '22580987da9ba51e0f89fd83ef4aaccd4890033c9297592aa6389f53368a3037',
	'frontend-model': '7b055728ba84d393030406a7606d071eff74b1c2ec67c8c1902b0bacaff7d0c9',
	'frontend-parser-core': '6145151d0caa7c5f2e1d2dfff41382ce2012de59b45a6adc389b135436f7e0d4',
	'frontend-parser-model': 'f657499f9a35b3bcaf5b4f9d0b2f5c95d5165356d195a9c1cc3963cc4eac6e57',
	'frontend-pattern-coverage': '116b3c759dd8d49e57d547d4da84ffc10e8741836081b01ea4f324aebcdcdae8',
	'project-compiler-contract': 'd825606711ff987846bed314c327481c181557fbd379b3fd509a0af790b93926',
	checker: '5964db7f231c1d837fe02f0b189920b208f6e8da9532671ac84fb1da4d596f88',
	parser: 'c1771641de9fc263b6760de1b62c5155b7261a22b31f14ef1db4cf36398efd65',
};

const questions = [];
function ask(group, file, name, facts, ...expected) {
	questions.push({ group, file, name, facts, expected });
}

// Selected during exploratory work on scalar argument conditions.
const scalar = 'scalar';
ask(scalar, 'builtin-names', 'builtinSourceTypeArity', { name: 'Future' });
ask(scalar, 'builtin-names', 'builtinSourceTypeArity', { name: 'List' }, '42 builtinTypeApplicationArity');
ask(scalar, 'builtin-names', 'builtinSourceReferenceArity', { name: 'Int' });
ask(scalar, 'builtin-names', 'builtinSourceReferenceArity', { name: 'Map' }, '50 builtinSourceTypeArity');
ask(scalar, 'builtin-names', 'isSupportedQualifiedNamespace', { name: 'Url' });
ask(scalar, 'builtin-names', 'isSupportedQualifiedNamespace', { name: 'UInt32' }, '86 isFixedIntegerNamespace');
ask(scalar, 'frontend-model', 'numberCharacterAllowed', { value: '_' });
ask(scalar, 'frontend-model', 'numberCharacterAllowed', { base: 'hex' }, '219 isHexDigit');
ask(scalar, 'frontend-model', 'numberCharacterAllowed', { base: 'binary' }, '222 isBinaryDigit');
ask(scalar, 'frontend-model', 'numberCharacterAllowed', { base: 'other' }, '224 isAsciiDigit');
ask(scalar, 'checker', 'genericJsonFunctionType', { qualifiedName: 'Json.decode' }, '4243 typeFromName', '4245 typeName');
ask(scalar, 'checker', 'genericJsonFunctionType', { qualifiedName: 'Json.encode' }, '4243 typeFromName', '4248 typeName');
ask(scalar, 'checker', 'genericJsonFunctionType', { qualifiedName: 'Other' }, '4243 typeFromName');

// Partial inputs on other functions. Leave records, lists and tokens free.
const flag = 'flag';
const contract = 'project-compiler-contract';
ask(flag, contract, 'signatureIsPublic', { standalone: true }, '1919 publicPrefixAt');
ask(flag, contract, 'signatureIsPublic', { standalone: false }, '1921 hasDirectProjectExport');
ask(flag, contract, 'sessionCacheV1', { enabled: true });
ask(flag, 'frontend-pattern-coverage', 'appendMissing', { wildcard: true });
ask(flag, 'frontend-pattern-coverage', 'appendMissing', { wildcard: false }, '417 containsInt');
ask(flag, 'checker', 'assignableValue', { allowOptional: false }, '5224 typesCompatible');
ask(flag, 'checker', 'assignableValue', { allowOptional: true },
	'5224 typesCompatible', '5236 checkerOptionalElementType', '5237 assignableValue');

const stop = ['458 atEnd', '458 currentKind', ...Array(7).fill('464 isText')];
ask(flag, 'frontend-parser-core', 'expressionStop', { stopAtBrace: true }, ...stop, '461 isText');
ask(flag, 'frontend-parser-core', 'expressionStop', { stopAtBrace: false }, ...stop);

const doc = 'frontend-parser-model';
const previous = ['208 inlineDocumentation', '212 unattachedDocumentation'];
ask(flag, doc, 'declarationDocumentation', { supported: true }, '208 inlineDocumentation', '212 duplicateDocumentation');
ask(flag, doc, 'declarationDocumentation', { supported: false, keyword: 'import' }, ...previous, '220 unsupportedDocumentation');
ask(flag, doc, 'declarationDocumentation', { supported: false, keyword: 'async' }, ...previous, '224 unsupportedDocumentation');
ask(flag, doc, 'declarationDocumentation', { supported: false, keyword: 'other' }, ...previous, '227 unattachedDocumentation');

const prefix = [
	'288 skipNewLines', '288 expectText', '289 tokenAt', '291 parseType', '293 skipNewLines',
	'294 tokenAt', '297 skipNewLines', '297 advance',
];
ask(flag, 'parser', 'parseTypeGroup', { callable: true }, ...prefix,
	'301 expectText', '302 parseType', '302 skipNewLines', '302 expectText', '305 typeName', '309 typeName');
ask(flag, 'parser', 'parseTypeGroup', { callable: false }, ...prefix,
	'313 parseError', '313 tokenAt', '316 expectText', '317 makeTupleType');

// Known limits. Map has arity two, Int has no generic arity (builtin-names,
// lines 2–10). The string signature dispatch in #1156 uses a match.
const limits = 'limits';
ask(limits, contract, 'predeclaredProjectTypeName', { name: 'Future' });
ask(limits, contract, 'predeclaredProjectTypeName', { name: 'Map' }, '6057 builtinGenericTypeArity');
ask(limits, contract, 'predeclaredProjectTypeName', { name: 'Int' }, '6057 builtinGenericTypeArity', '6057 isBuiltinDataTypeName');
ask(limits, 'checker', 'stringSignature', { name: 'String.length' }, '313 runtimeSignature');
ask(limits, 'checker', 'stringSignature', { name: 'String.normalizeNfkd' }, '331 runtimeSignature');
ask(limits, 'checker', 'stringSignature', { name: 'Other' });

export { questions };
