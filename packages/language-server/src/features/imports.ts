import { lex, syntaxStartOf, type BuiltModule, type ImportDeclaration } from '@virune/compiler/experimental';
import { CodeActionKind, TextEdit, type CodeAction } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { filePathToUri, offsetToPosition } from '../analysis/position.js';

interface ImportBlock {
	readonly declaration: ImportDeclaration;
	readonly start: number;
	readonly end: number;
	readonly text: string;
}

const compare = new Intl.Collator('en').compare;

function compareImports(left: ImportBlock, right: ImportBlock): number {
	// Keep the runtime import first so an erased type cannot migrate into
	// the preceding module's group on the next invocation.
	return Number(left.declaration.typeOnly) - Number(right.declaration.typeOnly)
		|| Number(left.declaration.public) - Number(right.declaration.public)
		|| compare(left.declaration.source, right.declaration.source)
		|| compare(left.text, right.text);
}

export function organizeImportsAction(module: BuiltModule): CodeAction | undefined {
	if (module.ast === undefined || module.ast.imports.length < 2) return undefined;
	const layout = importLayout(module);
	if (layout === undefined) return undefined;
	const { source } = module;
	const uri = filePathToUri(source.path);
	const document = TextDocument.create(uri, 'virune', 0, source.text);
	const edits: TextEdit[] = [];
	for (const group of importGroups(source.text, layout.blocks)) {
		if (group.length < 2) continue;
		const sorted = [...group].sort(compareImports);
		for (const [index, block] of group.entries()) {
			const replacement = sorted[index]!.text;
			if (block.text === replacement) continue;
			// Keep each line ending at its original position, including a missing final newline.
			edits.push(TextEdit.replace({ start: document.positionAt(block.start), end: document.positionAt(block.end) }, replacement));
		}
	}
	if (edits.length === 0) return undefined;
	return {
		title: 'Organize Virune imports',
		kind: CodeActionKind.SourceOrganizeImports,
		edit: { changes: { [uri]: edits } },
		isPreferred: true,
	};
}

export function importInsertion(module: BuiltModule) {
	const layout = importLayout(module);
	if (layout === undefined) return undefined;
	const { text } = module.source;
	const end = layout.blocks.at(-1)?.end ?? layout.headerEnd;
	const newline = end === undefined || end === text.length
		? text.match(/\r?\n/u)?.[0] ?? '\n'
		: text.startsWith('\r\n', end) ? '\r\n' : '\n';
	const append = end === text.length;
	const offset = end === undefined ? 0 : append ? end : end + newline.length;
	return {
		position: offsetToPosition(module.source, offset),
		before: append ? newline : '',
		after: append ? '' : newline,
	};
}

// ImportDeclaration.span may cover only the first named binding. Pair each
// import keyword with its module string to include the entire declaration.
function importLayout(module: BuiltModule) {
	const { ast, source: { text } } = module;
	if (ast === undefined) return undefined;
	const blocks: ImportBlock[] = [];
	let headerEnd = ast.documentation === undefined ? undefined : lineEnd(text, ast.documentation.span.end.offset);
	if (ast.imports.length === 0 && !ast.unsafe) return { blocks, headerEnd };

	// Empty declarations can have a zero diagnostic span. Bound lexing by
	// the actual syntax start, or use the full text if metadata is absent.
	const first = ast.declarations[0];
	const boundary = first === undefined ? undefined : syntaxStartOf(first);
	const prefix = boundary === undefined ? text : text.slice(0, boundary);
	const { tokens, errors } = lex(prefix);
	if (errors.length > 0) return undefined;
	let start: number | undefined;
	for (const token of tokens) {
		if (token.tokenType.name === 'KwModule' && ast.unsafe) {
			headerEnd = lineEnd(text, token.startOffset);
			if (ast.imports.length === 0) return { blocks, headerEnd };
		}
		if (token.tokenType.name === 'KwImport') {
			if (start !== undefined) return undefined;
			start = text.lastIndexOf('\n', token.startOffset - 1) + 1;
			const visibility = text.slice(start, token.startOffset).trim();
			if (visibility !== '' && visibility !== 'pub' && visibility !== 'internal') return undefined;
		}
		if (start === undefined || token.tokenType.name !== 'StringLiteral') continue;
		const declaration = ast.imports[blocks.length];
		const end = lineEnd(text, token.startOffset);
		if (!declaration || declaration.span.start.offset < start || declaration.span.start.offset > end) return undefined;
		blocks.push({ declaration, start, end, text: text.slice(start, end) });
		if (blocks.length === ast.imports.length) return { blocks, headerEnd };
		start = undefined;
	}
	return undefined;
}

function lineEnd(text: string, offset: number): number {
	const newline = text.indexOf('\n', offset);
	if (newline < 0) return text.length;
	return text[newline - 1] === '\r' ? newline - 1 : newline;
}

function importGroups(text: string, blocks: readonly ImportBlock[]): ImportBlock[][] {
	const groups: ImportBlock[][] = [];
	let group: ImportBlock[] = [];
	let runtimeSource: string | undefined;
	for (const block of blocks) {
		const { declaration, start } = block;
		// A blank or standalone comment line separates groups. Keep an attached
		// comment with its following import and preserve runtime JS evaluation order.
		const previous = text.slice(text.lastIndexOf('\n', start - 2) + 1, start).trimStart();
		const annotated = previous.startsWith('//') && !previous.startsWith('//!');
		const effectful = !declaration.typeOnly && (declaration.sourceKind === 'javascript' || declaration.items.length === 0);
		if (annotated || effectful) {
			group = [];
			continue;
		}
		// Even named Virune imports can transitively load side-effecting JS.
		// Only type-only imports can move across different module specifiers.
		const last = group.at(-1);
		const changesSource = !declaration.typeOnly && runtimeSource !== undefined && declaration.source !== runtimeSource;
		if (last === undefined || changesSource || !/^\r?\n$/u.test(text.slice(last.end, start))) {
			group = [];
			runtimeSource = undefined;
			groups.push(group);
		}
		if (!declaration.typeOnly) runtimeSource = declaration.source;
		group.push(block);
	}
	return groups;
}
