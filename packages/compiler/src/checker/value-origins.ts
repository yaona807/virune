import type * as A from '../ast/nodes.js';
import type { SymbolInfo } from '../binder/symbols.js';
import type { NodeId, SymbolId } from '../source.js';

// A constructor holds its arguments without invoking callbacks. An ordinary
// function with the same signature need not. Keep only facts established by
// resolved symbols and immutable bindings, independent of the callback sets.
const none = Symbol('None');
const query = Symbol('collection query');
const newtype = Symbol('newtype constructor');
const listMethods = ['first', 'last', 'get', 'append', 'prepend', 'concat', 'reverse', 'take', 'drop'] as const;
type Method = typeof listMethods[number];
const operations = new Map<string, { list: Method }>(listMethods.map(list => [list, { list }]));
export interface ListProjection {
	readonly method: Method;
	readonly length: number | undefined;
	readonly index: number | undefined;
}

interface LambdaOrigin {
	readonly lambda: NodeId;
	readonly result: boolean | undefined;
}

// A number is a list length. A bare boolean is the common return value
// of synchronous lambdas whose identities can differ across paths.
type Origin = string | boolean | LambdaOrigin | number | { list: Method } | typeof query | typeof newtype | typeof none | readonly (Origin | undefined)[];

export class ValueOrigins {
	readonly #expressions = new WeakMap<A.Expression, Origin>();
	readonly #locals = new Map<SymbolId, Origin>();

	public identifier(expression: A.IdentifierExpression, symbol: SymbolInfo): void {
		if (symbol.mutable) return;
		if (symbol.kind === 'variant' || (symbol.kind === 'builtin' && ['Some', 'Ok', 'Err'].includes(symbol.name))) {
			this.#expressions.set(expression, symbol.name);
		} else if (symbol.kind === 'builtin' && symbol.name === 'None') {
			this.#expressions.set(expression, none);
		} else {
			const value = this.#locals.get(symbol.id);
			if (value !== undefined) this.#expressions.set(expression, value);
		}
	}

	public qualified(expression: A.FieldExpression): void {
		this.#expressions.set(expression, expression.field);
	}

	public newtypeConstructor(expression: A.FieldExpression): void {
		this.#expressions.set(expression, newtype);
	}

	public isNewtypeConstructor(expression: A.Expression): boolean {
		return this.#expressions.get(expression) === newtype;
	}

	public builtin(expression: A.FieldExpression, namespace: string): void {
		// These scalar queries neither invoke nor retain the callbacks in a
		// collection. Operations with callback parameters are ordinary calls.
		if ((namespace === 'List' && ['length', 'isEmpty', 'isNotEmpty'].includes(expression.field))
			|| ((namespace === 'Set' || namespace === 'Map') && ['size', 'has'].includes(expression.field))) {
			this.#expressions.set(expression, query);
		} else if (namespace === 'List') {
			const operation = operations.get(expression.field);
			if (operation) this.#expressions.set(expression, operation);
		}
	}

	public list(expression: A.ListExpression): void {
		this.#expressions.set(expression, expression.items.length);
	}

	public projection(call: A.CallExpression, result: A.Expression): ListProjection | undefined {
		const operation = this.#expressions.get(call.callee);
		if (typeof operation !== 'object' || !('list' in operation)) return;
		const method = operation.list;
		const [first, second] = call.arguments;
		const size = first && this.#expressions.get(first);
		const length = typeof size === 'number' ? size : undefined;
		const index = second?.kind === 'LiteralExpression' && second.literalKind === 'Int' && typeof second.value === 'number' ? second.value : undefined;
		if (length !== undefined) {
			let next: number | undefined;
			switch (method) {
				case 'append': case 'prepend': next = length + 1; break;
				case 'reverse': next = length; break;
				case 'concat': {
					const other = second && this.#expressions.get(second);
					if (typeof other === 'number') next = length + other;
					break;
				}
				case 'take': if (index !== undefined) next = Math.min(length, index); break;
				case 'drop': if (index !== undefined) next = Math.max(0, length - index); break;
			}
			if (next !== undefined && Number.isSafeInteger(next)) this.#expressions.set(result, next);
		}
		return { method, length, index };
	}

	public isQuery(expression: A.Expression): boolean {
		return this.#expressions.get(expression) === query;
	}

	public lambda(expression: A.LambdaExpression, result: boolean | undefined): void {
		this.#expressions.set(expression, { lambda: expression.id, result });
	}

	public isLambda(callee: A.Expression, id: NodeId): boolean {
		const value = this.#expressions.get(callee);
		return typeof value === 'object' && 'lambda' in value && value.lambda === id;
	}

	public booleanResult(callee: A.Expression): boolean | undefined {
		const value = this.#expressions.get(callee);
		if (typeof value === 'object' && 'lambda' in value) return value.result;
		return typeof value === 'boolean' ? value : undefined;
	}

	public alias(id: SymbolId, expression: A.Expression): void {
		const value = this.#expressions.get(expression);
		if (value !== undefined) this.#locals.set(id, value);
	}

	public tuple(expression: A.TupleExpression): void {
		const items = expression.items.map(item => this.#expressions.get(item));
		if (items.some(item => item !== undefined)) this.#expressions.set(expression, items);
	}

	public bind(pattern: A.Pattern, target: A.Expression): void {
		this.bindValue(pattern, this.#expressions.get(target));
	}

	private bindValue(pattern: A.Pattern, value: Origin | undefined): void {
		if (value === undefined) return;
		if (pattern.kind === 'BindingPattern' && pattern.symbolId !== undefined) this.#locals.set(pattern.symbolId, value);
		if (pattern.kind === 'TuplePattern' && Array.isArray(value)) {
			pattern.items.forEach((item, index) => this.bindValue(item, value[index]));
		}
	}

	// Unknown branches must participate. Only an identical origin on every
	// possible path is sufficient to treat a computed callee as a constructor.
	public select(expression: A.Expression, arms: readonly A.Expression[]): void {
		if (!arms.length) return;
		const value = this.#expressions.get(arms[0]!);
		if (value !== undefined && arms.every(arm => this.#expressions.get(arm) === value)) {
			this.#expressions.set(expression, value);
			return;
		}
		// Distinct callbacks can still agree on a Boolean result.
		const result = this.booleanResult(arms[0]!);
		if (result !== undefined && arms.every(arm => this.booleanResult(arm) === result)) this.#expressions.set(expression, result);
	}

	public constructorName(expression: A.Expression): string | undefined {
		const value = this.#expressions.get(expression);
		return typeof value === 'string' ? value : undefined;
	}

	public propagates(statement: A.Statement): boolean {
		const value = statement.kind === 'LetStatement' ? statement.value
			: statement.kind === 'DiscardStatement' || statement.kind === 'ExpressionStatement' ? statement.expression : undefined;
		return value?.kind === 'TryExpression' && this.#expressions.get(value.operand) === none;
	}
}
