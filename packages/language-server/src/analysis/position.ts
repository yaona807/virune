import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SourceFile, SourcePosition, SourceSpan } from '@virune/compiler/experimental';
import type { Position, Range } from 'vscode-languageserver/node';

export function uriToFilePath(uri: string): string | undefined {
	try {
		const value = new URL(uri);
		return value.protocol === 'file:' ? resolve(fileURLToPath(value)) : undefined;
	} catch {
		return undefined;
	}
}

export function filePathToUri(path: string): string {
	return pathToFileURL(path).href;
}

export function sourcePositionToPosition(position: SourcePosition): Position {
	return {
		line: Math.max(0, position.line - 1),
		character: Math.max(0, position.column - 1),
	};
}

export function sourceSpanToRange(span: SourceSpan): Range {
	return {
		start: sourcePositionToPosition(span.start),
		end: sourcePositionToPosition(span.end),
	};
}

// An edit replaces the SourceFile even when the path and file ID are reused.
// Keep UTF-16 offsets for this immutable snapshot, including the final empty line.
const startsBySource = new WeakMap<SourceFile, readonly number[]>();

function lineStarts(source: SourceFile): readonly number[] {
	const cached = startsBySource.get(source);
	if (cached !== undefined) return cached;
	const starts = [0];
	for (let i = source.text.indexOf('\n'); i >= 0; i = source.text.indexOf('\n', i + 1)) {
		starts.push(i + 1);
	}
	startsBySource.set(source, starts);
	return starts;
}

export function positionToOffset(source: SourceFile, position: Position): number {
	const start = position.line > 0 ? lineStarts(source)[Math.ceil(position.line)] : 0;
	if (start === undefined) return source.text.length;
	return Math.min(source.text.length, start + Math.max(0, position.character));
}

export function offsetToPosition(source: SourceFile, targetOffset: number): Position {
	const offset = Math.max(0, Math.min(source.text.length, targetOffset));
	const starts = lineStarts(source);
	const boundary = Math.ceil(offset);
	let line = 0;
	let end = starts.length;
	while (line + 1 < end) {
		const mid = Math.floor((line + end) / 2);
		if (starts[mid]! <= boundary) line = mid;
		else end = mid;
	}
	return { line, character: offset - starts[line]! };
}

export function fullDocumentRange(source: SourceFile): Range {
	return { start: { line: 0, character: 0 }, end: offsetToPosition(source, source.text.length) };
}

export function nameRange(source: SourceFile, span: SourceSpan, name: string): Range {
	const start = positionToOffset(source, sourcePositionToPosition(span.start));
	const end = positionToOffset(source, sourcePositionToPosition(span.end));
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
	const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name);
	const pattern = new RegExp(identifier ? `\\b${escaped}\\b` : escaped, 'u');
	const spanText = source.text.slice(start, Math.max(start, end));
	const spanMatch = pattern.exec(spanText);
	if (spanMatch !== null) return rangeFromOffsets(source, start + spanMatch.index, start + spanMatch.index + name.length);

	const lineStart = source.text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
	const nextNewLine = source.text.indexOf('\n', start);
	const lineEnd = nextNewLine < 0 ? source.text.length : nextNewLine;
	const lineText = source.text.slice(lineStart, lineEnd);
	const lineMatch = pattern.exec(lineText);
	if (lineMatch !== null) return rangeFromOffsets(source, lineStart + lineMatch.index, lineStart + lineMatch.index + name.length);

	const declarationMatch = /\b(?:fn|record|enum|newtype|type|let|const)\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)/u.exec(lineText);
	if (declarationMatch?.[1] !== undefined) {
		const index = lineText.indexOf(declarationMatch[1], declarationMatch.index);
		return rangeFromOffsets(source, lineStart + index, lineStart + index + declarationMatch[1].length);
	}

	const matches = [...source.text.matchAll(new RegExp(identifier ? `\\b${escaped}\\b` : escaped, 'gu'))];
	const nearest = matches.sort((left, right) => {
		const leftIndex = left.index ?? 0;
		const rightIndex = right.index ?? 0;
		return Math.abs(leftIndex - span.start.offset) - Math.abs(rightIndex - span.start.offset);
	})[0];
	if (nearest?.index !== undefined) return rangeFromOffsets(source, nearest.index, nearest.index + name.length);
	return rangeFromOffsets(source, start, Math.min(source.text.length, start + Math.max(1, name.length)));
}

function rangeFromOffsets(source: SourceFile, start: number, end: number): Range {
	return { start: offsetToPosition(source, start), end: offsetToPosition(source, end) };
}

export function spanContainsOffset(source: SourceFile, span: SourceSpan, offset: number): boolean {
	const start = positionToOffset(source, sourcePositionToPosition(span.start));
	const end = positionToOffset(source, sourcePositionToPosition(span.end));
	return offset >= start && offset <= Math.max(start, end);
}

export function spanLength(source: SourceFile, span: SourceSpan): number {
	const start = positionToOffset(source, sourcePositionToPosition(span.start));
	const end = positionToOffset(source, sourcePositionToPosition(span.end));
	return Math.max(0, end - start);
}
