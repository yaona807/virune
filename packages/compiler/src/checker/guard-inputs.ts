import type { Pattern } from '../ast/nodes.js';

// One possible set of inputs is a conjunction of tests on projections
// of the same scrutinee. Each projection has a closed integer interval.
// An absent projection is unconstrained. Strings and variant names need
// only equality, so assign them distinct numbers local to this guard.
type Interval = readonly [number, number];
type Region = ReadonlyMap<string, Interval>;
const any: Interval = [-Infinity, Infinity];
const bool: Interval = [0, 1];

// Splitting a product of alternatives can be exponential. If the proof
// grows too large, keep the write as a possible effect.
const maxRegions = 128;

export class GuardInputs {
	readonly #names = new Map<string, number>();
	#remaining: Region[] | undefined;

	public constructor(pattern?: Pattern, excluded: readonly Pattern[] = []) {
		this.#remaining = pattern ? this.select([new Map()], pattern, '', []) : [new Map()];
		for (const earlier of excluded) this.reaches(earlier, true);
	}

	// Only an unguarded arm or a guard known to succeed can remove
	// matching inputs from the paths available to later arms.
	public reaches(pattern: Pattern, consumes: boolean): boolean {
		if (!this.#remaining) return true;
		const rest: Region[] = [];
		const matched = this.select(this.#remaining, pattern, '', rest);
		if (!matched) return true;
		if (consumes) this.#remaining = rest;
		return matched.length > 0;
	}

	private nameId(name: string): number {
		if (!this.#names.has(name)) this.#names.set(name, this.#names.size);
		return this.#names.get(name)!;
	}

	// The matching regions continue through the remaining tests of a
	// product. A failed test is sufficient to skip the whole pattern.
	private select(inputs: Region[], pattern: Pattern, path: string, rest: Region[]): Region[] | undefined {
		if (!inputs.length) return inputs;
		const narrow = (lo: number, hi = lo, domain = any, key = path) => {
			const matched: Region[] = [];
			for (const input of inputs) {
				const [min, max] = input.get(key) ?? domain;
				const start = Math.max(min, lo);
				const end = Math.min(max, hi);
				if (start > end) rest.push(input);
				else {
					if (min < start) rest.push(new Map(input).set(key, [min, start - 1]));
					if (max > end) rest.push(new Map(input).set(key, [end + 1, max]));
					matched.push(start === min && end === max ? input : new Map(input).set(key, [start, end]));
				}
			}
			inputs = matched;
		};
		switch (pattern.kind) {
			case 'WildcardPattern': case 'BindingPattern': break;
			case 'LiteralPattern': {
				const value = pattern.value;
				if (typeof value === 'boolean') narrow(+value, +value, bool);
				else if (typeof value === 'string') narrow(this.nameId(value));
				else {
					narrow(value);
					// Equality can distinguish signed zero. A range includes both.
					if (value === 0) narrow(0, 0, bool, path + ':sign');
				}
				break;
			}
			case 'RangePattern': narrow(pattern.start, pattern.end); break;
			case 'OrPattern': {
				const union: Region[] = [];
				for (const alternative of pattern.alternatives) {
					const skipped: Region[] = [];
					const matches = this.select(inputs, alternative, path, skipped);
					if (!matches || union.length + matches.length > maxRegions) return;
					union.push(...matches);
					inputs = skipped;
				}
				rest.push(...inputs);
				inputs = union;
				break;
			}
			case 'RecordPattern':
				for (const field of pattern.fields) {
					const matches = this.select(inputs, field.pattern, path + '.' + field.name, rest);
					if (!matches) return;
					inputs = matches;
				}
				break;
			case 'VariantPattern': case 'ListPattern': case 'TuplePattern': {
				if (pattern.kind === 'VariantPattern') narrow(this.nameId(pattern.name));
				if (pattern.kind === 'ListPattern') narrow(pattern.items.length, pattern.rest ? Infinity : pattern.items.length, [0, Infinity]);
				const items = pattern.kind === 'VariantPattern' ? pattern.values : pattern.items;
				for (const [i, item] of items.entries()) {
					const matches = this.select(inputs, item, path + '.' + i, rest);
					if (!matches) return;
					inputs = matches;
				}
				break;
			}
		}
		return rest.length <= maxRegions ? inputs : undefined;
	}
}
