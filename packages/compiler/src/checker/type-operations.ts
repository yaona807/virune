import { DiagnosticBag } from '../diagnostics/diagnostic.js';
import type { SourceSpan, TypeId } from '../source.js';
import { TypeArena, type Type } from '../types/types.js';

type NamedType = Extract<Type, { readonly kind: 'named' }>;
interface AppliedNamed { readonly base: TypeId; readonly substitutions: ReadonlyMap<string, TypeId> }

export interface TypeOperationsOptions {
	readonly arena: TypeArena;
	readonly diagnostics: DiagnosticBag;
}

/** Pure type-relation and substitution operations shared by checker phases. */
export class TypeOperations {
	readonly #arena: TypeArena;
	readonly #diagnostics: DiagnosticBag;
	readonly #appliedNamed = new Map<TypeId, AppliedNamed>();
	readonly #specializedNamed = new Map<string, TypeId>();

	public constructor(options: TypeOperationsOptions) {
		this.#arena = options.arena;
		this.#diagnostics = options.diagnostics;
	}

	public isAssignable(source: TypeId, target: TypeId): boolean {
		return this.isAssignableAlongAliasPath(source, target);
	}

	private isAssignableAlongAliasPath(source: TypeId, target: TypeId, activeAliases?: Set<string>): boolean {
		if (source === this.#arena.error || target === this.#arena.error || this.#arena.equals(source, target) || source === this.#arena.never || target === this.#arena.unknown) return true;
		const targetType = this.#arena.get(target);
		if (targetType.kind === 'option' && this.isAssignableAlongAliasPath(source, targetType.value, activeAliases)) return true;
		const sourceType = this.#arena.get(source);
		if (sourceType.kind === 'function' && targetType.kind === 'function') {
			if (sourceType.async !== targetType.async || sourceType.parameters.length !== targetType.parameters.length) return false;
			if (!sourceType.parameters.every((parameter, index) => this.isAssignableAlongAliasPath(targetType.parameters[index]!, parameter, activeAliases))) return false;
			if (!this.isAssignableAlongAliasPath(sourceType.result, targetType.result, activeAliases)) return false;
			return targetType.effects.includes('*') || sourceType.effects.every(effect => targetType.effects.includes(effect));
		}
		const sourceAlias = sourceType.kind === 'named' && sourceType.declarationKind === 'alias' ? sourceType.underlying : undefined;
		const targetAlias = targetType.kind === 'named' && targetType.declarationKind === 'alias' ? targetType.underlying : undefined;
		if (sourceAlias === undefined && targetAlias === undefined) return false;

		// A repeated comparison has not established assignability along this alias path.
		const path = activeAliases ?? new Set<string>();
		const comparison = `${source}:${target}`;
		if (path.has(comparison)) return false;
		path.add(comparison);
		try {
			// Preserve the existing order: unwrap the source alias before the target.
			return sourceAlias !== undefined
				? this.isAssignableAlongAliasPath(sourceAlias, target, path)
				: this.isAssignableAlongAliasPath(source, targetAlias!, path);
		} finally {
			path.delete(comparison);
		}
	}

	public listElementOf(typeId: TypeId | undefined): TypeId | undefined { if (typeId === undefined) return undefined; const type = this.#arena.get(typeId); return type.kind === 'list' ? type.element : undefined; }
	public setElementOf(typeId: TypeId | undefined): TypeId | undefined { if (typeId === undefined) return undefined; const type = this.#arena.get(typeId); return type.kind === 'set' ? type.element : undefined; }
	public mapKeyOf(typeId: TypeId | undefined): TypeId | undefined { if (typeId === undefined) return undefined; const type = this.#arena.get(typeId); return type.kind === 'map' ? type.key : undefined; }

	public isMustUse(typeId: TypeId, seen = new Set<TypeId>()): boolean {
		if (seen.has(typeId)) return false; seen.add(typeId);
		const type = this.#arena.get(typeId);
		if (type.kind === 'future' || type.kind === 'result') return true;
		if (type.kind === 'foreign') return type.snapshot.mustUse === true;
		if (type.kind === 'named') return type.mustUse === true || type.name === 'Stream' || type.name === 'FileHandle' || (type.declarationKind === 'alias' && type.underlying !== undefined && this.isMustUse(type.underlying, seen));
		return false;
	}

	public supportsHash(typeId: TypeId, seen = new Set<TypeId>()): boolean {
		if (seen.has(typeId)) return true; seen.add(typeId);
		const type = this.#arena.get(typeId);
		if (type.kind === 'primitive') return ['Bool', 'Int', 'BigInt', 'String', 'Unit'].includes(type.name);
		if (type.kind === 'list' || type.kind === 'set' || type.kind === 'option') return this.supportsHash(type.kind === 'list' || type.kind === 'set' ? type.element : type.value, seen);
		if (type.kind === 'map') return this.supportsHash(type.key, seen) && this.supportsHash(type.value, seen);
		if (type.kind === 'result') return this.supportsHash(type.value, seen) && this.supportsHash(type.error, seen);
		if (type.kind === 'tuple') return type.items.every(item => this.supportsHash(item, seen));
		if (type.kind === 'named') {
			if (type.derives?.has('Hash') === true) return true;
			if ((type.declarationKind === 'newtype' || type.declarationKind === 'alias') && type.underlying !== undefined) return this.supportsHash(type.underlying, seen);
			return false;
		}
		return false;
	}

	public containsTypeVariable(typeId: TypeId, seen = new Set<TypeId>()): boolean {
		const pending = [typeId];
		while (pending.length > 0) {
			const id = pending.pop()!;
			if (seen.has(id)) continue;
			seen.add(id);
			const type = this.#arena.get(id);
			if (type.kind === 'typeVariable') return true;
			switch (type.kind) {
				case 'list': case 'set': pending.push(type.element); break;
				case 'option': case 'future': pending.push(type.value); break;
				case 'map': pending.push(type.value, type.key); break;
				case 'result': pending.push(type.error, type.value); break;
				case 'tuple': for (let i = type.items.length - 1; i >= 0; i--) pending.push(type.items[i]!); break;
				case 'function':
					pending.push(type.result);
					for (let i = type.parameters.length - 1; i >= 0; i--) pending.push(type.parameters[i]!);
					break;
				case 'named': for (let i = type.arguments.length - 1; i >= 0; i--) pending.push(type.arguments[i]!); break;
			}
		}
		return false;
	}

	public supportsDerive(typeId: TypeId, derive: 'Debug', seen = new Set<TypeId>()): boolean {
		if (seen.has(typeId)) return true;
		seen.add(typeId);
		const type = this.#arena.get(typeId);
		if (type.kind === 'primitive') return type.name !== 'Unknown';
		if (type.kind === 'list' || type.kind === 'set' || type.kind === 'option' || type.kind === 'future') return this.supportsDerive(type.kind === 'future' ? type.value : type.kind === 'list' || type.kind === 'set' ? type.element : type.value, derive, seen);
		if (type.kind === 'map') return this.supportsDerive(type.key, derive, seen) && this.supportsDerive(type.value, derive, seen);
		if (type.kind === 'result') return this.supportsDerive(type.value, derive, seen) && this.supportsDerive(type.error, derive, seen);
		if (type.kind === 'tuple') return type.items.every(item => this.supportsDerive(item, derive, seen));
		if (type.kind === 'named') {
			if (type.derives?.has(derive) === true) return true;
			if ((type.declarationKind === 'newtype' || type.declarationKind === 'alias') && type.underlying !== undefined) return this.supportsDerive(type.underlying, derive, seen);
			return false;
		}
		return false;
	}

	public supportsJson(typeId: TypeId, seen = new Set<TypeId>()): boolean {
		const pending = [typeId];
		while (pending.length > 0) {
			const id = pending.pop()!;
			if (seen.has(id)) continue;
			seen.add(id);
			const type = this.#arena.get(id);
			switch (type.kind) {
				case 'primitive': if (!['Bool', 'Int', 'Float', 'String', 'Unit', 'Unknown'].includes(type.name)) return false; break;
				case 'list': case 'set': pending.push(type.element); break;
				case 'option': pending.push(type.value); break;
				case 'map': if (!this.#arena.equals(type.key, this.#arena.string)) return false; pending.push(type.value); break;
				case 'result': pending.push(type.error, type.value); break;
				case 'tuple': for (let i = type.items.length - 1; i >= 0; i--) pending.push(type.items[i]!); break;
				case 'named':
					if (type.derives?.has('Json') === true || type.name === 'JsonError') break;
					if ((type.declarationKind === 'newtype' || type.declarationKind === 'alias') && type.underlying !== undefined) pending.push(type.underlying);
					else return false;
					break;
				default: return false;
			}
		}
		return true;
	}

	public supportsDerivedEq(typeId: TypeId, owner: TypeId, seen = new Set<TypeId>()): boolean {
		if (typeId === owner || seen.has(typeId)) return true; seen.add(typeId);
		const type = this.#arena.get(typeId);
		if (type.kind === 'primitive') return ['Bool', 'Int', 'BigInt', 'String', 'Unit'].includes(type.name);
		if (type.kind === 'list' || type.kind === 'set' || type.kind === 'option') return this.supportsDerivedEq(type.kind === 'list' ? type.element : type.kind === 'set' ? type.element : type.value, owner, seen);
		if (type.kind === 'map') return this.supportsDerivedEq(type.key, owner, seen) && this.supportsDerivedEq(type.value, owner, seen);
		if (type.kind === 'result') return this.supportsDerivedEq(type.value, owner, seen) && this.supportsDerivedEq(type.error, owner, seen);
		if (type.kind === 'tuple') return type.items.every(item => this.supportsDerivedEq(item, owner, seen));
		if (type.kind === 'named') {
			if (type.derives?.has('Eq') === true) return true;
			if ((type.declarationKind === 'newtype' || type.declarationKind === 'alias') && type.underlying !== undefined) return this.supportsDerivedEq(type.underlying, owner, seen);
			return false;
		}
		return false;
	}

	public supportsEq(typeId: TypeId, seen = new Set<TypeId>()): boolean {
		if (seen.has(typeId)) return true; seen.add(typeId);
		const type = this.#arena.get(typeId);
		if (type.kind === 'primitive') return ['Bool', 'Int', 'Float', 'BigInt', 'String', 'Unit'].includes(type.name);
		if (type.kind === 'list' || type.kind === 'set' || type.kind === 'option') return this.supportsEq(type.kind === 'list' ? type.element : type.kind === 'set' ? type.element : type.value, seen);
		if (type.kind === 'map') return this.supportsEq(type.key, seen) && this.supportsEq(type.value, seen);
		if (type.kind === 'result') return this.supportsEq(type.value, seen) && this.supportsEq(type.error, seen);
		if (type.kind === 'tuple') return type.items.every(item => this.supportsEq(item, seen));
		if (type.kind === 'named') {
			if (type.derives?.has('Eq') === true) return true;
			if ((type.declarationKind === 'newtype' || type.declarationKind === 'alias') && type.underlying !== undefined) return this.supportsEq(type.underlying, seen);
			return false;
		}
		return false;
	}

	public commonType(types: readonly TypeId[], span: SourceSpan): TypeId {
		if (types.length === 0) return this.#arena.unit;
		let current = types[0]!;
		for (const type of types.slice(1)) {
			if (this.isAssignable(type, current)) continue;
			if (this.isAssignable(current, type)) current = type;
			else { this.#diagnostics.error('L2042', `Incompatible result types ${this.#arena.display(current)} and ${this.#arena.display(type)}`, span); return this.#arena.error; }
		}
		return current;
	}

	public unify(pattern: TypeId, actual: TypeId, substitutions: Map<string, TypeId>): void {
		const patternType = this.#arena.get(pattern);
		const actualType = this.#arena.get(actual);
		if (patternType.kind === 'typeVariable') {
			const existing = substitutions.get(patternType.name);
			if (existing === undefined) substitutions.set(patternType.name, actual);
			return;
		}
		if (patternType.kind === 'list' && actualType.kind === 'list') this.unify(patternType.element, actualType.element, substitutions);
		else if (patternType.kind === 'set' && actualType.kind === 'set') this.unify(patternType.element, actualType.element, substitutions);
		else if (patternType.kind === 'map' && actualType.kind === 'map') { this.unify(patternType.key, actualType.key, substitutions); this.unify(patternType.value, actualType.value, substitutions); }
		else if (patternType.kind === 'tuple' && actualType.kind === 'tuple' && patternType.items.length === actualType.items.length) patternType.items.forEach((item, index) => this.unify(item, actualType.items[index]!, substitutions));
		else if (patternType.kind === 'option' && actualType.kind === 'option') this.unify(patternType.value, actualType.value, substitutions);
		else if (patternType.kind === 'result' && actualType.kind === 'result') { this.unify(patternType.value, actualType.value, substitutions); this.unify(patternType.error, actualType.error, substitutions); }
		else if (patternType.kind === 'future' && actualType.kind === 'future') this.unify(patternType.value, actualType.value, substitutions);
		else if (patternType.kind === 'function' && actualType.kind === 'function' && patternType.parameters.length === actualType.parameters.length) {
			patternType.parameters.forEach((item, index) => this.unify(item, actualType.parameters[index]!, substitutions));
			this.unify(patternType.result, actualType.result, substitutions);
		}
		else if (patternType.kind === 'named' && actualType.kind === 'named' && patternType.definitionId === actualType.definitionId && patternType.arguments.length === actualType.arguments.length) patternType.arguments.forEach((item, index) => this.unify(item, actualType.arguments[index]!, substitutions));
	}

	/** Apply a nominal declaration without copying its transitive member graph. */
	public applyNamed(baseId: TypeId, args: readonly TypeId[], substitutions: ReadonlyMap<string, TypeId>, intern = false): TypeId {
		const base = this.#arena.get(baseId);
		if (base.kind !== 'named') return baseId;
		const key = `${baseId}<${args.join(',')}>`;
		if (intern) {
			const existing = this.#specializedNamed.get(key);
			if (existing !== undefined) return existing;
		}
		const named: NamedType = { kind: 'named', name: base.name, definitionId: base.definitionId, declarationKind: base.declarationKind, arguments: args, ...(base.derives === undefined ? {} : { derives: base.derives }), ...(base.mustUse === undefined ? {} : { mustUse: base.mustUse }) };
		let fields: ReadonlyMap<string, TypeId> | undefined;
		let variants: ReadonlyMap<string, readonly TypeId[]> | undefined;
		// Only finalized member templates use this path. Pending recursive
		// references retain the existing incomplete snapshot semantics.
		if (base.declarationKind === 'record') Object.defineProperty(named, 'fields', { enumerable: true, get: () => {
			if (fields === undefined && base.fields !== undefined) fields = new Map([...base.fields].map(([name, field]) => [name, this.substitute(field, substitutions)]));
			return fields;
		} });
		if (base.declarationKind === 'enum') Object.defineProperty(named, 'variants', { enumerable: true, get: () => {
			if (variants === undefined && base.variants !== undefined) variants = new Map([...base.variants].map(([name, values]) => [name, values.map(value => this.substitute(value, substitutions))]));
			return variants;
		} });
		const id = this.#arena.add(named);
		this.#appliedNamed.set(id, { base: baseId, substitutions });
		if (intern) this.#specializedNamed.set(key, id);
		return id;
	}

	public appliedNamedBase(typeId: TypeId): TypeId | undefined { return this.#appliedNamed.get(typeId)?.base; }

	public substitute(typeId: TypeId, substitutions: ReadonlyMap<string, TypeId>): TypeId {
		if (substitutions.size === 0) return typeId;
		const type = this.#arena.get(typeId);
		if (type.kind === 'typeVariable') return substitutions.get(type.name) ?? typeId;
		if (type.kind === 'list') return this.#arena.list(this.substitute(type.element, substitutions));
		if (type.kind === 'set') return this.#arena.set(this.substitute(type.element, substitutions));
		if (type.kind === 'map') return this.#arena.map(this.substitute(type.key, substitutions), this.substitute(type.value, substitutions));
		if (type.kind === 'tuple') return this.#arena.tuple(type.items.map(item => this.substitute(item, substitutions)));
		if (type.kind === 'option') return this.#arena.option(this.substitute(type.value, substitutions));
		if (type.kind === 'result') return this.#arena.result(this.substitute(type.value, substitutions), this.substitute(type.error, substitutions));
		if (type.kind === 'future') return this.#arena.future(this.substitute(type.value, substitutions));
		if (type.kind === 'function') return this.#arena.function(type.parameters.map(item => this.substitute(item, substitutions)), this.substitute(type.result, substitutions), type.typeParameters, type.async, type.effects);
		// Only open arguments can be specialized in the current scope. Closed
		// members belong to their own declaration and may lead back to it.
		if (type.kind !== 'named' || !type.arguments.some(item => this.containsTypeVariable(item))) return typeId;
		const args = type.arguments.map(item => this.substitute(item, substitutions));
		const applied = this.#appliedNamed.get(typeId);
		if (applied !== undefined) {
			const bindings = new Map([...applied.substitutions].map(([name, value]) => [name, this.substitute(value, substitutions)]));
			return this.applyNamed(applied.base, args, bindings, true);
		}
		return this.#arena.namedInstance(type, args, {
			...(type.fields === undefined ? {} : {
				fields: new Map([...type.fields].map(([name, field]) => [name, this.substitute(field, substitutions)])),
			}),
			...(type.variants === undefined ? {} : {
				variants: new Map([...type.variants].map(([name, values]) => [name, values.map(value => this.substitute(value, substitutions))])),
			}),
			...(type.underlying === undefined ? {} : { underlying: this.substitute(type.underlying, substitutions) }),
		});
	}
}
