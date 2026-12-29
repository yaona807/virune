import type { FunctionDeclaration, RangePattern, RecordDeclaration, RecordExpression } from '../ast/nodes.js';
import type { SourceSpan } from '../source.js';

// Duplicate-type diagnostics need the declaration range, not the legacy AST anchor.
const recordDeclarationSpans = new WeakMap<RecordDeclaration, SourceSpan>();

export function setRecordDeclarationSpan(node: RecordDeclaration, span: SourceSpan): void {
	recordDeclarationSpans.set(node, span);
}

export function recordDeclarationSpanOf(node: RecordDeclaration): SourceSpan {
	return recordDeclarationSpans.get(node) ?? node.span;
}

// Keep the legacy field/type-argument anchor on the AST. Unlike a WeakMap, the
// constructor range must survive cloning before a source-free checkModule call.
export interface LocatedRecordExpression extends RecordExpression {
	readonly constructorSpan?: SourceSpan;
}

export function recordConstructorSpanOf(record: LocatedRecordExpression): SourceSpan {
	return record.constructorSpan ?? record.span;
}

// Expression-body diagnostics need the complete source range, not the
// legacy AST anchor (which can omit grouping and other syntax). Preserve
// it on the function so cloned/source-free checker calls retain the range.
export interface LocatedFunctionDeclaration extends FunctionDeclaration {
	readonly expressionBodySpan?: SourceSpan;
}

export function expressionBodySpanOf(declaration: LocatedFunctionDeclaration): SourceSpan {
	return declaration.expressionBodySpan ?? declaration.body.span;
}

// The numeric values no longer contain the radix or separators. Keep
// both token spans for the checker, including after an AST clone.
export interface LocatedRangePattern extends RangePattern {
	readonly boundSpans?: readonly [SourceSpan, SourceSpan];
}

export function rangeBoundSpansOf(pattern: LocatedRangePattern): readonly [SourceSpan, SourceSpan] {
	return pattern.boundSpans ?? [pattern.span, pattern.span];
}

const syntaxStarts = new WeakMap<object, number>();

/**
 * Stores the actual CST start without changing the diagnostic/source-map span
 * already carried by the AST node. Documentation attachment consumes this
 * transient metadata immediately after AST construction.
 */
export function setSyntaxStart<T extends object>(node: T, offset: number): T {
	syntaxStarts.set(node, offset);
	return node;
}

export function syntaxStartOf(node: object): number | undefined {
	return syntaxStarts.get(node);
}
