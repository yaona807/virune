import type { SourceFile } from '@virune/compiler';
import { lex, parseSource, parseSourceForFormatting, type AttributeNode, type BlockStatement, type Declaration, type Expression, type ImportDeclaration, type MatchArmNode, type ModuleNode, type Pattern, type RecordEntryNode, type Statement, type TypeReferenceNode, type ViewBlock, type ViewChild, type ViewConditional } from '@virune/compiler/experimental';

export interface FormatResult { readonly text: string; readonly changed: boolean; readonly errors: readonly string[]; }

interface TokenLike {
	readonly image: string;
	readonly startOffset: number;
	readonly endOffset?: number;
	readonly startLine?: number;
	readonly endLine?: number;
	readonly tokenType: { readonly name: string };
}

interface CommentLike extends TokenLike {}

interface CommentPlacement {
	readonly offset: number;
	readonly text: string;
	readonly trailing: boolean;
	readonly previous?: number;
	readonly next?: number;
}

interface TextEdit {
	readonly start: number;
	readonly end: number;
	readonly text: string;
	readonly order: number;
}

// Numbers can lose their token kind or precision when converted to JS numbers.
// The printer visits expressions and patterns in source order. Range bounds
// have no individual syntax spans, so they share this token cursor too.
class NumericLiterals {
	readonly #tokens: readonly TokenLike[];
	#next = 0;
	#matched = true;

	public constructor(tokens: readonly TokenLike[]) {
		this.#tokens = tokens.filter(token => ['IntLiteral', 'FloatLiteral', 'BigIntLiteral'].includes(token.tokenType.name));
	}

	public take(kind: 'Int' | 'Float' | 'BigInt', offset?: number): string {
		const token = this.#tokens[this.#next++];
		if (token === undefined || token.tokenType.name !== kind + 'Literal' || (offset !== undefined && token.startOffset !== offset)) {
			this.#matched = false;
			return '';
		}
		return token.image;
	}

	public get complete(): boolean { return this.#matched && this.#next === this.#tokens.length; }
}

class Printer {
	readonly #lines: string[] = [];
	#indent = 0;
	public constructor(readonly numbers: NumericLiterals, readonly syntax: ReturnType<typeof parseSourceForFormatting>['syntax']) {}
	public line(text = ''): void { for (const part of text.split('\n')) this.#lines.push(`${'\t'.repeat(this.#indent)}${part}`); }
	public blank(): void { if (this.#lines.length > 0 && this.#lines.at(-1) !== '') this.#lines.push(''); }
	public indent(action: () => void): void { this.#indent++; action(); this.#indent--; }
	public commentsBefore(_offset: number): void {}
	public remainingComments(): void {}
	public result(): string { return `${this.#lines.join('\n').replace(/\n{3,}/gu, '\n\n').replace(/\s+$/u, '')}\n`; }
}

const maxFullAlignmentCells = 4_000_000;

export function formatSource(source: string): FormatResult {
	const sourceFile: SourceFile = { id: 1, path: '<format>.virune', text: source };
	const parsed = parseSourceForFormatting(sourceFile);
	if (parsed.ast === undefined || parsed.diagnostics.some(item => item.severity === 'error')) return { text: source, changed: false, errors: parsed.diagnostics.map(item => `${item.code}: ${item.message}`) };
	const original = parsed.lexed;
	const printer = new Printer(new NumericLiterals(original.tokens), parsed.syntax);
	printModule(printer, parsed.ast);
	if (!printer.numbers.complete) return { text: source, changed: false, errors: ['Could not preserve numeric literals during formatting'] };
	const base = printer.result();
	const comments = original.comments as readonly CommentLike[];
	const text = comments.length === 0 ? base : restoreComments(sourceFile, parsed.ast, base, comments, original.tokens);
	if (text === undefined) return { text: source, changed: false, errors: ['Could not safely restore comments after formatting'] };
	return { text, changed: text !== (source.endsWith('\n') ? source : `${source}\n`), errors: [] };
}

function restoreComments(sourceFile: SourceFile, original: ModuleNode, formatted: string, comments: readonly CommentLike[], tokens: readonly TokenLike[]): string | undefined {
	const source = sourceFile.text;
	const originalTokens = significantTokens(tokens);
	const formattedTokens = significantTokens(lex(formatted).tokens as readonly TokenLike[]);
	const large = (originalTokens.length + 1) * (formattedTokens.length + 1) > maxFullAlignmentCells;
	let mapping: ReadonlyMap<number, number>;
	if (large) {
		const printed = parseSource({ ...sourceFile, text: formatted });
		if (printed.ast === undefined || printed.diagnostics.some(item => item.severity === 'error')) return undefined;
		const scoped = alignModuleTokens(original, printed.ast, originalTokens, formattedTokens);
		if (scoped === undefined) return undefined;
		mapping = scoped;
	} else {
		mapping = alignTokens(originalTokens, formattedTokens);
	}
	const placements = comments.map(comment => locateComment(source, comment, originalTokens, mapping));
	const edits = placements.map((placement, index) => placementToEdit(placement, formatted, formattedTokens, index, large));
	const grouped = groupEdits(edits);
	let output = formatted;
	for (const edit of grouped.sort((left, right) => right.start - left.start || right.end - left.end)) output = `${output.slice(0, edit.start)}${edit.text}${output.slice(edit.end)}`;
	const restored = `${output.replace(/[ \t]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').replace(/\s+$/u, '')}\n`;
	if (large) {
		const result = significantTokens(lex(restored).tokens);
		if (result.length !== formattedTokens.length || result.some((token, index) =>
			token.image !== formattedTokens[index]!.image || token.tokenType.name !== formattedTokens[index]!.tokenType.name,
		)) return undefined;
		const parsed = parseSource({ ...sourceFile, text: restored });
		if (parsed.ast === undefined || parsed.diagnostics.some(item => item.severity === 'error')) return undefined;
		if (documentationSignature(original) !== documentationSignature(parsed.ast)) return undefined;
	}
	return restored;
}

function alignModuleTokens(
	original: ModuleNode,
	printed: ModuleNode,
	left: readonly TokenLike[],
	right: readonly TokenLike[],
): ReadonlyMap<number, number> | undefined {
	const from = [...original.imports, ...original.declarations];
	const to = [...printed.imports, ...printed.declarations];
	if (from.length !== to.length || from.some((item, index) => item.kind !== to[index]!.kind)) return undefined;
	const mapping = new Map<number, number>();
	let leftStart = 0;
	let rightStart = 0;
	for (let item = 0; item <= from.length; item++) {
		const leftEnd = item === from.length ? left.length : nextDeclarationToken(left, leftStart, from[item]!);
		const rightEnd = item === to.length ? right.length : nextDeclarationToken(right, rightStart, to[item]!);
		for (const [l, r] of alignTokens(left.slice(leftStart, leftEnd), right.slice(rightStart, rightEnd))) {
			mapping.set(leftStart + l, rightStart + r);
		}
		leftStart = leftEnd;
		rightStart = rightEnd;
	}
	return mapping;
}

function nextDeclarationToken(tokens: readonly TokenLike[], index: number, node: ImportDeclaration | Declaration): number {
	const start = Math.min(node.span.start.offset, ...('attributes' in node ? node.attributes.map(attribute => attribute.span.start.offset) : []));
	while (index < tokens.length && tokens[index]!.startOffset < start) index++;
	return index;
}

function documentationSignature(module: ModuleNode): string {
	const text = (node: { readonly documentation?: { readonly text: string } }): string | undefined => node.documentation?.text;
	return JSON.stringify([text(module), module.declarations.map(declaration => [
		'documentation' in declaration ? text(declaration) : undefined,
		declaration.kind === 'RecordDeclaration' ? declaration.fields.map(text) :
			declaration.kind === 'EnumDeclaration' ? declaration.variants.map(text) :
			declaration.kind === 'ExternDeclaration' ? declaration.functions.map(text) : undefined,
	])]);
}

function significantTokens(tokens: readonly TokenLike[]): readonly TokenLike[] {
	return tokens.filter(token => token.tokenType.name !== 'NewLine');
}

function locateComment(
	source: string,
	comment: CommentLike,
	tokens: readonly TokenLike[],
	mapping: ReadonlyMap<number, number>,
): CommentPlacement {
	let previousOriginal: number | undefined;
	let nextOriginal: number | undefined;
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		if ((token.endOffset ?? token.startOffset) < comment.startOffset) previousOriginal = index;
		else if (token.startOffset > (comment.endOffset ?? comment.startOffset)) { nextOriginal = index; break; }
	}
	const previous = nearestMapped(mapping, previousOriginal, -1, tokens.length);
	const next = nearestMapped(mapping, nextOriginal, 1, tokens.length);
	const lineStart = source.lastIndexOf('\n', Math.max(0, comment.startOffset - 1)) + 1;
	const prefix = source.slice(lineStart, comment.startOffset);
	const previousToken = previousOriginal === undefined ? undefined : tokens[previousOriginal];
	const trailing = /\S/u.test(prefix) && previousToken?.endLine === comment.startLine;
	return { offset: comment.startOffset, text: normalizeCommentText(comment), trailing, ...(previous === undefined ? {} : { previous }), ...(next === undefined ? {} : { next }) };
}

function normalizeCommentText(comment: CommentLike): string {
	const marker = comment.tokenType.name === 'DocumentationComment'
		? '///'
		: comment.tokenType.name === 'ModuleDocumentationComment'
			? '//!'
			: undefined;
	if (marker === undefined) return comment.image;
	const body = comment.image.slice(marker.length);
	if (body.trim().length === 0) return marker;
	return body.startsWith(' ') ? comment.image : `${marker} ${body}`;
}

function nearestMapped(
	mapping: ReadonlyMap<number, number>,
	origin: number | undefined,
	direction: -1 | 1,
	length: number,
): number | undefined {
	if (origin === undefined) return undefined;
	for (let index = origin; index >= 0 && index < length; index += direction) {
		const mapped = mapping.get(index);
		if (mapped !== undefined) return mapped;
	}
	return undefined;
}

function placementToEdit(
	placement: CommentPlacement,
	formatted: string,
	tokens: readonly TokenLike[],
	order: number,
	preservePunctuation: boolean,
): TextEdit {
	if (placement.trailing && placement.previous !== undefined) {
		const previous = tokens[placement.previous]!;
		let start = (previous.endOffset ?? previous.startOffset) + 1;
		const adjacent = tokens[placement.previous + 1];
		if (preservePunctuation && adjacent?.tokenType.name === 'Comma' && adjacent.startOffset === start &&
			(placement.next === undefined || placement.previous + 1 < placement.next)) {
			start = (adjacent.endOffset ?? adjacent.startOffset) + 1;
		}
		const next = placement.next === undefined ? undefined : tokens[placement.next];
		const end = next?.startOffset ?? start;
		const indent = placement.next === undefined ? '' : indentationForToken(tokens, placement.next);
		const separator = next === undefined ? '' : `\n${indent}`;
		return { start, end, text: ` ${placement.text}${separator}`, order };
	}
	if (placement.next !== undefined) {
		const next = tokens[placement.next]!;
		const tokenStart = next.startOffset;
		let start = tokenStart;
		while (start > 0 && (formatted[start - 1] === ' ' || formatted[start - 1] === '\t')) start--;
		const indent = indentationForToken(tokens, placement.next);
		const beforeHasCode = /\S/u.test(formatted.slice(formatted.lastIndexOf('\n', Math.max(0, start - 1)) + 1, start));
		const prefix = start === 0 ? '' : beforeHasCode || formatted[start - 1] !== '\n' ? '\n' : '';
		return { start, end: tokenStart, text: `${prefix}${indent}${placement.text}\n${indent}`, order };
	}
	const start = formatted.length;
	const prefix = formatted.endsWith('\n') ? '' : '\n';
	return { start, end: start, text: `${prefix}${placement.text}\n`, order };
}

function indentationForToken(tokens: readonly TokenLike[], tokenIndex: number): string {
	let depth = 0;
	for (let index = 0; index < tokenIndex; index++) {
		const name = tokens[index]!.tokenType.name;
		if (['LBrace', 'LBracket', 'LParen'].includes(name)) depth++;
		else if (['RBrace', 'RBracket', 'RParen'].includes(name)) depth = Math.max(0, depth - 1);
	}
	if (['RBrace', 'RBracket', 'RParen'].includes(tokens[tokenIndex]!.tokenType.name)) depth = Math.max(0, depth - 1);
	return '\t'.repeat(depth);
}

function groupEdits(edits: readonly TextEdit[]): TextEdit[] {
	const groups = new Map<string, TextEdit[]>();
	for (const edit of edits) {
		const key = `${edit.start}:${edit.end}`;
		const group = groups.get(key) ?? [];
		group.push(edit);
		groups.set(key, group);
	}
	return [...groups.values()].map(group => {
		const ordered = [...group].sort((left, right) => left.order - right.order);
		if (ordered.length === 1) return ordered[0]!;
		const first = ordered[0]!;
		const text = ordered.slice(1).reduce((merged, item) => mergeEditText(merged, item.text), first.text);
		return { start: first.start, end: first.end, text, order: first.order };
	});
}

function mergeEditText(merged: string, text: string): string {
	if (text.startsWith('\n')) return `${merged}${text.replace(/^\n[ \t]*/u, '')}`;
	const trailingIndent = /(?:^|\n)([ \t]+)$/u.exec(merged)?.[1];
	if (trailingIndent !== undefined && text.startsWith(trailingIndent)) return `${merged}${text.slice(trailingIndent.length)}`;
	return `${merged}${text.startsWith(' ') ? text.slice(1) : text}`;
}

function alignTokens(original: readonly TokenLike[], formatted: readonly TokenLike[]): ReadonlyMap<number, number> {
	const cells = (original.length + 1) * (formatted.length + 1);
	if (cells > maxFullAlignmentCells) return alignTokensGreedy(original, formatted);
	const width = formatted.length + 1;
	const scores = new Uint16Array(cells);
	for (let left = original.length - 1; left >= 0; left--) {
		for (let right = formatted.length - 1; right >= 0; right--) {
			const index = left * width + right;
			scores[index] = tokenMatches(original[left]!, formatted[right]!)
				? scores[(left + 1) * width + right + 1]! + 1
				: Math.max(scores[(left + 1) * width + right]!, scores[left * width + right + 1]!);
		}
	}
	const mapping = new Map<number, number>();
	let left = 0;
	let right = 0;
	while (left < original.length && right < formatted.length) {
		if (tokenMatches(original[left]!, formatted[right]!)) { mapping.set(left++, right++); continue; }
		if (scores[(left + 1) * width + right]! >= scores[left * width + right + 1]!) left++;
		else right++;
	}
	return mapping;
}

function alignTokensGreedy(original: readonly TokenLike[], formatted: readonly TokenLike[]): ReadonlyMap<number, number> {
	const mapping = new Map<number, number>();
	let left = 0;
	let right = 0;
	while (left < original.length && right < formatted.length) {
		if (tokenMatches(original[left]!, formatted[right]!)) {
			mapping.set(left++, right++);
			continue;
		}
		// Inserted trailing commas are common between nested closing braces.
		// Match the adjacent token before a truncated window can shift the braces.
		const next = formatted[right + 1];
		if (formatted[right]!.tokenType.name === 'Comma' && next !== undefined && tokenMatches(original[left]!, next)) {
			right++;
			continue;
		}
		// Recover across nearby edits without requiring an uninterrupted
		// anchor. The printer may insert commas between successive braces.
		const window = 16;
		const nearby = alignTokens(original.slice(left, left + window), formatted.slice(right, right + window));
		const first = nearby.entries().next();
		if (first.done) {
			left++;
			right++;
		} else {
			const [leftOffset, rightOffset] = first.value;
			left += leftOffset;
			right += rightOffset;
			mapping.set(left++, right++);
		}
	}
	return mapping;
}

function tokenMatches(left: TokenLike, right: TokenLike): boolean {
	if (left.tokenType.name !== right.tokenType.name) return false;
	if (['StringLiteral', 'IntLiteral', 'FloatLiteral', 'BigIntLiteral'].includes(left.tokenType.name)) return true;
	return left.image === right.image;
}

function printModule(printer: Printer, module: ModuleNode): void {
	if (module.unsafe) { printer.line('unsafe module'); printer.blank(); }
	module.imports.forEach((declaration, index) => { printer.commentsBefore(declaration.span.start.offset); printImport(printer, declaration); if (index === module.imports.length - 1) printer.blank(); });
	module.declarations.forEach((declaration, index) => { printer.commentsBefore(declaration.span.start.offset); printDeclaration(printer, declaration); if (index < module.declarations.length - 1) printer.blank(); });
	printer.remainingComments();
}

function visibilityPrefix(declaration: { readonly public: boolean; readonly internal?: true }): string {
	return declaration.public ? 'pub ' : declaration.internal === true ? 'internal ' : '';
}

function printImport(printer: Printer, declaration: ImportDeclaration): void {
	const prefix = `${visibilityPrefix(declaration)}import${declaration.sourceKind === 'javascript' ? ' js' : ''}${declaration.typeOnly ? ' type' : ''}`;
	if (declaration.defaultImport !== undefined) { printer.line(`${prefix} ${declaration.defaultImport} from ${quote(declaration.source)}`); return; }
	if (declaration.namespaceImport !== undefined) { printer.line(`${prefix} * as ${declaration.namespaceImport} from ${quote(declaration.source)}`); return; }
	if (declaration.items.length === 0) { printer.line(`${prefix} ${quote(declaration.source)}`); return; }
	const items = declaration.items.map(item => item.imported === item.local ? item.imported : `${item.imported} as ${item.local}`).join(', ');
	printer.line(`${prefix} { ${items} } from ${quote(declaration.source)}`);
}

function printAttributes(printer: Printer, attributes: readonly AttributeNode[]): void {
	for (const attribute of attributes) printer.line(`@${attribute.name}${attribute.arguments.length === 0 ? '' : `(${attribute.arguments.map(expression => printExpression(printer, expression)).join(', ')})`}`);
}

function printDeclaration(printer: Printer, declaration: Declaration): void {
	printAttributes(printer, declaration.attributes);
	switch (declaration.kind) {
		case 'FunctionDeclaration': {
			const prefix = `${visibilityPrefix(declaration)}${declaration.async ? 'async ' : ''}fn ${declaration.name}${printTypeParameters(declaration.typeParameters.map(item => item.name))}`;
			const parameters = declaration.parameters.map(parameter => `${parameter.name}${parameter.optional ? '?' : ''}: ${printType(parameter.type)}`);
			const signature = `${prefix}${printDelimited(parameters, '(', ')')} ${declaration.returnType === undefined ? '' : `-> ${printType(declaration.returnType)} `}${printUses(declaration.effects)}`.trimEnd();
			if (declaration.expressionBody) printer.line(`${signature} => ${printExpression(printer, declaration.body as Expression)}`);
			else { printer.line(`${signature} {`); printer.indent(() => printBlockContents(printer, declaration.body as BlockStatement)); printer.line('}'); }
			break;
		}
		case 'ComponentDeclaration': {
			const parameters = declaration.parameters.map(parameter => `${parameter.name}${parameter.optional ? '?' : ''}: ${printType(parameter.type)}`);
			printer.line(`${visibilityPrefix(declaration)}component ${declaration.name}${printDelimited(parameters, '(', ')')} ${printUses(declaration.effects)} {`);
			printer.indent(() => printBlockContents(printer, declaration.body));
			printer.line('}');
			break;
		}
		case 'RecordDeclaration':
			printer.line(`${visibilityPrefix(declaration)}record ${declaration.name}${printTypeParameters(declaration.typeParameters.map(item => item.name))}${printDerives(declaration.derives)} {`);
			printer.indent(() => declaration.fields.forEach(field => { printer.commentsBefore(field.span.start.offset); printAttributes(printer, field.attributes); printer.line(`${field.name}: ${printType(field.type)}`); })); printer.line('}'); break;
		case 'EnumDeclaration':
			printer.line(`${visibilityPrefix(declaration)}enum ${declaration.name}${printTypeParameters(declaration.typeParameters.map(item => item.name))}${printDerives(declaration.derives)} {`);
			printer.indent(() => declaration.variants.forEach(variant => { printer.commentsBefore(variant.span.start.offset); printer.line(`${variant.name}${variant.values.length === 0 ? '' : `(${variant.values.map(printType).join(', ')})`}`); })); printer.line('}'); break;
		case 'NewtypeDeclaration': printer.line(`${visibilityPrefix(declaration)}newtype ${declaration.name} = ${printType(declaration.underlying)}`); break;
		case 'TypeAliasDeclaration': printer.line(`${visibilityPrefix(declaration)}type ${declaration.name}${printTypeParameters(declaration.typeParameters.map(item => item.name))} = ${printType(declaration.target)}`); break;
		case 'ExternDeclaration':
			printer.line(`${declaration.unsafe ? 'unsafe ' : ''}extern js ${quote(declaration.module)} {`);
			printer.indent(() => declaration.functions.forEach(fn => printer.line(`${fn.async ? 'async ' : ''}fn ${fn.name}${printDelimited(fn.parameters.map(parameter => `${parameter.name}${parameter.optional ? '?' : ''}: ${printType(parameter.type)}`), '(', ')')} -> ${printType(fn.returnType)}${fn.effects.length === 0 ? '' : ` uses ${fn.effects.join(', ')}`} = ${quote(fn.jsName)}`)));
			printer.line('}'); break;
		case 'TestDeclaration':
			printer.line(`${declaration.async ? 'async ' : ''}test ${quote(declaration.name)} {`); printer.indent(() => printBlockContents(printer, declaration.body)); printer.line('}'); break;
		case 'TopLevelLetDeclaration': printer.line(`${visibilityPrefix(declaration)}${declaration.constant ? 'const' : 'let'} ${declaration.name}${declaration.annotation === undefined ? '' : `: ${printType(declaration.annotation)}`} = ${printExpression(printer, declaration.value)}`); break;
	}
}

function printBlockContents(printer: Printer, block: BlockStatement): void {
	for (const statement of block.statements) { printer.commentsBefore(statement.span.start.offset); printStatement(printer, statement); }
}

function printStatement(printer: Printer, statement: Statement): void {
	const groupedTarget = printer.syntax.assignmentTargets.get(statement);
	if (groupedTarget !== undefined && (statement.kind === 'AssignmentStatement' || statement.kind === 'MemberAssignmentStatement' || statement.kind === 'IndexAssignmentStatement')) {
		printer.line(`${printExpression(printer, groupedTarget, 90)} = ${printExpression(printer, statement.value)}`);
		return;
	}
	switch (statement.kind) {
		case 'LetStatement': printer.line(`let ${statement.mutable ? 'mut ' : ''}${statement.name}${statement.annotation === undefined ? '' : `: ${printType(statement.annotation)}`} = ${printExpression(printer, statement.value)}`); break;
		case 'ReturnStatement': printer.line(statement.value === undefined ? 'return' : `return ${printExpression(printer, statement.value)}`); break;
		case 'IfStatement': printIf(printer, statement); break;
		case 'ForStatement': printer.line(`for ${statement.name} in ${printBeforeBlock(printer, statement.iterable)} {`); printer.indent(() => printBlockContents(printer, statement.body)); printer.line('}'); break;
		case 'WhileStatement': printer.line(`while ${printBeforeBlock(printer, statement.condition)} {`); printer.indent(() => printBlockContents(printer, statement.body)); printer.line('}'); break;
		case 'BreakStatement': printer.line('break'); break;
		case 'ContinueStatement': printer.line('continue'); break;
		case 'DiscardStatement': printer.line(`discard ${printExpression(printer, statement.expression)}`); break;
		case 'AssignmentStatement': printer.line(`${statement.invalidTarget === undefined ? statement.name : printExpression(printer, statement.invalidTarget, 90)} = ${printExpression(printer, statement.value)}`); break;
		case 'MemberAssignmentStatement': printer.line(`${printExpression(printer, statement.target, 90)}.${statement.field} = ${printExpression(printer, statement.value)}`); break;
		case 'IndexAssignmentStatement': printer.line(`${printExpression(printer, statement.target, 90)}[${printExpression(printer, statement.index)}] = ${printExpression(printer, statement.value)}`); break;
		case 'ExpressionStatement': printer.line(printExpression(printer, statement.expression)); break;
		case 'DeferStatement': printer.line(`defer ${printExpression(printer, statement.expression)}`); break;
	}
}

function printIf(printer: Printer, statement: Extract<Statement, { kind: 'IfStatement' }>, prefix = ''): void {
	printer.line(`${prefix}if ${printBeforeBlock(printer, statement.condition, 'if')} {`); printer.indent(() => printBlockContents(printer, statement.thenBlock));
	if (statement.elseBranch === undefined) printer.line('}');
	else if (statement.elseBranch.kind === 'BlockStatement') { printer.line('} else {'); printer.indent(() => printBlockContents(printer, statement.elseBranch as BlockStatement)); printer.line('}'); }
	else printIf(printer, statement.elseBranch, '} else ');
}

// An uppercase identifier immediately before "{" starts a record literal.
// At statement start "if await" also selects the expression grammar.
function printBeforeBlock(printer: Printer, expression: Expression, statement?: 'if'): string {
	const text = printExpression(printer, expression);
	const needsGroup = /(?:^|[^\w.])[A-Z]\w*$/u.test(text) || (statement === 'if' && text.startsWith('await '));
	return needsGroup ? `(${text})` : text;
}

function printExpression(printer: Printer, expression: Expression, parentPrecedence = 0): string {
	const [text, precedence] = expressionText(printer, expression);
	const groups = printer.syntax.groups.get(expression) ?? 0;
	if (groups > 0) return '('.repeat(groups) + text + ')'.repeat(groups);
	return precedence < parentPrecedence ? `(${text})` : text;
}

function expressionText(printer: Printer, expression: Expression): readonly [string, number] {
	switch (expression.kind) {
		case 'LiteralExpression': {
			if (expression.literalKind === 'String') return [quote(expression.value as string), 100];
			if (expression.literalKind === 'Bool') return [String(expression.value), 100];
			return [printer.numbers.take(expression.literalKind, expression.span.start.offset), 100];
		}
		case 'IdentifierExpression': return [expression.name, 100];
		case 'WildcardExpression': return ['_', 100];
		case 'CallExpression': return [`${printExpression(printer, expression.callee, 90)}${printTypeArguments(expression.typeArguments)}${printDelimited(expression.arguments.map(item => printExpression(printer, item)), '(', ')')}`, 90];
		case 'FieldExpression': return [`${printExpression(printer, expression.target, 90)}.${expression.field}`, 90];
		case 'IndexExpression': return [`${printExpression(printer, expression.target, 90)}[${printExpression(printer, expression.index)}]`, 90];
		case 'TryExpression': {
			const original = printer.syntax.awaitOperands.get(expression);
			if (original !== undefined) return [`await ${printExpression(printer, original, 80)}`, 80];
			if (expression.operand.kind === 'AwaitExpression' && !printer.syntax.groups.has(expression.operand)) {
				return [`await ${printExpression(printer, expression.operand.operand, 90)}?`, 80];
			}
			return [`${printExpression(printer, expression.operand, 90)}?`, 90];
		}
		case 'AwaitExpression': return [`await ${printExpression(printer, expression.operand, 80)}`, 80];
		case 'UnaryExpression': return [`${expression.operator}${printExpression(printer, expression.operand, 80)}`, 80];
		case 'BinaryExpression': { const precedence = binaryPrecedence(expression.operator); return [`${printExpression(printer, expression.left, precedence)} ${expression.operator} ${printExpression(printer, expression.right, precedence + 1)}`, precedence]; }
		case 'PipelineExpression': return [`${printExpression(printer, expression.left, 10)} |> ${printExpression(printer, expression.right, 11)}`, 10];
		case 'RecordExpression': return [printRecordEntries(printer, expression.name + printTypeArguments(expression.typeArguments), expression.entries), 100];
		case 'RecordUpdateExpression': return [`${printExpression(printer, expression.base, 90)} with ${printRecordEntries(printer, '', expression.entries).trimStart()}`, 90];
		case 'ContextualAggregateExpression': return [printRecordEntries(printer, '', expression.entries), 100];
		case 'ListExpression': return [`[${expression.items.map(item => printExpression(printer, item)).join(', ')}]`, 100];
		case 'TupleExpression': return [`(${expression.items.map(item => printExpression(printer, item)).join(', ')})`, 100];
		case 'ConditionalExpression': return [`if ${printExpression(printer, expression.condition)} then ${printExpression(printer, expression.thenExpression)} else ${printExpression(printer, expression.elseExpression)}`, 5];
		case 'MatchExpression': return [printMatch(printer, expression.target, expression.arms), 5];
		case 'LambdaExpression': {
			const signature = `${expression.async ? 'async ' : ''}fn${printDelimited(expression.parameters.map(parameter => `${parameter.name}${parameter.annotation === undefined ? '' : `: ${printType(parameter.annotation)}`}`), '(', ')')}${expression.returnType === undefined ? '' : ` -> ${printType(expression.returnType)}`}${expression.effects.length === 0 ? '' : ` uses ${expression.effects.join(', ')}`}`;
			if (expression.expressionBody) return [`${signature} => ${printExpression(printer, expression.body as Expression)}`, 5];
			return [`${signature} {\n${printBlockExpression(printer, expression.body as BlockStatement)}\n}`, 5];
		}
		case 'ParallelExpression': return [printParallel(printer, expression.tryMode, expression.entries), 5];
		case 'ViewExpression': return [`view ${printViewBlock(printer, expression.body)}`, 5];
	}
}

function printViewBlock(printer: Printer, block: ViewBlock, indent = 0): string {
	if (block.children.length === 0) return '{}';
	const prefix = '\t'.repeat(indent);
	return `{\n${block.children.map(child => printViewChild(printer, child, indent + 1)).join('\n')}\n${prefix}}`;
}

function printViewChild(printer: Printer, child: ViewChild, indent: number): string {
	const prefix = '\t'.repeat(indent);
	switch (child.kind) {
		case 'ViewTextChild': return `${prefix}${quote(child.value)}`;
		case 'ViewExpressionChild': return `${prefix}{ ${indentContinuation(printExpression(printer, child.expression), indent)} }`;
		case 'ViewChildrenSlot': return `${prefix}children`;
		case 'ViewElement': {
			const properties = child.properties.map(property => `${property.quoted ? quote(property.name) : property.name}: ${printExpression(printer, property.value)}`).join(', ');
			const head = `${prefix}${child.tag.join('.')}(${properties})`;
			return child.children === undefined ? head : `${head} ${printViewBlock(printer, child.children, indent)}`;
		}
		case 'ViewConditional': return printViewConditional(printer, child, indent);
		case 'ViewRepetition': return `${prefix}for ${child.itemName}${child.indexName === undefined ? '' : `, ${child.indexName}`} in ${printExpression(printer, child.source)} by ${printBeforeBlock(printer, child.identity)} ${printViewBlock(printer, child.body, indent)}`;
	}
}

function printViewConditional(printer: Printer, conditional: ViewConditional, indent: number): string {
	const prefix = '\t'.repeat(indent);
	let text = `${prefix}if ${printBeforeBlock(printer, conditional.condition)} ${printViewBlock(printer, conditional.thenBlock, indent)}`;
	if (conditional.elseBranch === undefined) return text;
	if (conditional.elseBranch.kind === 'ViewBlock') return `${text} else ${printViewBlock(printer, conditional.elseBranch, indent)}`;
	return `${text} else ${printViewConditional(printer, conditional.elseBranch, indent).slice(prefix.length)}`;
}

function indentContinuation(value: string, indent: number): string {
	return value.replaceAll('\n', `\n${'\t'.repeat(indent)}`);
}

function printRecordEntries(printer: Printer, name: string, entries: readonly RecordEntryNode[]): string {
	if (entries.length === 0) return `${name}${name.length > 0 ? ' ' : ''}{}`;
	return `${name}${name.length > 0 ? ' ' : ''}{\n${entries.map(entry => `\t${entry.name}: ${printExpression(printer, entry.value).replaceAll('\n', '\n\t')},`).join('\n')}\n}`;
}
function printMatch(printer: Printer, target: Expression, arms: readonly MatchArmNode[]): string { return `match ${printBeforeBlock(printer, target)} {\n${arms.map(arm => `\t${printPattern(printer, arm.pattern)}${arm.guard === undefined ? '' : ` if ${printExpression(printer, arm.guard)}`} => ${printExpression(printer, arm.expression)}`).join('\n')}\n}`; }
function printParallel(printer: Printer, tryMode: boolean, entries: readonly { readonly name: string; readonly value: Expression }[]): string { return `parallel${tryMode ? ' try' : ''} {\n${entries.map(entry => `\t${entry.name}: ${printExpression(printer, entry.value)},`).join('\n')}\n}`; }
function printBlockExpression(parent: Printer, block: BlockStatement): string {
	const printer = new Printer(parent.numbers, parent.syntax);
	printer.indent(() => printBlockContents(printer, block));
	return printer.result().trimEnd();
}

function printPattern(printer: Printer, pattern: Pattern): string {
	switch (pattern.kind) {
		case 'WildcardPattern': return '_';
		case 'BindingPattern': return pattern.name;
		case 'LiteralPattern': {
			if (pattern.literalKind === 'Int') return printer.numbers.take('Int', pattern.span.start.offset);
			return pattern.literalKind === 'String' ? quote(pattern.value as string) : String(pattern.value);
		}
		case 'VariantPattern':
			if (pattern.values.length === 0 && /^[A-Z]/u.test(pattern.name) && !printer.syntax.groups.has(pattern)) return pattern.name;
			return `${pattern.name}(${pattern.values.map(item => printPattern(printer, item)).join(', ')})`;
		case 'RecordPattern': {
			const fields = pattern.fields.map(field => {
				// Expanding an uppercase shorthand to "Field: Field" would match a variant.
				if (field.pattern.kind === 'BindingPattern' && field.pattern.name === field.name && /^[A-Z]/u.test(field.name)) return field.name;
				return `${field.name}: ${printPattern(printer, field.pattern)}`;
			});
			if (pattern.rest) fields.push('...');
			return `${pattern.name} { ${fields.join(', ')} }`;
		}
		case 'OrPattern': return pattern.alternatives.map(item => printPattern(printer, item)).join(' | ');
		case 'ListPattern': {
			const items = pattern.items.map(item => printPattern(printer, item));
			if (pattern.rest !== undefined) items.push(`...${printPattern(printer, pattern.rest)}`);
			return `[${items.join(', ')}]`;
		}
		case 'TuplePattern': return `(${pattern.items.map(item => printPattern(printer, item)).join(', ')})`;
		case 'RangePattern': return `${printer.numbers.take('Int')}..=${printer.numbers.take('Int')}`;
	}
}

function printType(type: TypeReferenceNode): string {
	if (type.functionType !== undefined) {
		const value = type.functionType;
		return `${value.async ? 'async ' : ''}fn(${value.parameters.map(printType).join(', ')}) -> ${printType(value.result)}${value.effects.length === 0 ? '' : ` uses ${value.effects.join(', ')}`}${type.optional ? '?' : ''}`;
	}
	if (type.name === '$Tuple') return `(${type.arguments.map(printType).join(', ')})${type.optional ? '?' : ''}`;
	return `${type.name}${printTypeArguments(type.arguments)}${type.optional ? '?' : ''}`;
}
function printTypeArguments(types: readonly TypeReferenceNode[]): string {
	return types.length === 0 ? '' : printDelimited(types.map(printType), '<', '>');
}
function printTypeParameters(names: readonly string[]): string { return names.length === 0 ? '' : `<${names.join(', ')}>`; }
function printDerives(derives: readonly string[]): string { return derives.length === 0 ? '' : ` derives ${derives.join(', ')}`; }
function printUses(effects: readonly string[]): string { return effects.length === 0 ? '' : `uses ${effects.join(', ')}`; }
function printDelimited(values: readonly string[], open: string, close: string): string { return `${open}${values.join(', ')}${close}`; }
function binaryPrecedence(operator: string): number { if (operator === '||') return 20; if (operator === '&&') return 30; if (['==', '!='].includes(operator)) return 40; if (['<', '<=', '>', '>='].includes(operator)) return 50; if (['+', '-'].includes(operator)) return 60; return 70; }
function quote(value: string): string { return JSON.stringify(value); }
