import type * as A from '../ast/nodes.js';

type Pattern =
	| { readonly kind: 'wildcard' }
	| { readonly kind: 'choice'; readonly alternatives: readonly Pattern[] }
	| ConstructorPattern;

interface ConstructorPattern {
	readonly kind: 'constructor';
	readonly name: string;
	readonly fields: readonly Pattern[];
	// Empty for an open domain such as String.
	readonly family: readonly string[];
}

type Row = readonly Pattern[];
type Members = (pattern: A.VariantPattern | A.RecordPattern) => readonly string[];

const wildcard: Pattern = { kind: 'wildcard' };
const impossible: Pattern = { kind: 'choice', alternatives: [] };
const listCases = ['empty', 'cons'];

function constructed(name: string, fields: Row, family: readonly string[]): Pattern {
	return { kind: 'constructor', name, fields, family };
}

// Patterns have already been checked against the scrutinee. Use the
// declaration's field order for products and erase binding names only.
function normalize(pattern: A.Pattern, members: Members): Pattern {
	const child = (item: A.Pattern) => normalize(item, members);
	switch (pattern.kind) {
		case 'BindingPattern':
		case 'WildcardPattern': return wildcard;
		// Int and String are open domains. A finite union of literals or
		// bounded ranges cannot cover them. Only the rows that place no
		// restriction on this column can prove the whole matrix exhaustive.
		case 'RangePattern': return impossible;
		case 'LiteralPattern': return pattern.literalKind === 'Bool'
			? constructed(String(pattern.value), [], ['true', 'false']) : impossible;
		case 'VariantPattern': return constructed(pattern.name, pattern.values.map(child), members(pattern));
		case 'TuplePattern': return constructed('tuple', pattern.items.map(child), ['tuple']);
		case 'RecordPattern': {
			const fields = new Map<string, Pattern>();
			for (const field of pattern.fields) {
				fields.set(field.name, intersect(fields.get(field.name) ?? wildcard, child(field.pattern)));
			}
			// Every pattern in this column has the same checked record type,
			// even when imports use different local names for its constructor.
			return constructed('record', members(pattern).map(name => fields.get(name) ?? wildcard), ['record']);
		}
		case 'ListPattern': {
			let tail: Pattern = pattern.rest ? wildcard : constructed('empty', [], listCases);
			for (let i = pattern.items.length - 1; i >= 0; i--) tail = constructed('cons', [child(pattern.items[i]!), tail], listCases);
			return tail;
		}
		case 'OrPattern': return choice(pattern.alternatives.map(child));
	}
}

function choice(items: Row): Pattern {
	const alternatives = items.filter(item => item !== impossible);
	if (alternatives.length <= 1) return alternatives[0] ?? impossible;
	// Prove an exhaustive choice once, before it forms a product with
	// the independent choices in later fields.
	if (exhaustive(alternatives.map(item => [item]))) return wildcard;
	return { kind: 'choice', alternatives };
}

// The evaluator tests each occurrence of a field, even if another
// occurrence also binds it. Both predicates constrain the same column.
function intersect(left: Pattern, right: Pattern): Pattern {
	if (left.kind === 'wildcard') return right;
	if (right.kind === 'wildcard') return left;
	if (left.kind === 'choice') return choice(left.alternatives.map(item => intersect(item, right)));
	if (right.kind === 'choice') return choice(right.alternatives.map(item => intersect(left, item)));
	if (left.kind !== 'constructor' || right.kind !== 'constructor' || left.name !== right.name) return impossible;
	if (left.family === listCases && left.name === 'cons') return intersectLists(left, right);
	return constructed(left.name, left.fields.map((item, i) => intersect(item, right.fields[i]!)), left.family);
}

// The cons chain is introduced by normalization, not by source nesting.
function intersectLists(left: Pattern, right: Pattern): Pattern {
	const items: Pattern[] = [];
	while (left.kind === 'constructor' && right.kind === 'constructor' && left.name === 'cons' && right.name === 'cons') {
		const item = intersect(left.fields[0]!, right.fields[0]!);
		if (item === impossible) return impossible;
		items.push(item);
		left = left.fields[1]!;
		right = right.fields[1]!;
	}
	let tail = intersect(left, right);
	while (items.length) tail = constructed('cons', [items.pop()!, tail], listCases);
	return tail;
}

function expandHead(row: Row, output: Row[]): void {
	const first = row[0]!;
	if (first.kind !== 'choice') output.push(row);
	else for (const alternative of first.alternatives) expandHead([alternative, ...row.slice(1)], output);
}

function specialize(rows: readonly Row[], pattern: ConstructorPattern): Row[] {
	const result: Row[] = [];
	for (const row of rows) {
		const head = row[0]!;
		if (head === wildcard) result.push([...pattern.fields.map(() => wildcard), ...row.slice(1)]);
		else if (head.kind === 'constructor' && head.name === pattern.name) result.push([...head.fields, ...row.slice(1)]);
	}
	return result;
}

// Different alternatives often reduce to exactly the same remaining
// patterns. Key only branching questions, using node identity rather
// than serializing the syntax or the contents of long lists.
class Branches {
	readonly #ids = new Map<Pattern, number>();
	readonly #seen = new Set<string>();

	private rowKey(row: Row): string {
		return row.map(item => {
			if (!this.#ids.has(item)) this.#ids.set(item, this.#ids.size);
			return this.#ids.get(item)!;
		}).join(',');
	}

	public repeated(matrix: readonly Row[]): boolean {
		const key = matrix.map(row => this.rowKey(row)).join('|');
		if (this.#seen.has(key)) return true;
		this.#seen.add(key);
		return false;
	}
}

// Specialize a column at a time, retaining all the other constraints
// in each row. Testing fields independently loses their correlations.
function exhaustive(matrix: readonly Row[]): boolean {
	const pending: (readonly Row[])[] = [matrix];
	let branches: Branches | undefined;
	while (pending.length) {
		const current = pending.pop()!;
		if (!current.length) return false;
		if (current.some(row => row.every(field => field === wildcard))) continue;
		const rows: Row[] = [];
		for (const row of current) expandHead(row, rows);

		// A missing constructor can only be covered by a wildcard. This also
		// terminates on recursive types: never unfold an unconstrained field.
		const constructors = new Map<string, ConstructorPattern>();
		const defaults: Row[] = [];
		for (const [first, ...rest] of rows) {
			if (first === wildcard) defaults.push(rest);
			else if (first?.kind === 'constructor') constructors.set(first.name, first);
		}
		const family = constructors.values().next().value?.family;
		if (!family?.length || family.some(name => !constructors.has(name))) {
			pending.push(defaults);
			continue;
		}
		if (family.length > 1 && (branches ??= new Branches()).repeated(current)) continue;
		for (const item of constructors.values()) pending.push(specialize(rows, item));
	}
	return true;
}

export class PatternCoverage {
	readonly #cases = new Map<string, Row[]>();
	#wildcard = false;
	#family: readonly string[] = [];

	public constructor(private readonly members: Members) {}

	public add(pattern: A.Pattern): void {
		if (!this.#wildcard) this.cover(normalize(pattern, this.members));
	}

	private cover(item: Pattern): void {
		switch (item.kind) {
			case 'wildcard': this.#wildcard = true; break;
			case 'choice': for (const option of item.alternatives) this.cover(option); break;
			case 'constructor': {
				this.#family = item.family;
				const group = this.#cases.get(item.name);
				if (group) group.push(item.fields);
				else this.#cases.set(item.name, [item.fields]);
				break;
			}
		}
	}

	public mentions(name: string): boolean { return this.#cases.has(name); }

	public missing(name: string): boolean {
		if (this.#wildcard) return false;
		const group = this.#cases.get(name);
		return !group || !exhaustive(group);
	}

	public get exhaustive(): boolean {
		return this.#wildcard || (this.#family.length > 0 && this.#family.every(name => !this.missing(name)));
	}
}
