import type { ModuleNode } from '../ast/nodes.js';
import { recordDeclarationSpanOf, setRecordDeclarationSpan, setSyntaxNameSpan, setSyntaxStart, syntaxNameSpanOf, syntaxStartOf } from '../syntax/syntax-metadata.js';

// The checker writes these optional fields on the parsed nodes. A second
// check need not visit the same branches or establish the same evidence.
const annotations = new Set([
	'symbolId', 'targetSymbolId', 'inferredTypeId', 'resolvedTypeId', 'checkedEvidence',
	'foreignBridge', 'foreignCall', 'foreignConstruct', 'foreignIndex', 'foreignObject', 'foreignWrite',
]);

function copySyntax<T>(value: T): T {
	if (value === null || typeof value !== 'object') return value;
	if (Array.isArray(value)) return value.map(copySyntax) as T;
	const copy: Record<string, unknown> = {};
	for (const key in value) {
		if (!Object.hasOwn(value, key) || annotations.has(key)) continue;
		const child = value[key];
		copy[key] = key === 'span' ? child : copySyntax(child);
	}
	const start = syntaxStartOf(value);
	if (start !== undefined) setSyntaxStart(copy, start);
	const nameSpan = syntaxNameSpanOf(value);
	if (nameSpan !== undefined) setSyntaxNameSpan(copy, nameSpan);
	return copy as T;
}

/** Keep import identity for resolvedImports and leave earlier build results untouched. */
export function syntaxForRecheck(module: ModuleNode): ModuleNode {
	const declarations = module.declarations.map(declaration => {
		const copy = copySyntax(declaration);
		if (declaration.kind === 'RecordDeclaration' && copy.kind === 'RecordDeclaration') {
			setRecordDeclarationSpan(copy, recordDeclarationSpanOf(declaration));
		}
		return copy;
	});
	return { ...module, declarations };
}
