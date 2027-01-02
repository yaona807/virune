import { lex } from '@virune/compiler/experimental';
import type { AnalysisSnapshot } from '../analysis/project-manager.js';
import type { IndexedSymbol, SymbolOccurrence } from '../analysis/semantic-index.js';
import {
	DocumentHighlightKind,
	SymbolKind,
	TextEdit,
	WorkspaceEdit,
	type CallHierarchyIncomingCall,
	type CallHierarchyItem,
	type CallHierarchyOutgoingCall,
	type DocumentHighlight,
	type Location,
	type LocationLink,
	type Position,
	type PrepareRenameResult,
	type Range,
} from 'vscode-languageserver/node';
import { basename, relative, sep } from 'node:path';

export function definitionAt(snapshot: AnalysisSnapshot, uri: string, position: Position): LocationLink | undefined {
	const hit = snapshot.index.symbolAt(uri, position);
	if (hit === undefined) return undefined;
	return symbolLocationLink(hit.symbol, hit.occurrence.range);
}

export function declarationAt(snapshot: AnalysisSnapshot, uri: string, position: Position): LocationLink | undefined {
	const hit = snapshot.index.symbolAt(uri, position);
	if (hit === undefined) return undefined;
	const localOccurrences = snapshot.index.references(hit.symbol.key, true).filter(occurrence => occurrence.uri === uri);
	const localDeclaration = localOccurrences.find(occurrence => occurrence.role === 'declaration' && occurrence.name === hit.occurrence.name)
		?? localOccurrences.find(occurrence => occurrence.name === hit.occurrence.name
			&& (occurrence.role === 'import' || occurrence.role === 'declaration' || occurrence.role === 'export'))
		?? localOccurrences.find(occurrence => occurrence.role === 'import' || occurrence.role === 'declaration' || occurrence.role === 'export');
	if (localDeclaration === undefined) return symbolLocationLink(hit.symbol, hit.occurrence.range);
	return {
		originSelectionRange: hit.occurrence.range,
		targetUri: localDeclaration.uri,
		targetRange: localDeclaration.range,
		targetSelectionRange: localDeclaration.range,
	};
}

export function typeDefinitionAt(snapshot: AnalysisSnapshot, uri: string, position: Position): LocationLink | undefined {
	const hit = snapshot.index.symbolAt(uri, position);
	if (hit === undefined) return undefined;
	const target = snapshot.index.typeDefinitionFor(hit.symbol) ?? (hit.symbol.kind === 'type' ? hit.symbol : undefined);
	return target === undefined ? undefined : symbolLocationLink(target, hit.occurrence.range);
}

export function referencesAt(
	snapshot: AnalysisSnapshot,
	uri: string,
	position: Position,
	includeDeclaration: boolean,
): readonly Location[] {
	const hit = snapshot.index.symbolAt(uri, position);
	return hit === undefined ? [] : snapshot.index.locations(hit.symbol.key, includeDeclaration);
}

export function documentHighlightsAt(snapshot: AnalysisSnapshot, uri: string, position: Position): readonly DocumentHighlight[] {
	const hit = snapshot.index.symbolAt(uri, position);
	if (hit === undefined) return [];
	return snapshot.index.references(hit.symbol.key, true)
		.filter(occurrence => occurrence.uri === uri)
		.map(occurrence => ({ range: occurrence.range, kind: highlightKind(occurrence.role) }));
}

function renameTarget(snapshot: AnalysisSnapshot, uri: string, position: Position) {
	const hit = snapshot.index.symbolAt(uri, position);
	if (hit === undefined || hit.symbol.external || hit.symbol.kind === 'builtin') return undefined;
	const references = renameReferences(snapshot, hit.symbol, hit.occurrence);
	// In a record pattern, { Large } binds Large. Expanding the field
	// to { renamed: Large } would parse Large as a nullary variant.
	if (hit.symbol.kind === 'field' && /^[A-Z]/u.test(hit.occurrence.name)
		&& references.some(item => item.syntax === 'patternField' && item.shorthand)) return undefined;
	// Keep dependency definitions navigable. Only a project-local alias may
	// be renamed independently of its installed provider.
	for (const target of new Set(references.map(item => item.uri))) {
		const path = snapshot.index.moduleForUri(target)?.source.path;
		if (path === undefined || relative(snapshot.root, path).split(sep).includes('node_modules')) return undefined;
	}
	return { ...hit, references };
}

export function prepareRenameAt(snapshot: AnalysisSnapshot, uri: string, position: Position): PrepareRenameResult | undefined {
	const hit = renameTarget(snapshot, uri, position);
	if (hit === undefined) return undefined;
	return { range: hit.occurrence.range, placeholder: hit.occurrence.name };
}

export function renameAt(snapshot: AnalysisSnapshot, uri: string, position: Position, newName: string): WorkspaceEdit | undefined {
	const token = lex(newName).tokens[0];
	if (token?.image !== newName || (token.tokenType.name !== 'Identifier'
		&& !token.tokenType.CATEGORIES?.some(type => type.name === 'Identifier'))) return undefined;
	const hit = renameTarget(snapshot, uri, position);
	if (hit === undefined) return undefined;
	const { references } = hit;
	// The lookahead for Name { ... } and Name(...) in patterns requires
	// the Identifier token itself. Contextual words work in other positions.
	if (token.tokenType.name !== 'Identifier' && references.some(item => item.syntax === 'patternHead')) return undefined;
	// The parser distinguishes record construction and bare variants
	// from bindings by the first letter of the identifier.
	const uppercase = /^[A-Z]/u.test(newName);
	if (newName !== hit.occurrence.name && references.some(item =>
		uppercase ? item.syntax === 'patternBinding' : item.syntax === 'recordConstructor' || item.syntax === 'bareVariant')) return undefined;
	if (hit.symbol.kind === 'field') {
		const collision = [...snapshot.index.symbols.values()].some(symbol => symbol.kind === 'field'
			&& symbol.containerKey === hit.symbol.containerKey
			&& symbol.name === newName
			&& symbol.key !== hit.symbol.key);
		if (collision) return undefined;
	} else if (newName !== hit.occurrence.name && hasBindingCollision(snapshot, references, newName)) {
		return undefined;
	}
	const changes: Record<string, TextEdit[]> = {};
	for (const occurrence of references) {
		let replacement = newName;
		if (occurrence.shorthand && newName !== occurrence.name) {
			// The same token denotes both a field label and a value or binding.
			replacement = hit.symbol.kind === 'field' ? `${newName}: ${occurrence.name}` : `${occurrence.name}: ${newName}`;
		}
		(changes[occurrence.uri] ??= []).push(TextEdit.replace(occurrence.range, replacement));
	}
	return Object.keys(changes).length === 0 ? undefined : { changes };
}

// Unaliased imports share a spelling with their provider. In an aliased import
// the source token belongs to the provider and the alias starts a new binding.
function renameReferences(snapshot: AnalysisSnapshot, symbol: IndexedSymbol, selected: SymbolOccurrence): readonly SymbolOccurrence[] {
	const references = snapshot.index.references(symbol.key).filter(item => item.name === selected.name);
	if (!references.some(item => item.importedFrom !== undefined)) {
		return selected.name === symbol.name ? references : references.filter(item => item.uri === selected.uri);
	}
	const providers = new Map<string, string>();
	for (const item of references) {
		if (item.importedFrom !== undefined && !item.aliased) providers.set(item.uri, item.importedFrom);
	}
	const owner = (item: SymbolOccurrence): string => {
		let uri = item.importedFrom ?? item.uri;
		const path = new Set<string>();
		while (!path.has(uri)) {
			const from = providers.get(uri);
			if (from === undefined) break;
			path.add(uri);
			uri = from;
		}
		for (const step of path) providers.set(step, uri);
		return uri;
	};
	const target = owner(selected);
	return references.filter(item => owner(item) === target);
}

function hasBindingCollision(snapshot: AnalysisSnapshot, references: readonly SymbolOccurrence[], newName: string): boolean {
	const modules = new Set<string>();
	let local: SymbolOccurrence | undefined;
	for (const site of references) {
		if (site.typeParameters?.has(newName)) return true;
		if (site.aliased || !['definition', 'declaration', 'import', 'export'].includes(site.role)) continue;
		if (snapshot.index.moduleForUri(site.uri)?.semantic?.globalScope.lookup(newName) !== undefined) return true;
		if (site.bindingScope) local = site;
		else modules.add(site.uri);
	}
	// Virune forbids shadowing an enclosing binding. Introducing a global
	// also conflicts with existing locals, even outside its direct references.
	for (const candidate of snapshot.index.symbols.values()) {
		if (candidate.name !== newName || (candidate.kind !== 'variable' && candidate.kind !== 'parameter')) continue;
		if (modules.has(candidate.uri)) return true;
		if (candidate.uri !== local?.uri || !local.bindingScope) continue;
		const scope = local.bindingScope;
		for (const item of snapshot.index.references(candidate.key)) {
			const other = item.bindingScope;
			if (other && scope.start < other.block.end && other.start < scope.block.end) return true;
		}
	}
	return false;
}

export function prepareCallHierarchyAt(snapshot: AnalysisSnapshot, uri: string, position: Position): readonly CallHierarchyItem[] {
	const hit = snapshot.index.symbolAt(uri, position);
	if (hit === undefined || !isCallable(hit.symbol)) return [];
	return [callHierarchyItem(hit.symbol)];
}

export function incomingCalls(snapshot: AnalysisSnapshot, item: CallHierarchyItem): readonly CallHierarchyIncomingCall[] {
	const key = hierarchyKey(item);
	if (key === undefined) return [];
	const grouped = new Map<string, SymbolOccurrence[]>();
	for (const call of snapshot.index.callsTo(key)) {
		if (call.containerKey === undefined) continue;
		const values = grouped.get(call.containerKey) ?? [];
		values.push(call);
		grouped.set(call.containerKey, values);
	}
	const result: CallHierarchyIncomingCall[] = [];
	for (const [containerKey, calls] of grouped) {
		const caller = snapshot.index.symbols.get(containerKey);
		if (caller === undefined) continue;
		result.push({ from: callHierarchyItem(caller), fromRanges: calls.map(call => call.range) });
	}
	return result.sort((left, right) => left.from.name.localeCompare(right.from.name));
}

export function outgoingCalls(snapshot: AnalysisSnapshot, item: CallHierarchyItem): readonly CallHierarchyOutgoingCall[] {
	const key = hierarchyKey(item);
	if (key === undefined) return [];
	const grouped = new Map<string, SymbolOccurrence[]>();
	for (const call of snapshot.index.callsFrom(key)) {
		const values = grouped.get(call.symbolKey) ?? [];
		values.push(call);
		grouped.set(call.symbolKey, values);
	}
	const result: CallHierarchyOutgoingCall[] = [];
	for (const [calleeKey, calls] of grouped) {
		const callee = snapshot.index.symbols.get(calleeKey);
		if (callee === undefined || !isCallable(callee)) continue;
		result.push({ to: callHierarchyItem(callee), fromRanges: calls.map(call => call.range) });
	}
	return result.sort((left, right) => left.to.name.localeCompare(right.to.name));
}

function symbolLocationLink(symbol: IndexedSymbol, originSelectionRange: Range): LocationLink {
	return {
		originSelectionRange,
		targetUri: symbol.uri,
		targetRange: symbol.range,
		targetSelectionRange: symbol.selectionRange,
	};
}

function highlightKind(role: SymbolOccurrence['role']): DocumentHighlightKind {
	return role === 'write' || role === 'definition' || role === 'declaration'
		? DocumentHighlightKind.Write
		: DocumentHighlightKind.Read;
}

function isCallable(symbol: IndexedSymbol): boolean {
	return symbol.kind === 'function' || symbol.kind === 'extern' || symbol.kind === 'import';
}

function callHierarchyItem(symbol: IndexedSymbol): CallHierarchyItem {
	return {
		name: symbol.name,
		kind: symbol.kind === 'extern' ? SymbolKind.Method : SymbolKind.Function,
		uri: symbol.uri,
		range: symbol.range,
		selectionRange: symbol.selectionRange,
		detail: basename(symbol.modulePath),
		data: { symbolKey: symbol.key },
	};
}

function hierarchyKey(item: CallHierarchyItem): string | undefined {
	if (item.data === null || typeof item.data !== 'object') return undefined;
	const value = item.data as { readonly symbolKey?: unknown };
	return typeof value.symbolKey === 'string' ? value.symbolKey : undefined;
}
