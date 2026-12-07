import type { IRecognitionException } from 'chevrotain';
import type { Diagnostic } from '../diagnostics/diagnostic.js';
import type { SourceFile } from '../source.js';

export function parserDiagnostic(source: SourceFile, error: IRecognitionException): Diagnostic {
	const token = error.token;
	const startOffset = finitePosition(token.startOffset, source.text.length, 0);
	const endOffset = Math.min(source.text.length, Math.max(startOffset, finitePosition(token.endOffset, startOffset, 0)));
	const startLine = finitePosition(token.startLine, lineAt(source.text, startOffset), 1);
	const startColumn = finitePosition(token.startColumn, columnAt(source.text, startOffset), 1);
	const endLine = finitePosition(token.endLine, startLine, 1);
	const endColumn = finitePosition(token.endColumn, startColumn, 1) + (endOffset === startOffset ? 0 : 1);
	return {
		code: 'L0002', severity: 'error', message: error.message,
		span: {
			fileId: source.id,
			start: { offset: startOffset, line: startLine, column: startColumn },
			end: { offset: endOffset, line: endLine, column: endColumn },
		},
	};
}

function finitePosition(value: number | undefined, fallback: number, minimum: number): number {
	return value !== undefined && Number.isFinite(value) && value >= minimum ? value : fallback;
}

function lineAt(text: string, offset: number): number {
	let line = 1;
	for (let index = 0; index < offset; index++) if (text[index] === '\n') line++;
	return line;
}

function columnAt(text: string, offset: number): number {
	return offset === 0 ? 1 : offset - text.lastIndexOf('\n', offset - 1);
}
