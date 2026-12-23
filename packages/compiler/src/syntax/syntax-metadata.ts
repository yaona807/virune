import type { RecordDeclaration } from '../ast/nodes.js';
import type { SourceSpan } from '../source.js';

// Duplicate-type diagnostics need the declaration range, not the legacy AST anchor.
const recordDeclarationSpans = new WeakMap<RecordDeclaration, SourceSpan>();

export function setRecordDeclarationSpan(node: RecordDeclaration, span: SourceSpan): void {
	recordDeclarationSpans.set(node, span);
}

export function recordDeclarationSpanOf(node: RecordDeclaration): SourceSpan {
	return recordDeclarationSpans.get(node) ?? node.span;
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
