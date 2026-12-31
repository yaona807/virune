// Partial, static field operations in named functions. A with-expression
// produces a new value. Neither override nor carry is an in-place write.
import { isAbsolute, relative, sep } from 'node:path';

const operations = ['select', 'init', 'override', 'carry', 'pattern'];

function visit(node, observe) {
	if (!node || typeof node !== 'object') return;
	if (node.kind === 'LambdaExpression') return;
	if (node.kind) observe(node);
	for (const [key, item] of Object.entries(node)) if (key !== 'span') visit(item, observe);
}

function isRecord(type) {
	return type.kind === 'named' && type.declarationKind === 'record';
}

// Report half-open compiler evidence, not a replacement range. Initializers
// and overrides anchor the supplied expression, patterns the subpattern,
// and carried values the base. Zero spans are compiler placeholders.
function anchor(node) {
	const start = node.span.start.offset;
	const end = node.span.end.offset + 1;
	return start > 0 && end > start ? { start, end } : { start: null, end: null };
}

function order(a, b) {
	if (a.caller !== b.caller) return a.caller < b.caller ? -1 : 1;
	return a.start - b.start || a.end - b.end;
}

export function indexFieldUses(project) {
	const error = project.diagnostics.find(d => d.severity === 'error');
	if (error) throw new Error('Cannot query invalid project (' + error.code + ')');
	if (!project.modules.length) throw new Error('No checked modules');
	const fields = new Map();
	const owners = new Map();
	const functions = new Set();
	const unknown = [];
	const pathOf = source => relative(project.root, source.path).split(sep).join('/');

	// Join instances, import aliases and re-exports by the checker's original
	// definition ID. Type IDs and symbol IDs are only meaningful in one arena.
	for (const { source, ast, semantic } of project.modules) {
		if (!ast || !semantic) throw new Error('Missing checked module');
		const path = pathOf(source);
		if (isAbsolute(path) || path === '..' || path.startsWith('../')) throw new Error('Non-local module');
		for (const record of ast.declarations) {
			if (record.kind !== 'RecordDeclaration') continue;
			const symbol = semantic.symbols.get(record.symbolId);
			const type = semantic.arena.get(symbol?.typeId);
			if (!isRecord(type) || !type.definitionId || symbol.span !== record.span) throw new Error('Missing record identity');
			if (owners.has(type.definitionId)) throw new Error('Duplicate record identity');
			const owner = path + '#' + record.name + '.';
			owners.set(type.definitionId, owner);
			for (const { name } of record.fields) {
				if (fields.has(owner + name)) throw new Error('Duplicate record field');
				fields.set(owner + name, []);
			}
		}
	}

	for (const { source, ast, semantic } of project.modules) {
		const { arena, symbols } = semantic;
		const patterns = new WeakMap();
		for (const fn of ast.declarations) {
			if (fn.kind !== 'FunctionDeclaration') continue;
			const caller = pathOf(source) + '#' + fn.name;
			if (functions.has(caller)) throw new Error('Duplicate function');
			functions.add(caller);
			const gap = (node, reason) => unknown.push({ caller, reason, ...anchor(node) });
			const add = (type, name, operation, node) => {
				const owner = owners.get(type.definitionId);
				const sites = owner && fields.get(owner + name);
				if (!isRecord(type) || !type.fields?.has(name) || !sites) {
					gap(node, 'missing-field-identity');
					return;
				}
				const location = anchor(node);
				// A projection ends at its field token even when several
				// receivers have the same name, e.g. value.value.value.
				if (operation === 'select') {
					const start = node.span.end.offset + 1 - name.length;
					if (start <= 0 || source.text.slice(start, start + name.length) !== name) return gap(node, 'unknown-member-span');
					location.start = start;
					location.end = start + name.length;
				}
				sites.push({ caller, operation, ...location });
			};
			visit(fn.body, node => {
				switch (node.kind) {
					case 'FieldExpression': {
						const target = node.target;
						const type = arena.get(target.inferredTypeId);
						const kind = symbols.get(target.symbolId)?.kind;
						// Namespaces, constructors and list members have no
						// project record slot. Never infer one from spelling.
						if (kind === 'builtin' || kind === 'type' || type.kind === 'list') return;
						if (!isRecord(type)) return gap(node, type.kind === 'foreign' ? 'foreign' : 'unknown-receiver');
						return add(type, node.field, 'select', node);
					}
					case 'RecordExpression': {
						const type = arena.get(node.inferredTypeId);
						for (const entry of node.entries) add(type, entry.name, 'init', entry.value);
						return;
					}
					case 'RecordUpdateExpression': {
						const type = arena.get(node.base.inferredTypeId);
						if (!isRecord(type) || !type.fields || !owners.has(type.definitionId)) return gap(node, 'unknown-update');
						const replaced = new Set();
						for (const entry of node.entries) {
							add(type, entry.name, 'override', entry.value);
							replaced.add(entry.name);
						}
						for (const name of type.fields.keys()) {
							if (!replaced.has(name)) add(type, name, 'carry', node.base);
						}
						return;
					}
					case 'MatchExpression':
						for (const arm of node.arms) patterns.set(arm.pattern, arena.get(node.target.inferredTypeId));
						return;
					case 'RecordPattern': {
						// checkPattern checks each subpattern against the declared
						// field type. Never pass the outer type to a nested pattern.
						const type = patterns.get(node);
						if (!type || !isRecord(type)) return gap(node, 'unknown-pattern');
						for (const field of node.fields) {
							add(type, field.name, 'pattern', field.pattern);
							patterns.set(field.pattern, arena.get(type.fields?.get(field.name)));
						}
						return;
					}
					case 'LiteralExpression':
						// Interpolation has no checked member node. Flag a superset
						// of possible member placeholders, including escaped text.
						if (node.literalKind === 'String' && node.value.includes('{') && node.value.includes('.')) {
							gap(node, 'possible-interpolation');
						}
						return;
				}
			});
		}
	}
	for (const sites of fields.values()) sites.sort(order);
	return { fields, functions, unknown: unknown.sort(order) };
}

export function queryFieldUses(index, field, operation) {
	const sites = index.fields.get(field);
	if (!sites) throw new Error('Field outside the checked scope');
	if (!operations.includes(operation)) throw new Error('Unknown field operation');
	return {
		field, operation,
		matches: sites.filter(site => site.operation === operation),
		scope: 'Named function bodies only, excluding lambdas and implicit generated accesses. Partial. Gaps cover all checked functions.',
		unknown: index.unknown,
	};
}
