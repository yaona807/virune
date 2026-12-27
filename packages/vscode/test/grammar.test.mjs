import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const grammarUrl = new URL('../syntaxes/virune.tmLanguage.json', import.meta.url);
const languageConfigurationUrl = new URL('../language-configuration.json', import.meta.url);
const tokensUrl = new URL('../../compiler/src/syntax/tokens.ts', import.meta.url);
const packageUrl = new URL('../package.json', import.meta.url);

const readJson = async url => JSON.parse(await readFile(url, 'utf8'));

test('TextMate grammar registers the Virune source scope', async () => {
	const grammar = await readJson(grammarUrl);
	assert.equal(grammar.scopeName, 'source.virune');
	assert.ok(Array.isArray(grammar.patterns));
	assert.ok(grammar.patterns.length > 0);
});

test('TextMate grammar contains every compiler keyword', async () => {
	const [grammarText, tokensText] = await Promise.all([
		readFile(grammarUrl, 'utf8'),
		readFile(tokensUrl, 'utf8'),
	]);
	const keywords = [...tokensText.matchAll(/keyword\('[^']+', \/([a-z]+)\\b\/\)/gu)].map(match => match[1]);
	assert.ok(keywords.length > 0);
	for (const keyword of keywords) assert.match(grammarText, new RegExp(`\\b${keyword}\\b`, 'u'), `Missing keyword: ${keyword}`);
});

test('TextMate grammar highlights the View repetition identity soft keyword', async () => {
	const grammar = await readJson(grammarUrl);
	const keywordPatterns = grammar.repository?.keywords?.patterns ?? [];
	const controlPattern = keywordPatterns.find(pattern => pattern.name === 'keyword.control.virune');
	assert.ok(controlPattern);
	const keyword = new RegExp(controlPattern.match, 'gu');
	assert.deepEqual('for item in source by item.id'.match(keyword), ['for', 'in', 'by']);
	assert.doesNotMatch('bypass baby', new RegExp(controlPattern.match, 'u'));
});

test('TextMate grammar does not declare Rust-only keywords', async () => {
	const grammarText = await readFile(grammarUrl, 'utf8');
	for (const keyword of ['crate', 'macro_rules', 'struct', 'trait']) {
		assert.doesNotMatch(grammarText, new RegExp(`\\b${keyword}\\b`, 'u'));
	}
});

test('language configuration enables only Virune line comments', async () => {
	const configuration = await readJson(languageConfigurationUrl);
	assert.equal(configuration.comments.lineComment, '//');
	assert.equal(configuration.comments.blockComment, undefined);
	assert.deepEqual(configuration.brackets, [['{', '}'], ['[', ']'], ['(', ')']]);
});


test('TextMate grammar recognizes Virune string interpolation', async () => {
	const grammarText = await readFile(grammarUrl, 'utf8');
	assert.match(grammarText, /meta\.interpolation\.virune/u);
	assert.match(grammarText, /punctuation\.section\.interpolation\.begin\.virune/u);
	assert.match(grammarText, /constant\.character\.escape\.brace\.virune/u);
});


test('extension manifest exposes configurable editor type information', async () => {
	const manifest = await readJson(packageUrl);
	const properties = manifest.contributes?.configuration?.properties;
	assert.equal(properties?.['virune.inlayHints.variableTypes.enabled']?.default, true);
	assert.equal(properties?.['virune.inlayHints.functionReturnTypes.enabled']?.default, true);
	assert.deepEqual(properties?.['virune.inlayHints.parameterNames']?.enum, ['none', 'literals', 'all']);
	assert.equal(properties?.['virune.hover.showEffects']?.default, true);
	assert.equal(properties?.['virune.hover.showModule']?.default, true);
	assert.equal(properties?.['virune.codeLens.references.enabled']?.default, false);
	assert.equal(properties?.['virune.codeLens.callers.enabled']?.default, false);
	assert.deepEqual(properties?.['virune.codeLens.visibility']?.enum, ['public', 'all']);
});

test('TextMate grammar distinguishes module, declaration, and ordinary comments', async () => {
	const grammarText = await readFile(grammarUrl, 'utf8');
	assert.match(grammarText, /comment\.line\.documentation\.module\.virune/u);
	assert.match(grammarText, /comment\.line\.documentation\.virune/u);
	assert.match(grammarText, /\/\/\/\(\?!\/\)/u);
});

test('language configuration continues non-empty documentation comments on Enter', async () => {
	const configuration = await readJson(languageConfigurationUrl);
	assert.ok(Array.isArray(configuration.onEnterRules));
	const declarationRule = configuration.onEnterRules.find(rule => rule.action?.appendText === '/// ');
	const moduleRule = configuration.onEnterRules.find(rule => rule.action?.appendText === '//! ');
	assert.ok(declarationRule);
	assert.ok(moduleRule);
	assert.match('///   - Markdown item', new RegExp(declarationRule.beforeText, 'u'));
	assert.doesNotMatch('///   ', new RegExp(declarationRule.beforeText, 'u'));
	assert.match('//!   Module detail', new RegExp(moduleRule.beforeText, 'u'));
	assert.doesNotMatch('//!', new RegExp(moduleRule.beforeText, 'u'));
});

test('extension manifest contributes documentation snippets and generation commands', async () => {
	const manifest = await readJson(packageUrl);
	assert.deepEqual(manifest.contributes?.snippets, [{ language: 'virune', path: './snippets/virune.json' }]);
	const commands = new Set(manifest.contributes?.commands?.map(command => command.command));
	assert.equal(commands.has('virune.generateDocumentationComment'), true);
	assert.equal(commands.has('virune.generateModuleDocumentation'), true);
	const snippets = await readJson(new URL('../snippets/virune.json', import.meta.url));
	assert.equal(snippets['Documentation comment']?.prefix, 'doc');
	assert.equal(snippets['Module documentation']?.prefix, 'moddoc');
});
