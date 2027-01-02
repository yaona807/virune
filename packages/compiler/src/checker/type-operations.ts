import { DiagnosticBag } from '../diagnostics/diagnostic.js';
import type { NodeId, SourceSpan, TypeId } from '../source.js';
import { TypeArena, type Type } from '../types/types.js';

type NamedType = Extract<Type, { readonly kind: 'named' }>;
interface AppliedNamed { readonly base: TypeId; readonly substitutions: ReadonlyMap<string, TypeId> }

export interface TypeOperationsOptions {
	readonly arena: TypeArena;
	readonly diagnostics: DiagnosticBag;
}

// A callback can refer to fixed type parameters from its enclosing
// function. Other slots in the same result (e.g. Err(x)) can still be
// inferred from a call, even when both variables have the same name.
class CallSubstitutions extends Map<string, TypeId> {
	constructor(readonly enclosing: ReadonlyMap<string, TypeId>, readonly generic: boolean, readonly repetitionRegions: readonly NodeId[], readonly deferred?: ReadObserver, readonly latent?: LatentReads) { super(); }

	public isFixed(id: TypeId, name: string): boolean {
		return !this.generic && this.enclosing.get(name) === id;
	}
}

// Captures are substituted by binder identity, including when an
// unrelated generic parameter in the same type has the same spelling.
class CaptureBindings extends Map<TypeId, TypeId> {}

// A single chain cannot revisit a shared node. Start a traversal cache
// only when the type has multiple children to follow.
function branches(type: Type): boolean {
	return type.kind === 'tuple' || type.kind === 'map' || type.kind === 'result'
		|| (type.kind === 'function' && type.parameters.length > 0)
		|| (type.kind === 'named' && type.arguments.length > 0);
}

// Mutable storage accessible through a deferred call or escaping value.
export type MutableReads = Set<MutableSlot>;

interface ReadObserver { observe(slot: MutableSlot): void }
interface LatentReads extends ReadObserver { readonly region: NodeId }

// A direct call may have several alternative callees at the same AST
// node. Their repeated reads have distinct lifetimes within that call.
type ReaderRegion = NodeId | { readonly active: boolean };

interface ReaderEnd {
	readonly owner: NodeId | undefined;
	readonly escaping: ReadonlySet<MutableSlot> | undefined;
}

// An earlier closure can read a binding that is later assigned another
// closure. Assignment adds a directed dependency, even between existing
// readers. Each fact propagates at most once per slot, including cycles.
export class MutableSlot {
	readonly #sources = new Set<MutableSlot>();
	readonly #readers = new Set<MutableSlot>();
	readonly #specializations = new Set<ReaderRegion>();
	fixedBy: string | undefined;

	public get fixed(): boolean { return this.fixedBy !== undefined; }

	public constructor(readonly parameter: TypeId, private readonly endedReaders: ReadonlyMap<NodeId, ReaderEnd>, readonly activationRegions?: readonly NodeId[]) {}

	public get specialized(): boolean {
		if (this.activationRegions === undefined) return false; // A join is not mutable storage.
		for (const region of this.#specializations) if (this.survives(region)) return true;
		return false;
	}

	private survives(region: ReaderRegion): boolean {
		if (typeof region !== 'number') return region.active;
		const end = this.endedReaders.get(region);
		if (end && !end.escaping?.has(this) && (end.owner === undefined || this.activationRegions?.includes(end.owner))) return false;
		return this.activationRegions === undefined || !this.activationRegions.includes(region);
	}

	public read(source: MutableSlot, undo?: (() => void)[]): boolean {
		if (source === this) return !(this.fixed && this.specialized);
		// The same source may already be visible on entry to the arm.
		// Undo only newly introduced dependencies and fixed slots.
		if (undo && !this.#sources.has(source)) undo.push(() => {
			this.#sources.delete(source);
			source.#readers.delete(this);
		});
		this.#sources.add(source);
		source.#readers.add(this);
		let valid = source.fixedBy === undefined || this.markFixed(source.fixedBy, undo);
		// Later assignments affect a prior repeated call only if the binding
		// survives that repetition. Existing reads still see their sources.
		for (const region of this.#specializations) {
			if (this.survives(region) && !source.specializeAcross(region)) valid = false;
		}
		return valid;
	}

	public markFixed(name: string, undo?: (() => void)[]): boolean {
		let valid = true;
		const pending: MutableSlot[] = [this];
		while (pending.length) {
			const slot = pending.pop()!;
			if (slot.specialized) valid = false;
			if (slot.fixed) continue;
			undo?.push(() => { slot.fixedBy = undefined; });
			slot.fixedBy = name;
			for (const reader of slot.#readers) pending.push(reader);
		}
		return valid;
	}

	public hasNewSource(known: MutableReads): boolean {
		for (const source of this.#sources) if (!known.has(source)) return true;
		return false;
	}

	public collectSources(reads: MutableReads): void {
		// An earlier registration can predate sources added on another
		// path. Only skip slots visited by this particular traversal.
		const visited = new Set<MutableSlot>();
		const pending: MutableSlot[] = [this];
		while (pending.length) {
			const slot = pending.pop()!;
			if (visited.has(slot)) continue;
			visited.add(slot);
			reads.add(slot);
			for (const source of slot.#sources) pending.push(source);
		}
	}

	public specializeAcross(region: ReaderRegion): boolean {
		let valid = true;
		const pending: MutableSlot[] = [this];
		while (pending.length) {
			const slot = pending.pop()!;
			if (slot.fixed && slot.activationRegions !== undefined && slot.survives(region)) valid = false;
			if (slot.#specializations.has(region)) continue;
			slot.#specializations.add(region);
			for (const source of slot.#sources) pending.push(source);
		}
		return valid;
	}
}

/** Type relations and per-checker inference for calls and closures. */
// A temporary view of the writes that precede a group of reads. Keep
// these dependencies separate from the caller's live mutable storage.
export class InvocationWrites {
	readonly #sources = new Map<MutableSlot, MutableReads>();
	readonly #fixed = new Map<MutableSlot, string>();

	public add(slot: MutableSlot, source: MutableSlot | undefined, name: string): void {
		if (!source || source.fixed) {
			this.#fixed.set(slot, name);
			return;
		}
		let sources = this.#sources.get(slot);
		if (!sources) this.#sources.set(slot, sources = new Set());
		sources.add(source);
	}

	public conflict(reads: MutableReads): string | undefined {
		if (!this.#fixed.size) return;
		// Set iteration also visits newly discovered storage, once per slot.
		for (const slot of reads) {
			const name = this.#fixed.get(slot);
			if (name) return name;
			const sources = this.#sources.get(slot);
			if (!sources) continue;
			for (const source of sources) if (!reads.has(source)) source.collectSources(reads);
		}
		return undefined;
	}
}

export class TypeOperations {
	readonly #arena: TypeArena;
	readonly #mutableSlots = new Map<TypeId, MutableSlot>();
	readonly #endedReaders = new Map<NodeId, ReaderEnd>();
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
			if (targetType.typeParameters.length > 0 && sourceType.typeParameters.length !== targetType.typeParameters.length) return false;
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

	// Readers created on a returning path cannot be called on its
	// sibling. A binding from an outer activation can still be read.
	public endReaders(readers: readonly NodeId[], owner: NodeId | undefined, escaping?: MutableReads): void {
		const end = { owner, escaping };
		for (const id of readers) this.#endedReaders.set(id, end);
	}

	public capturedSources(values: ReadonlySet<TypeId>): MutableReads {
		const sources: MutableReads = new Set();
		for (const value of values) this.matchVariables(value, value, (_, id) => this.#mutableSlots.get(id)?.collectSources(sources));
		return sources;
	}

	// A local reader saved on a returning path cannot observe assignments
	// in a later invocation. Keep a live link if it reaches outer storage.
	public leaveActivation(typeId: TypeId, activation: NodeId): TypeId {
		const bindings = new CaptureBindings();
		this.matchVariables(typeId, typeId, (name, id) => {
			const slot = this.#mutableSlots.get(id);
			if (!slot || bindings.has(id)) return;
			const sources: MutableReads = new Set();
			slot.collectSources(sources);
			for (const source of sources) {
				if (source.fixed || (source.activationRegions && !source.activationRegions.includes(activation))) return;
			}
			bindings.set(id, this.#arena.variable(name));
		});
		return this.substitute(typeId, bindings);
	}

	public hasMutableCapture(typeId: TypeId, sources?: MutableReads): boolean {
		if (!this.#mutableSlots.size) return false;
		let found = false;
		this.matchVariables(typeId, typeId, (_, id) => {
			const slot = this.#mutableSlots.get(id);
			if (slot && (!sources || sources.has(slot))) found = true;
		});
		return found;
	}

	// A repeated read can see a different value after type refinement.
	// Give its open slots private identities so an assignment cannot affect
	// another binding that started out with the same inferred type.
	public captureMutable(typeId: TypeId, enclosing: ReadonlyMap<string, TypeId>, activationRegions: readonly NodeId[]): TypeId {
		const type = this.#arena.get(typeId);
		if (type.kind === 'function' && type.typeParameters.length) return typeId;
		const slots = new CaptureBindings();
		this.matchVariables(typeId, typeId, (name, id) => {
			const parameter = enclosing.get(name);
			if (parameter === undefined || parameter === id || slots.has(id)) return;
			const slot = this.#arena.variable(name);
			slots.set(id, slot);
			// Calling this value can itself read another mutable binding.
			const capture = new MutableSlot(parameter, this.#endedReaders, activationRegions);
			const source = this.#mutableSlots.get(id);
			if (source) capture.read(source);
			this.#mutableSlots.set(slot, capture);
		});
		return this.substitute(typeId, slots);
	}

	// Check the assigned value, not the join of all earlier writes. A
	// cleanup and a write in opposite arms cannot observe one another.
	public visitMutableWrite(before: TypeId, value: TypeId, visit: (slot: MutableSlot, source: MutableSlot | undefined) => void): void {
		this.matchVariables(before, value, (_, id, assigned) => {
			const slot = this.#mutableSlots.get(id);
			if (!slot) return;
			const source = this.#mutableSlots.get(assigned);
			if (assigned === slot.parameter || source) visit(slot, source);
		});
	}

	public checkDeferredWrite(before: TypeId, value: TypeId, reads: MutableReads, forward: (slot: MutableSlot, source: MutableSlot) => void): boolean {
		let valid = true;
		this.visitMutableWrite(before, value, (slot, source) => {
			if (!reads.has(slot)) return;
			if (!source || source.fixed) valid = false;
			if (source) {
				source.collectSources(reads);
				forward(slot, source);
			}
		});
		return valid;
	}

	public refineMutable(before: TypeId, after: TypeId, name: string, undo?: (() => void)[]): boolean {
		let valid = true;
		this.matchVariables(before, after, (_, id, value) => {
			const slot = this.#mutableSlots.get(id);
			if (!slot) return;
			const source = this.#mutableSlots.get(value);
			if (source && !slot.read(source, undo)) valid = false;
			if (slot.parameter === value && !slot.markFixed(name, undo)) valid = false;
			if (slot.fixed && slot.specialized) valid = false;
		});
		return valid;
	}

	// Equal-looking types may contain different binders. Keep the fixed
	// parameters from both alternatives, e.g. Ok(x: T) and Err(y: E).
	public retainCaptures(current: TypeId, actual: TypeId, enclosing?: ReadonlyMap<string, TypeId>): TypeId {
		if (!enclosing?.size || current === actual || !this.#arena.equals(current, actual)) return current;
		const additions = new CaptureBindings();
		this.matchVariables(current, actual, (name, left, right) => {
			const fixed = enclosing.get(name);
			const prior = additions.get(left) ?? left;
			if (prior === right || fixed === undefined || fixed === prior) return;
			const other = this.#mutableSlots.get(right);
			if (fixed === right) additions.set(left, right);
			else if (other) {
				// Either mutable binding can supply the value at run time.
				const first = this.#mutableSlots.get(prior);
				if (!first) additions.set(left, right);
				else {
					const joined = this.#arena.variable(name);
					const capture = new MutableSlot(fixed, this.#endedReaders);
					capture.read(first);
					capture.read(other);
					this.#mutableSlots.set(joined, capture);
					additions.set(left, joined);
				}
			}
		});
		return this.substitute(current, additions);
	}

	public commonType(types: readonly TypeId[], span: SourceSpan, fixed?: ReadonlyMap<string, TypeId>): TypeId {
		if (types.length === 0) return this.#arena.unit;
		let current = types[0]!;
		for (const type of types.slice(1)) {
			if (this.isAssignable(type, current)) { current = this.retainCaptures(current, type, fixed); continue; }
			if (this.isAssignable(current, type)) current = type;
			else { this.#diagnostics.error('L2042', `Incompatible result types ${this.#arena.display(current)} and ${this.#arena.display(type)}`, span); return this.#arena.error; }
		}
		return current;
	}

	public callSubstitutions(declared: readonly string[], enclosing: ReadonlyMap<string, TypeId> | undefined, repetitionRegions: readonly NodeId[], deferred?: ReadObserver, latent?: LatentReads): Map<string, TypeId> {
		return enclosing?.size ? new CallSubstitutions(enclosing, declared.length > 0, repetitionRegions, deferred, latent) : new Map();
	}

	public unify(pattern: TypeId, actual: TypeId, substitutions: Map<string, TypeId>, position: 'argument' | 'result' = 'argument'): void {
		const call = substitutions instanceof CallSubstitutions ? substitutions : undefined;
		this.matchVariables(pattern, actual, (name, slot, value) => {
			if (call?.isFixed(slot, name)) return;
			if (call && !call.generic) {
				const capture = this.#mutableSlots.get(slot);
				if (capture?.fixed) return;
				if (capture && value !== capture.parameter) {
					// The contextual result of another inferred factory is
					// still open. Keep the identity of the binding it reads.
					const bound = this.#arena.get(value);
					if (bound.kind === 'typeVariable' && bound.name === name) return;
					// A result already assignable to its destination needs no
					// constraint on later writes. Check the complete type here:
					// T? can flow to Unknown?, but List<T> is invariant.
					if (position !== 'result' || !this.isAssignable(pattern, actual)) {
						for (const region of call.repetitionRegions) {
							if (region === call.latent?.region) call.latent.observe(capture);
							else capture.specializeAcross(region);
						}
						call.deferred?.observe(capture);
					}
				}
			}
			const existing = substitutions.get(name);
			if (existing === undefined) substitutions.set(name, value);
			else if (call && existing !== value) {
				const refined = this.retainCaptures(existing, value, call.enclosing);
				if (refined !== existing) substitutions.set(name, refined);
			}
		});
	}

	private matchVariables(pattern: TypeId, actual: TypeId, visit: (name: string, slot: TypeId, value: TypeId) => void, seen?: Map<TypeId, Set<TypeId>>): void {
		// The same pattern can meet different actual types. Once a path
		// branches, its descendants may be shared even along unary chains.
		const prior = seen?.get(pattern);
		if (prior?.has(actual)) return;
		const patternType = this.#arena.get(pattern);
		if (prior) prior.add(actual);
		else if (seen || branches(patternType)) (seen ??= new Map()).set(pattern, new Set([actual]));
		const actualType = pattern === actual ? patternType : this.#arena.get(actual);
		if (patternType.kind === 'typeVariable') { visit(patternType.name, pattern, actual); return; }
		if (patternType.kind === 'list' && actualType.kind === 'list') this.matchVariables(patternType.element, actualType.element, visit, seen);
		else if (patternType.kind === 'set' && actualType.kind === 'set') this.matchVariables(patternType.element, actualType.element, visit, seen);
		else if (patternType.kind === 'map' && actualType.kind === 'map') { this.matchVariables(patternType.key, actualType.key, visit, seen); this.matchVariables(patternType.value, actualType.value, visit, seen); }
		else if (patternType.kind === 'tuple' && actualType.kind === 'tuple' && patternType.items.length === actualType.items.length) patternType.items.forEach((item, index) => this.matchVariables(item, actualType.items[index]!, visit, seen));
		else if (patternType.kind === 'option' && actualType.kind === 'option') this.matchVariables(patternType.value, actualType.value, visit, seen);
		else if (patternType.kind === 'result' && actualType.kind === 'result') { this.matchVariables(patternType.value, actualType.value, visit, seen); this.matchVariables(patternType.error, actualType.error, visit, seen); }
		else if (patternType.kind === 'future' && actualType.kind === 'future') this.matchVariables(patternType.value, actualType.value, visit, seen);
		else if (patternType.kind === 'function' && actualType.kind === 'function' && patternType.parameters.length === actualType.parameters.length) {
			patternType.parameters.forEach((item, index) => this.matchVariables(item, actualType.parameters[index]!, visit, seen));
			this.matchVariables(patternType.result, actualType.result, visit, seen);
		}
		else if (patternType.kind === 'named' && actualType.kind === 'named' && patternType.definitionId === actualType.definitionId && patternType.arguments.length === actualType.arguments.length) patternType.arguments.forEach((item, index) => this.matchVariables(item, actualType.arguments[index]!, visit, seen));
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

	public substitute(typeId: TypeId, substitutions: ReadonlyMap<string, TypeId> | CaptureBindings): TypeId {
		if (substitutions.size === 0) return typeId;
		return this.substituteIn(typeId, substitutions);
	}

	private substituteIn(typeId: TypeId, substitutions: ReadonlyMap<string, TypeId> | CaptureBindings, memo?: Map<TypeId, TypeId>): TypeId {
		const cached = memo?.get(typeId);
		if (cached !== undefined) return cached;
		const type = this.#arena.get(typeId);
		// Bindings and capture state can change between calls. Keep this
		// map private to one substitution, including nested member types.
		if (!memo && branches(type)) memo = new Map();
		const result = this.substituteNode(typeId, type, substitutions, memo);
		memo?.set(typeId, result);
		return result;
	}

	private substituteNode(typeId: TypeId, type: Type, substitutions: ReadonlyMap<string, TypeId> | CaptureBindings, memo: Map<TypeId, TypeId> | undefined): TypeId {
		if (type.kind === 'typeVariable') {
			if (substitutions instanceof CaptureBindings) return substitutions.get(typeId) ?? typeId;
			if (substitutions instanceof CallSubstitutions && substitutions.isFixed(typeId, type.name)) return typeId;
			const capture = this.#mutableSlots.get(typeId);
			if (capture?.fixed) return capture.parameter;
			return substitutions.get(type.name) ?? typeId;
		}
		if (type.kind === 'list') return this.#arena.list(this.substituteIn(type.element, substitutions, memo));
		if (type.kind === 'set') return this.#arena.set(this.substituteIn(type.element, substitutions, memo));
		if (type.kind === 'map') return this.#arena.map(this.substituteIn(type.key, substitutions, memo), this.substituteIn(type.value, substitutions, memo));
		if (type.kind === 'tuple') return this.#arena.tuple(type.items.map(item => this.substituteIn(item, substitutions, memo)));
		if (type.kind === 'option') return this.#arena.option(this.substituteIn(type.value, substitutions, memo));
		if (type.kind === 'result') return this.#arena.result(this.substituteIn(type.value, substitutions, memo), this.substituteIn(type.error, substitutions, memo));
		if (type.kind === 'future') return this.#arena.future(this.substituteIn(type.value, substitutions, memo));
		if (type.kind === 'function') return this.#arena.function(type.parameters.map(item => this.substituteIn(item, substitutions, memo)), this.substituteIn(type.result, substitutions, memo), type.typeParameters, type.async, type.effects);
		// Only open arguments can be specialized in the current scope. Closed
		// members belong to their own declaration and may lead back to it.
		if (type.kind !== 'named' || !type.arguments.some(item => this.containsTypeVariable(item))) return typeId;
		const args = type.arguments.map(item => this.substituteIn(item, substitutions, memo));
		const applied = this.#appliedNamed.get(typeId);
		if (applied !== undefined) {
			const bindings = new Map([...applied.substitutions].map(([name, value]) => [name, this.substituteIn(value, substitutions, memo)]));
			return this.applyNamed(applied.base, args, bindings, true);
		}
		return this.#arena.namedInstance(type, args, {
			...(type.fields === undefined ? {} : {
				fields: new Map([...type.fields].map(([name, field]) => [name, this.substituteIn(field, substitutions, memo)])),
			}),
			...(type.variants === undefined ? {} : {
				variants: new Map([...type.variants].map(([name, values]) => [name, values.map(value => this.substituteIn(value, substitutions, memo))])),
			}),
			...(type.underlying === undefined ? {} : { underlying: this.substituteIn(type.underlying, substitutions, memo) }),
		});
	}
}
