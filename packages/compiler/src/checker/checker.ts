import type * as A from '../ast/nodes.js';
import { pipelineCall } from '../ast/pipeline.js';
import { analyzeControlFlow, canRepeatLoop, literalBool } from '../analysis/control-flow.js';
import { DiagnosticBag } from '../diagnostics/diagnostic.js';
import { Scope, SymbolFactory, type SymbolInfo } from '../binder/symbols.js';
import type {
	ContextualCallablePrimitiveKind,
	ContextualCallableResult,
	ForeignTypeSnapshot,
	InteropArgumentType,
	InteropCallTarget,
	InteropCallableArgumentResolution,
	InteropLiteralValue,
	InteropObjectUsage,
	InteropSemanticModel,
	JsImportKind,
	JsInteropProvider,
	NativeCallableBoundaryDescriptor,
	NativeCallablePrimitiveKind,
	PrimitiveBridgeKind,
} from '../interop/types.js';
import type { NodeId, SourceSpan, SymbolId, TypeId } from '../source.js';
import { expressionBodySpanOf, recordConstructorSpanOf, recordDeclarationSpanOf } from '../syntax/syntax-metadata.js';
import { TypeArena, type Type } from '../types/types.js';
import { PendingNamed } from '../types/pending-named.js';
import { displaySignatureMismatch, displaySignatureType, type SignatureDisplayBinding } from '../types/type-display.js';
import { builtinMember } from './builtin-members.js';
import { EffectRegistry } from './effect-registry.js';
import { GuardInputs } from './guard-inputs.js';
import { type ListProjection, ValueOrigins } from './value-origins.js';
import { PatternCoverage } from './pattern-coverage.js';
import { typesInDependencyOrder, type TypeDeclaration } from './type-declarations.js';
import { InvocationWrites, type MutableReads, type MutableSlot, TypeOperations } from './type-operations.js';

// The Safe FFI v1 runtime rejects descriptor nesting beyond this depth
// (runtime/src/ffi-boundary.ts). Reject an unusable boundary before emission.
const maximumSafeFfiDescriptorDepth = 64;
type SafeFfiProblem = 'depth' | 'unsafe';

const anyIndex = Symbol('unknown list index');
type Member = string | number | typeof anyIndex;

// A caller receiving an entire value may invoke any of its callbacks.
// Keep separate possible values for each member. Project one level at a
// time, so joining aliases never expands a tree of shared subexpressions.
class PendingLambdas extends Set<StoredLambda> {
	#members?: Map<Member, Set<PendingLambdas>>;

	public merge(value: PendingLambdas, select?: (key: Member) => Member | undefined): this {
		if (this === value) return this;
		if (!select) for (const callback of value) this.add(callback);
		if (value.#members) for (const [key, parts] of value.#members) {
			const to = select ? select(key) : key;
			if (to !== undefined) for (const part of parts) this.include(to, part);
		}
		return this;
	}

	public include(key: Member, part: PendingLambdas): void {
		if (!part.size) return;
		const members = this.#members ??= new Map();
		let values = members.get(key);
		if (!values) members.set(key, values = new Set());
		values.add(part);
		for (const callback of part) this.add(callback);
	}

	// A returned callback can read locals even when its public result
	// type is concrete. Follow nested factories without expanding aliases.
	public collectReads(sources: MutableReads): void {
		const callbacks = new Set(this);
		for (const callback of callbacks) {
			for (const read of callback.reads) read.collectSources(sources);
			for (const result of callback.result) callbacks.add(result);
		}
	}

	public elements(): PendingLambdas {
		const items = new PendingLambdas();
		if (this.#members) for (const values of this.#members.values()) {
			for (const value of values) items.merge(value);
		}
		return items;
	}

	// A list copy stores its elements again. A selector instead wraps the
	// chosen element in Some. Keep unknown indices selectable by every
	// position, including after a list-rest pattern.
	public projectList({ method, length, index }: ListProjection, args: PendingLambdas): void {
		const list = args.member(0);
		const other = args.member(1);
		if (method === 'first' || method === 'last' || method === 'get') {
			const at = method === 'first' ? 0 : method === 'get' ? index : length === undefined ? undefined : length - 1;
			const element = at === undefined ? list?.elements() : list?.member(at);
			if (element) {
				const payload = new PendingLambdas();
				payload.include(0, element);
				this.include('Some', payload);
			}
			return;
		}
		if (list) this.merge(list, key => {
			if (typeof key !== 'number') return key;
			switch (method) {
				case 'prepend': return key + 1;
				case 'reverse': return length === undefined ? anyIndex : length - 1 - key;
				case 'take': return index === undefined || key < index ? key : undefined;
				case 'drop': return index === undefined ? anyIndex : key >= index ? key - index : undefined;
				default: return key;
			}
		});
		if (!other) return;
		if (method === 'append') this.include(length ?? anyIndex, other);
		if (method === 'prepend') this.include(0, other);
		if (method === 'concat') this.merge(other, key => typeof key === 'number' && length !== undefined ? length + key : anyIndex);
	}

	public member(key: string | number): PendingLambdas | undefined {
		const direct = this.#members?.get(key);
		const unknown = typeof key === 'number' ? this.#members?.get(anyIndex) : undefined;
		const values = direct && unknown ? new Set([...direct, ...unknown]) : direct ?? unknown;
		if (!values) return;
		if (values.size === 1) return values.values().next().value;
		const selected = new PendingLambdas();
		for (const part of values) selected.merge(part);
		return selected;
	}
}

interface ConditionWrites {
	readonly yes: BindingWrite[];
	readonly no: BindingWrite[];
}

interface BindingWrite {
	readonly pending?: PendingLambdas;
	readonly target: SymbolInfo;
	readonly value: TypeId;
	readonly span: SourceSpan;
	readonly cleanupOf?: NodeId;
	diagnosed?: boolean;
}

interface CleanupWrite {
	readonly write: BindingWrite;
	readonly earlier: MutableReads;
}

// Check each arm from the same incoming bindings. Only changes to
// pre-existing storage need to be unwound before checking its sibling.
interface RefinementBranch {
	// Each arm keeps only its own assignments. A return also sees the
	// prefix shared with its siblings, up to this function's entry.
	readonly parent: RefinementBranch | undefined;
	replaced?: Set<SymbolInfo>;
	history: WriteHistory | undefined;
	pending?: Map<SymbolInfo, PendingLambdas | undefined>;
	readonly scope: Scope;
	readonly owner: FunctionContext;
	readonly loopDepth: number;
	readonly incoming: MutableReads | undefined;
	readonly incomingCleanups: CleanupWrite[] | undefined;
	cleanups?: CleanupWrite[];
	readonly writes: BindingWrite[];
	readonly undo: (() => void)[];
	deferred?: MutableReads | undefined;
	readonly readers: NodeId[];
	terminates: boolean;
	// Writes on paths that have left the current iteration. Join them
	// at the loop boundary, where the next iteration or caller can see them.
	jumpWrites?: BindingWrite[];
	continues?: boolean;
}

// Only a loop with a known first iteration and no back edge can use
// its break values directly after the loop.
interface LoopExits {
	replaced?: Set<SymbolInfo>;
	readonly scope: Scope;
	readonly owner: FunctionContext;
	readonly callbacks: Map<SymbolInfo, PendingLambdas>;
	reached: boolean;
}

// Share prefixes across reads. Only writes preceding a particular read
// on its path can change what that read observes during one invocation.
interface WriteHistory {
	readonly write: BindingWrite;
	readonly prior: WriteHistory | undefined;
}

interface LoadedCallee {
	readonly target: SymbolInfo;
	readonly storage: TypeId;
	readonly value: TypeId;
}

interface StoredLambda {
	replaced?: Set<SymbolInfo>;
	loads?: Set<LoadedCallee>;
	// Calling a factory makes its result available. Its caller decides
	// which callbacks in that result may actually run.
	readonly result: PendingLambdas;
	observe(slot: MutableSlot): void;
	observations?: Map<WriteHistory, MutableReads>;
	readonly region: NodeId;
	readonly reads: MutableReads;
	escapingReads?: MutableReads;
	repeatedReads?: MutableReads;
	conflict?: string;
	readonly writes: BindingWrite[];
}

interface FunctionContext {
	latent?: StoredLambda;
	cleanups?: CleanupWrite[] | undefined;
	readonly enclosing?: FunctionContext;
	escaping?: Set<TypeId>;
	deferred?: MutableReads | undefined;
	readonly declaration: A.FunctionDeclaration | A.ComponentDeclaration | A.TestDeclaration | A.LambdaExpression;
	readonly scope: Scope;
	readonly async: boolean;
	returnType?: TypeId;
	readonly returnTypes: TypeId[];
	readonly typeParameters: ReadonlyMap<string, TypeId>;
	readonly effects: ReadonlySet<string>;
}

interface SemanticPoint {
	readonly usageIndex: number;
	readonly order: number;
}

interface PreparedInteropValue {
	readonly expression: A.Expression;
	readonly argument: InteropArgumentType;
	readonly boundary?: NativeCallableBoundaryDescriptor;
	readonly object?: PreparedContextualObject;
	readonly point: SemanticPoint;
}

interface PreparedContextualObject {
	readonly expression: A.ContextualAggregateExpression;
	readonly usage: InteropObjectUsage;
	readonly entries: readonly PreparedInteropValue[];
	readonly point: SemanticPoint;
}

interface ValidatedContextualObject {
	readonly prepared: PreparedContextualObject;
	readonly resolution: import('../interop/types.js').ForeignObjectResolution;
	readonly nested: readonly (ValidatedContextualObject | undefined)[];
}

interface PendingObjectUsage {
	readonly point: SemanticPoint;
	readonly usage: import('../interop/types.js').ForeignUsage;
}

export interface FrontendCallableProjectionEvidence {
	readonly viewElementNodeId: number;
	readonly propertyIndex: number;
	readonly property: string;
	readonly descriptor?: Extract<NativeCallableBoundaryDescriptor, { readonly version: 'virune-callable-shim/v1' }>;
	readonly viewCallback?: {
		readonly parameterCount: number;
		readonly effects: readonly string[];
	};
}

export interface SemanticModel {
	readonly arena: TypeArena;
	readonly diagnostics: DiagnosticBag;
	readonly globalScope: Scope;
	readonly symbols: ReadonlyMap<SymbolId, SymbolInfo>;
	readonly namedTypes: ReadonlyMap<string, TypeId>;
	readonly frontendCallableProjections: readonly FrontendCallableProjectionEvidence[];
	readonly interop: InteropSemanticModel;
}

export interface TypeCheckerOptions {
	readonly signatureOnlyNodeIds?: ReadonlySet<number>;
	readonly typeOnlyNodeIds?: ReadonlySet<number>;
	// Type shape needed by a signature, but not an import of its value names.
	readonly signatureDependencyNodeIds?: ReadonlySet<number>;
	// Cloned type-reference ID to its selected local binding, or null for a failed signature lookup.
	readonly signatureTypeBindings?: ReadonlyMap<number, string | null>;
	readonly platform?: 'node' | 'browser' | 'neutral';
	readonly moduleId?: string;
	readonly containingFile?: string;
	readonly jsInteropProvider?: JsInteropProvider;
}

// Share only frozen descriptions. Resolve every type ID in the current arena;
// even readonly collections on the experimental model are mutable from JS.
const builtinEffects = Object.freeze(['Console', 'Task', 'File', 'Process', 'Network', 'Timer', 'Clock', 'Storage', 'Dom', 'Random', 'JavaScript']);
const builtinPrimitives = Object.freeze([
	Object.freeze({ name: 'Bool', key: 'bool' }), Object.freeze({ name: 'Int', key: 'int' }),
	Object.freeze({ name: 'Float', key: 'float' }), Object.freeze({ name: 'BigInt', key: 'bigint' }),
	Object.freeze({ name: 'String', key: 'string' }), Object.freeze({ name: 'Unit', key: 'unit' }),
	Object.freeze({ name: 'Unknown', key: 'unknown' }), Object.freeze({ name: 'Never', key: 'never' }),
]);
const builtinIntegers = Object.freeze(['Byte', 'Int8', 'UInt8', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Int64', 'UInt64'].map(name => Object.freeze({
	name, definitionId: `std:${name}`, underlying: name === 'Int64' || name === 'UInt64' ? 'bigint' : 'int',
})));
const builtinNamespaces = Object.freeze([
	'List', 'Map', 'Set', 'Int', 'Float', 'String', 'Json', 'Console', 'Debug', 'Option', 'Result', 'Validation', 'Task', 'Duration',
	'Queue', 'Stack', 'Stream', 'File', 'Path', 'Process', 'Http', 'HttpBody', 'Fetch', 'Timer', 'Storage', 'Dom', 'Crypto', 'Url',
	'Bytes', 'MutableBytes', 'ByteOrder', ...builtinIntegers.map(integer => integer.name),
]);

export class TypeChecker {
	readonly arena = new TypeArena();
	readonly diagnostics = new DiagnosticBag();
	readonly globalScope = new Scope();
	readonly #factory = new SymbolFactory();
	// Registration and body checking must share the same type variables.
	// Key by declaration, since even a duplicate name gets its body checked.
	readonly #functionSignatures = new WeakMap<A.FunctionDeclaration, {
		readonly typeParameters: ReadonlyMap<string, TypeId>;
		readonly parameters: readonly TypeId[];
		readonly result: TypeId;
	}>();
	readonly #symbols = new Map<SymbolId, SymbolInfo>();
	readonly #capturedMutable = new Map<SymbolId, TypeId>();
	readonly #capturedCallees = new Map<TypeId, SymbolInfo>();
	readonly #storedLambdas = new Map<SymbolId, PendingLambdas>();
	readonly #origins = new ValueOrigins();
	readonly #mutableActivationRegions = new Map<SymbolId, readonly NodeId[]>();
	#repetitionRegions: readonly NodeId[] = [];
	readonly #namedTypes = new Map<string, TypeId>();
	readonly #recordDeclarations = new Map<string, A.RecordDeclaration>();
	readonly #enumDeclarations = new Map<string, A.EnumDeclaration>();
	readonly #typeAliasDeclarations = new Map<string, A.TypeAliasDeclaration>();
	readonly #newtypeDeclarations = new Map<string, A.NewtypeDeclaration>();
	readonly #effects = new EffectRegistry();
	readonly #enumDefinitions = new Map<string, A.EnumDeclaration>();
	readonly #patternTargets = new WeakMap<A.Pattern, TypeId>();
	#currentFunction: FunctionContext | undefined;
	#branch: RefinementBranch | undefined;
	#skippedOperand = false;
	#checkingGuard = false;
	readonly #logicalResults = new WeakMap<A.Expression, boolean>();
	#loopDepth = 0;
	#loopScope: Scope | undefined;
	#loopExits: LoopExits | undefined;
	#cleanup: {
		readonly scope: Scope;
		observe(slot: MutableSlot): void;
		after(history: WriteHistory | undefined, reads: MutableReads): void;
	} | undefined;
	#currentComponentChildrenSlots = 0;
	readonly #signatureOnlyNodeIds: ReadonlySet<number>;
	readonly #typeOnlyNodeIds: ReadonlySet<number>;
	readonly #signatureDisplayNames = new Map<string, SignatureDisplayBinding>();
	readonly #signatureDependencyNodeIds: ReadonlySet<number> | undefined;
	readonly #signatureTypeBindings: ReadonlyMap<number, string | null> | undefined;
	readonly #platform: 'node' | 'browser' | 'neutral';
	readonly #moduleId: string;
	readonly #types: TypeOperations;
	readonly #finalizedTypeIds = new Set<TypeId>();
	readonly #noOpenEffect = new Set<TypeId>();
	#declarationsFinalized = false;
	readonly #jsInteropProvider: JsInteropProvider | undefined;
	readonly #containingFile: string;
	readonly #interopUsages: import('../interop/types.js').ForeignUsage[] = [];
	readonly #callableProjections: import('../interop/types.js').CallableProjectionEvidence[] = [];
	readonly #objectCallableProjections: import('../interop/types.js').ObjectCallableProjectionEvidence[] = [];
	readonly #frontendCallableProjections: FrontendCallableProjectionEvidence[] = [];
	readonly #moduleWitnesses: import('../interop/types.js').ModuleResolutionWitness[] = [];
	#semanticOrder = 0;
	#requiresJavaScriptInitialization = false;

	public constructor(options: TypeCheckerOptions = {}) {
		this.#signatureOnlyNodeIds = options.signatureOnlyNodeIds ?? new Set();
		this.#typeOnlyNodeIds = options.typeOnlyNodeIds ?? new Set();
		this.#signatureDependencyNodeIds = options.signatureDependencyNodeIds;
		this.#signatureTypeBindings = options.signatureTypeBindings?.size ? options.signatureTypeBindings : undefined;
		this.#platform = options.platform ?? 'neutral';
		this.#moduleId = options.moduleId ?? '<module>';
		this.#containingFile = options.containingFile ?? this.#moduleId;
		this.#jsInteropProvider = options.jsInteropProvider;
		this.#types = new TypeOperations({ arena: this.arena, diagnostics: this.diagnostics });
	}

	public check(module: A.ModuleNode): SemanticModel {
		this.registerBuiltins(module.span);
		for (const builtin of this.#namedTypes.values()) this.#finalizedTypeIds.add(builtin);
		this.registerForeignImports(module);
		this.registerTypes(module);
		this.finalizeTypes();
		this.registerValues(module);
		for (const declaration of module.declarations) this.checkDeclaration(declaration);
		return { arena: this.arena, diagnostics: this.diagnostics, globalScope: this.globalScope, symbols: this.#symbols, namedTypes: this.#namedTypes, frontendCallableProjections: this.#frontendCallableProjections, interop: { usages: this.#interopUsages, usageIR: this.#interopUsages.map(stableForeignUsage), callableProjections: this.#callableProjections, objectCallableProjections: this.#objectCallableProjections, moduleWitnesses: this.#moduleWitnesses, requiresJavaScriptInitialization: this.#requiresJavaScriptInitialization } };
	}

	private registerForeignImports(module: A.ModuleNode): void {
		for (const declaration of module.imports) {
			if (declaration.sourceKind !== 'javascript') continue;
			if (declaration.public) this.diagnostics.error('L4207', 'JavaScript imports cannot be publicly re-exported; wrap the value in a Virune newtype or adapter', declaration.span);
			if (/^\.{1,2}\//u.test(declaration.source) && declaration.source.endsWith('.ts') && !declaration.source.endsWith('.interop.ts')) this.diagnostics.error('L4210', 'Direct TypeScript imports are not executed at runtime; rename the file to *.interop.ts so Virune can type-check and emit it', declaration.span);
			if (declaration.typeOnly && (declaration.defaultImport !== undefined || declaration.namespaceImport !== undefined)) {
				this.diagnostics.error('L4208', 'Type-only JavaScript imports support named imports only in v1', declaration.span);
				continue;
			}
			this.#requiresJavaScriptInitialization = this.#requiresJavaScriptInitialization || !declaration.typeOnly;
			const bindings: { readonly local?: string; readonly imported?: string; readonly kind: JsImportKind; readonly span: SourceSpan }[] = [];
			if (declaration.defaultImport !== undefined) bindings.push({ local: declaration.defaultImport, imported: 'default', kind: declaration.typeOnly ? 'type-only' : 'default', span: declaration.span });
			else if (declaration.namespaceImport !== undefined) bindings.push({ local: declaration.namespaceImport, imported: '*', kind: declaration.typeOnly ? 'type-only' : 'namespace', span: declaration.span });
			else if (declaration.items.length > 0) for (const item of declaration.items) bindings.push({ local: item.local, imported: item.imported, kind: declaration.typeOnly ? 'type-only' : 'named', span: item.span });
			else bindings.push({ kind: 'side-effect', span: declaration.span });
			if (this.#jsInteropProvider === undefined) {
				this.diagnostics.error('L4200', `JavaScript import ${declaration.source} requires a JavaScript interop provider`, declaration.span);
				continue;
			}
			for (const binding of bindings) {
				try {
					const resolution = this.#jsInteropProvider.resolveImport({ containingFile: this.#containingFile, moduleSpecifier: declaration.source, kind: binding.kind, ...(binding.imported === undefined ? {} : { importedName: binding.imported }), platform: this.#platform });
					this.#moduleWitnesses.push(resolution.witness);
					if (binding.kind === 'named' && resolution.witness.runtimeFormat === 'commonjs') {
						this.diagnostics.error('L4211', `Named imports from CommonJS module ${declaration.source} are not portable; use a default or namespace import, or a TypeScript interop adapter`, binding.span);
						continue;
					}
					if (resolution.type?.category === 'any') {
						this.diagnostics.error('L4212', `JavaScript import ${binding.imported ?? declaration.source} resolves to TypeScript any; expose unknown through an interop adapter or use unsafe extern js`, binding.span);
						continue;
					}
					if (binding.local === undefined || resolution.type === undefined) continue;
					const typeId = this.arena.foreign(resolution.type);
					const symbol = this.#factory.create(binding.local, 'import', typeId, binding.span, { public: declaration.public, typeOnly: declaration.typeOnly });
					if (!this.globalScope.define(symbol)) this.diagnostics.error('L1001', `Duplicate definition ${binding.local}`, binding.span);
					else this.#symbols.set(symbol.id, symbol);
					this.#interopUsages.push({ kind: 'import', nodeId: declaration.id, span: declaration.span, foreignType: resolution.type, runtimeImport: resolution.runtime, moduleWitness: resolution.witness });
				} catch (error) {
					this.diagnostics.error('L4201', `Cannot resolve JavaScript import ${declaration.source}: ${error instanceof Error ? error.message : String(error)}`, declaration.span);
				}
			}
		}
	}

	private registerBuiltins(span: SourceSpan): void {
		for (const effect of builtinEffects) this.#effects.registerBuiltin(effect);
		for (const primitive of builtinPrimitives) this.#namedTypes.set(primitive.name, this.arena[primitive.key]);

		// Capture IDs now: experimental clients can change the model before the first get.
		const { string, int, bool, unknown } = this.arena;
		const add = this.addBuiltinType.bind(this);
		const derives = () => new Set(['Eq', 'Hash', 'Debug']);
		add(new PendingNamed('JsError', 'record', () => ({ fields: new Map([['name', string], ['message', string]]) })));
		add(new PendingNamed('JsonError', 'record', () => ({ fields: new Map([['path', string], ['expected', string], ['actual', string], ['message', string]]) })));
		add(new PendingNamed('Duration', 'newtype', () => ({ underlying: int })));
		add(new PendingNamed('TaskTimeoutError', 'record', () => ({ fields: new Map([['milliseconds', int]]) })));
		add(new PendingNamed('SupervisorRestartLimitError', 'record', () => ({ fields: new Map([['restarts', int]]) })));
		const bytes = add(new PendingNamed('Bytes', 'newtype', () => ({ underlying: unknown, derives: derives() })));
		add(new PendingNamed('MutableBytes', 'newtype', () => ({ underlying: unknown, mustUse: true })));
		add(new PendingNamed('ByteOrder', 'enum', () => ({ variants: new Map([['BigEndian', []], ['LittleEndian', []]]), derives: derives() })));
		add(new PendingNamed('BytesError', 'record', () => ({ fields: new Map([['message', string]]), derives: derives() })));
		add(new PendingNamed('IntegerRangeError', 'record', () => ({ fields: new Map([['type', string], ['value', string]]), derives: derives() })));
		for (const { name, definitionId, underlying } of builtinIntegers) {
			const base = this.arena[underlying];
			add(new PendingNamed(name, 'newtype', () => ({ underlying: base, derives: derives() }), definitionId));
		}
		const httpBody = add(new PendingNamed('HttpBody', 'enum', () => ({
			variants: new Map([['Empty', []], ['Text', [string]], ['Bytes', [bytes]]]), derives: derives(),
		})));
		// Intern the headers before HttpResponse to preserve all subsequent type IDs.
		const headers = this.arena.map(string, string);
		add(new PendingNamed('HttpResponse', 'record', () => ({
			fields: new Map([['status', int], ['ok', bool], ['headers', headers], ['body', httpBody]]),
		})));
		add(new PendingNamed('FileHandle', 'newtype', () => ({ underlying: unknown, mustUse: true })));

		const t = this.arena.variable('T');
		const e = this.arena.variable('E');
		this.defineBuiltin('Unit', this.arena.unit, span);
		this.defineBuiltin('expect', this.arena.function([this.arena.bool], this.arena.unit), span);
		this.defineBuiltin('panic', this.arena.function([this.arena.string], this.arena.never), span);
		this.defineBuiltin('Some', this.arena.function([t], this.arena.option(t), ['T']), span);
		this.defineBuiltin('Ok', this.arena.function([t], this.arena.result(t, e), ['T', 'E']), span);
		this.defineBuiltin('Err', this.arena.function([e], this.arena.result(t, e), ['T', 'E']), span);
		this.defineBuiltin('None', this.arena.option(t), span);
		for (const namespace of builtinNamespaces) this.defineBuiltin(namespace, this.arena.unknown, span);
	}

	private addBuiltinType(type: PendingNamed): TypeId {
		const id = this.arena.add(type);
		this.#namedTypes.set(type.name, id);
		return id;
	}

	private defineBuiltin(name: string, typeId: TypeId, span: SourceSpan): void {
		const symbol = this.#factory.create(name, 'builtin', typeId, span);
		this.globalScope.defineAllowParent(symbol); this.#symbols.set(symbol.id, symbol);
	}

	private registerTypes(module: A.ModuleNode): void {
		for (const declaration of module.declarations) {
			let declarationKind: 'record' | 'enum' | 'newtype' | 'alias' | undefined;
			if (declaration.kind === 'RecordDeclaration') declarationKind = 'record';
			else if (declaration.kind === 'EnumDeclaration') declarationKind = 'enum';
			else if (declaration.kind === 'NewtypeDeclaration') declarationKind = 'newtype';
			else if (declaration.kind === 'TypeAliasDeclaration') declarationKind = 'alias';
			if (declarationKind === undefined) continue;
			const typeDeclaration = declaration as TypeDeclaration;
			if (this.#namedTypes.has(typeDeclaration.name)) {
				const span = typeDeclaration.kind === 'RecordDeclaration' ? recordDeclarationSpanOf(typeDeclaration) : typeDeclaration.span;
				this.diagnostics.error('L1001', `Duplicate type name ${typeDeclaration.name}`, span);
				continue;
			}
			const typeId = this.arena.add({ kind: 'named', name: typeDeclaration.name, definitionId: typeDeclaration.definitionId ?? `${this.#moduleId}#${typeDeclaration.name}`, declarationKind, arguments: [] });
			this.#namedTypes.set(typeDeclaration.name, typeId);
			// Hidden signature dependencies retain the declared spelling for diagnostics only.
			if (this.#signatureDependencyNodeIds?.has(typeDeclaration.id) && typeDeclaration.definitionId !== undefined) {
				const definitionId = typeDeclaration.definitionId;
				this.#signatureDisplayNames.set(typeDeclaration.name, { definitionId, displayName: definitionId.slice(definitionId.lastIndexOf('#') + 1) });
			}
			const symbol = this.#factory.create(typeDeclaration.name, 'type', typeId, typeDeclaration.span, { declaration: typeDeclaration, public: typeDeclaration.public, typeOnly: this.#typeOnlyNodeIds.has(typeDeclaration.id) });
			typeDeclaration.symbolId = symbol.id; this.#symbols.set(symbol.id, symbol);
			if (!this.globalScope.define(symbol)) this.diagnostics.error('L1002', `Name ${typeDeclaration.name} is already defined`, typeDeclaration.span);
			if (declaration.kind === 'RecordDeclaration') this.#recordDeclarations.set(declaration.name, declaration);
			if (declaration.kind === 'EnumDeclaration') {
				this.#enumDeclarations.set(declaration.name, declaration);
				const definitionId = declaration.definitionId ?? `${this.#moduleId}#${declaration.name}`;
				const existing = this.#enumDefinitions.get(definitionId);
				if (existing === undefined || this.#signatureDependencyNodeIds?.has(existing.id)) this.#enumDefinitions.set(definitionId, declaration);
			}
			if (declaration.kind === 'TypeAliasDeclaration') this.#typeAliasDeclarations.set(declaration.name, declaration);
			if (declaration.kind === 'NewtypeDeclaration') this.#newtypeDeclarations.set(declaration.name, declaration);
		}
	}

	private finalizeTypes(): void {
		const declarations = new Map<string, TypeDeclaration>([
			...this.#recordDeclarations, ...this.#newtypeDeclarations,
			...this.#typeAliasDeclarations, ...this.#enumDeclarations,
		]);
		for (const declaration of typesInDependencyOrder(declarations, this.#signatureTypeBindings)) {
			this.finalizeType(declaration);
			this.#finalizedTypeIds.add(this.#namedTypes.get(declaration.name)!);
		}
		this.#declarationsFinalized = true;
	}

	private finalizeType(declaration: TypeDeclaration): void {
		const typeId = this.#namedTypes.get(declaration.name)!;
		if (declaration.kind === 'RecordDeclaration') {
			const typeParameters = new Map(declaration.typeParameters.map(item => [item.name, this.arena.variable(item.name)]));
			const fields = new Map<string, TypeId>();
			for (const field of declaration.fields) {
				if (fields.has(field.name)) this.diagnostics.error('L1003', `Duplicate field ${field.name}`, field.span);
				const fieldType = this.resolveTypeReference(field.type, typeParameters);
				if (this.containsOpenEffect(fieldType)) this.diagnostics.error('L2113', 'uses * callbacks are non-escaping and cannot be stored in record fields', field.span);
				fields.set(field.name, fieldType);
			}
			this.arena.setNamedDetails(typeId, { fields, derives: new Set(declaration.derives), mustUse: declaration.attributes.some(attribute => attribute.name === 'mustUse') });
		} else if (declaration.kind === 'NewtypeDeclaration') {
			const underlying = this.resolveTypeReference(declaration.underlying, new Map());
			if (this.containsOpenEffect(underlying)) this.diagnostics.error('L2113', 'uses * callbacks are non-escaping and cannot be stored in newtypes', declaration.span);
			this.arena.setNamedDetails(typeId, { underlying, mustUse: declaration.attributes.some(attribute => attribute.name === 'mustUse') });
		} else if (declaration.kind === 'TypeAliasDeclaration') {
			const underlying = this.resolveTypeReference(declaration.target, new Map());
			if (this.containsOpenEffect(underlying)) this.diagnostics.error('L2113', 'uses * callbacks are non-escaping and cannot be stored in type aliases', declaration.span);
			this.arena.setNamedDetails(typeId, { underlying });
		} else if (declaration.kind === 'EnumDeclaration') {
			const typeParameters = new Map(declaration.typeParameters.map(item => [item.name, this.arena.variable(item.name)]));
			const variants = new Map<string, readonly TypeId[]>();
			for (const variant of declaration.variants) {
				if (variants.has(variant.name) || (!this.#signatureDependencyNodeIds?.has(declaration.id) && this.globalScope.lookupCurrent(variant.name) !== undefined)) this.diagnostics.error('L1004', `Duplicate enum variant ${variant.name}`, variant.span);
				const values = variant.values.map(type => this.resolveTypeReference(type, typeParameters));
				if (values.some(value => this.containsOpenEffect(value))) this.diagnostics.error('L2113', 'uses * callbacks are non-escaping and cannot be stored in enum payloads', variant.span);
				variants.set(variant.name, values);
			}
			this.arena.setNamedDetails(typeId, { variants, derives: new Set(declaration.derives), mustUse: declaration.attributes.some(attribute => attribute.name === 'mustUse') });
		}
	}

	private registerValues(module: A.ModuleNode): void {
		for (const declaration of module.declarations) {
			if (declaration.kind === 'FunctionDeclaration') {
				const typeParameters = new Map(declaration.typeParameters.map(item => [item.name, this.arena.variable(item.name)]));
				const parameters = declaration.parameters.map(item => this.resolveTypeReference(item.type, typeParameters));
				const result = declaration.returnType === undefined ? this.arena.error : this.resolveTypeReference(declaration.returnType, typeParameters);
				this.#functionSignatures.set(declaration, { typeParameters, parameters, result });
				const typeId = this.arena.function(parameters, result, declaration.typeParameters.map(item => item.name), declaration.async, declaration.effects);
				const symbol = this.defineValue(declaration.name, 'function', typeId, declaration.span, declaration.public, declaration);
				if (symbol !== undefined) declaration.symbolId = symbol.id;
			} else if (declaration.kind === 'ComponentDeclaration') {
				const parameters = declaration.parameters.map(item => this.resolveTypeReference(item.type, new Map()));
				const typeId = this.arena.function(parameters, this.arena.error, [], false, declaration.effects);
				const symbol = this.defineValue(declaration.name, 'component', typeId, declaration.span, declaration.public, declaration);
				if (symbol !== undefined) declaration.symbolId = symbol.id;
			} else if (declaration.kind === 'TopLevelLetDeclaration') {
				const typeId = declaration.annotation === undefined ? this.arena.error : this.resolveTypeReference(declaration.annotation, new Map());
				const symbol = this.defineValue(declaration.name, 'variable', typeId, declaration.span, declaration.public, declaration, declaration.constant);
				if (symbol !== undefined) declaration.symbolId = symbol.id;
			} else if (declaration.kind === 'ExternDeclaration') {
				for (const fn of declaration.functions) {
					const parameters = fn.parameters.map(item => this.resolveTypeReference(item.type, new Map()));
					const result = this.resolveTypeReference(fn.returnType, new Map());
					const symbol = this.defineValue(fn.name, 'extern', this.arena.function(parameters, result, [], fn.async, fn.effects), fn.span, false, fn);
					if (symbol !== undefined) fn.symbolId = symbol.id;
				}
			}
		}
		for (const [enumName, declaration] of this.#enumDeclarations) {
			if (this.#signatureDependencyNodeIds?.has(declaration.id)) continue;
			const enumType = this.#namedTypes.get(enumName)!;
			const type = this.arena.get(enumType);
			if (type.kind !== 'named' || type.variants === undefined) continue;
			const genericArguments = declaration.typeParameters.map(parameter => this.arena.variable(parameter.name));
			const constructedEnumType = genericArguments.length === 0 ? enumType : this.arena.namedInstance(type, genericArguments);
			for (const variant of declaration.variants) {
				const valueTypes = type.variants.get(variant.name) ?? [];
				const typeId = valueTypes.length === 0 ? constructedEnumType : this.arena.function(valueTypes, constructedEnumType, declaration.typeParameters.map(item => item.name));
				const symbol = this.defineValue(variant.name, 'variant', typeId, variant.span, declaration.public, declaration);
				if (symbol !== undefined) variant.symbolId = symbol.id;
			}
		}
	}

	private defineValue(name: string, kind: SymbolInfo['kind'], typeId: TypeId, span: SourceSpan, publicValue: boolean, declaration: A.AstNode, constant = false): SymbolInfo | undefined {
		const symbol = this.#factory.create(name, kind, typeId, span, { declaration, public: publicValue, typeOnly: this.#typeOnlyNodeIds.has(declaration.id), constant });
		if (!this.globalScope.define(symbol)) { this.diagnostics.error('L1005', `Name ${name} is already defined`, span); return undefined; }
		this.#symbols.set(symbol.id, symbol); return symbol;
	}

	private checkDeclaration(declaration: A.Declaration): void {
		if (this.#signatureOnlyNodeIds.has(declaration.id)) return;
		this.checkAttributes(declaration);
		switch (declaration.kind) {
			case 'FunctionDeclaration': this.checkFunction(declaration); break;
			case 'ComponentDeclaration': this.checkComponent(declaration); break;
			case 'TopLevelLetDeclaration': {
				if (declaration.public && !declaration.constant) this.diagnostics.error('L2080', 'Only const declarations can be public', declaration.span);
				if (declaration.public && declaration.annotation === undefined) this.diagnostics.error('L2081', 'Public const declarations require an explicit type', declaration.span);
				const annotated = declaration.annotation === undefined ? undefined : this.resolveTypeReference(declaration.annotation, new Map());
				const valueType = this.checkExpression(declaration.value, this.globalScope, annotated);
				const expected = annotated ?? valueType;
				if (this.containsOpenEffect(expected)) this.diagnostics.error('L2113', 'uses * callbacks are non-escaping and cannot be stored in top-level declarations', declaration.span);
				if (!this.isAssignable(valueType, expected)) this.typeMismatch(valueType, expected, declaration.value.span);
				if (declaration.constant && !this.isConstantExpression(declaration.value)) this.diagnostics.error('L2082', 'const initializer must be evaluable without function calls, mutable state, async work, or external values', declaration.value.span);
				declaration.inferredTypeId = expected; if (declaration.symbolId !== undefined) this.#symbols.get(declaration.symbolId)!.typeId = expected;
				break;
			}
			case 'TestDeclaration': this.checkTest(declaration); break;
			case 'RecordDeclaration': this.checkRecordFieldAttributes(declaration); this.checkDerives(declaration.derives, declaration.span, declaration.name); break;
			case 'EnumDeclaration': this.checkDerives(declaration.derives, declaration.span, declaration.name); break;
			case 'ExternDeclaration': this.checkExtern(declaration); break;
			default: break;
		}
	}

	private checkFunction(declaration: A.FunctionDeclaration): void {
		this.validateEffects(declaration.effects, declaration.span);
		if (declaration.public && declaration.returnType === undefined) this.diagnostics.error('L2001', 'Public functions require an explicit return type', declaration.span);
		if ((declaration.async || declaration.typeParameters.length > 0) && declaration.returnType === undefined) this.diagnostics.error('L2002', 'Async and generic functions require an explicit return type', declaration.span);
		const scope = new Scope(this.globalScope);
		const { typeParameters, parameters, result } = this.#functionSignatures.get(declaration)!;
		for (const [index, parameter] of declaration.parameters.entries()) {
			if (parameter.optional) this.diagnostics.error('L2114', 'Optional parameters are supported only in extern js declarations', parameter.span);
			const typeId = parameters[index]!;
			const parameterType = this.arena.get(typeId);
			if (this.containsOpenEffect(typeId) && !(parameterType.kind === 'function' && parameterType.effects.includes('*'))) this.diagnostics.error('L2113', 'uses * is allowed only on a direct non-escaping callback parameter', parameter.span);
			const symbol = this.#factory.create(parameter.name, 'parameter', typeId, parameter.span, { declaration });
			if (!scope.define(symbol)) this.diagnostics.error('L1006', `Parameter ${parameter.name} shadows an existing name`, parameter.span);
			else { parameter.symbolId = symbol.id; this.#symbols.set(symbol.id, symbol); }
		}
		const resolvedReturnType = declaration.returnType === undefined ? undefined : result;
		if (resolvedReturnType !== undefined && this.containsOpenEffect(resolvedReturnType)) this.diagnostics.error('L2113', 'uses * callbacks are non-escaping and cannot be returned', declaration.returnType?.span ?? declaration.span);
		const context: FunctionContext = { declaration, scope, async: declaration.async, returnTypes: [], typeParameters, effects: new Set(declaration.effects), ...(resolvedReturnType === undefined ? {} : { returnType: resolvedReturnType }) };
		if (declaration.public) {
			for (const parameter of declaration.parameters) {
				const symbol = parameter.symbolId === undefined ? undefined : this.#symbols.get(parameter.symbolId);
				if (symbol !== undefined && this.containsForeignType(symbol.typeId)) this.diagnostics.error('L4209', `Public function ${declaration.name} cannot expose JavaScript foreign type ${this.arena.display(symbol.typeId)}; wrap it in a Virune newtype`, parameter.span);
			}
			if (context.returnType !== undefined && this.containsForeignType(context.returnType)) this.diagnostics.error('L4209', `Public function ${declaration.name} cannot return JavaScript foreign type ${this.arena.display(context.returnType)}; wrap it in a Virune newtype`, declaration.span);
		}

		if (declaration.attributes.some(attribute => attribute.name === 'jsExport')) {
			for (const parameter of declaration.parameters) {
				const symbol = parameter.symbolId === undefined ? undefined : this.#symbols.get(parameter.symbolId);
				if (symbol !== undefined) {
					const problem = this.safeFfiProblem(symbol.typeId);
					if (problem !== undefined) this.diagnostics.error('L4213', `@jsExport parameter ${parameter.name} has type ${this.safeFfiTypeName(symbol.typeId, parameter.type.name, problem)}, which cannot be fully validated at the JavaScript boundary; use Unknown and decode explicitly`, parameter.span);
				}
			}
			if (context.returnType !== undefined) {
				const problem = this.safeFfiProblem(context.returnType);
				if (problem !== undefined) this.diagnostics.error('L4213', `@jsExport return type ${this.safeFfiTypeName(context.returnType, declaration.returnType?.name ?? 'return type', problem)} cannot be fully validated at the JavaScript boundary; use Unknown and encode explicitly`, declaration.returnType?.span ?? declaration.span);
			}
		}
		const previous = this.#currentFunction; const previousLoopDepth = this.#loopDepth; this.#currentFunction = context; this.#loopDepth = 0;
		if (declaration.expressionBody) context.returnTypes.push(this.checkExpression(declaration.body as A.Expression, scope, context.returnType));
		else this.checkBlock(declaration.body as A.BlockStatement, scope);
		this.finishCleanupWrites(context);
		this.#currentFunction = previous; this.#loopDepth = previousLoopDepth;
		const inferred = context.returnType ?? this.commonType(context.returnTypes, declaration.span);
		if (declaration.returnType !== undefined) for (const typeId of context.returnTypes) if (!this.isAssignable(typeId, inferred)) this.typeMismatch(typeId, inferred, declaration.expressionBody ? expressionBodySpanOf(declaration) : declaration.span);
		if (!declaration.expressionBody) {
			const controlFlow = analyzeControlFlow(declaration.body as A.BlockStatement, this.arena);
			if (inferred !== this.arena.unit && !controlFlow.alwaysTerminates) this.diagnostics.error('L3001', `Function ${declaration.name} does not return on every path`, declaration.span);
			for (const span of controlFlow.unreachable) this.diagnostics.error('L3006', 'Unreachable statement', span);
		}
		declaration.inferredTypeId = inferred;
		if (declaration.symbolId !== undefined) {
			const symbol = this.#symbols.get(declaration.symbolId)!;
			const functionType = this.arena.get(symbol.typeId);
			if (functionType.kind === 'function') symbol.typeId = this.arena.function(functionType.parameters, inferred, functionType.typeParameters, functionType.async, functionType.effects);
		}
	}

	private checkComponent(declaration: A.ComponentDeclaration): void {
		this.validateEffects(declaration.effects, declaration.span);
		if (declaration.effects.includes('*')) this.diagnostics.error('L2113', 'uses * is allowed only on non-escaping callback parameters', declaration.span);
		if (declaration.public) this.diagnostics.error('L4301', 'Components cannot be public; use private or internal visibility', declaration.span);
		if (!declaration.effects.includes('JavaScript')) this.diagnostics.error('L4302', 'Components require an explicit uses JavaScript effect', declaration.span);
		const scope = new Scope(this.globalScope);
		for (const parameter of declaration.parameters) {
			if (parameter.optional) this.diagnostics.error('L2114', 'Optional parameters are supported only in extern js declarations', parameter.span);
			const typeId = this.resolveTypeReference(parameter.type, new Map());
			const parameterType = this.arena.get(typeId);
			if (this.containsOpenEffect(typeId) && !(parameterType.kind === 'function' && parameterType.effects.includes('*'))) this.diagnostics.error('L2113', 'uses * is allowed only on a direct non-escaping callback parameter', parameter.span);
			const symbol = this.#factory.create(parameter.name, 'parameter', typeId, parameter.span, { declaration });
			if (!scope.define(symbol)) this.diagnostics.error('L1006', `Parameter ${parameter.name} shadows an existing name`, parameter.span);
			else { parameter.symbolId = symbol.id; this.#symbols.set(symbol.id, symbol); }
		}
		const context: FunctionContext = { declaration, scope, async: false, returnTypes: [], typeParameters: new Map(), effects: new Set(declaration.effects) };
		const previous = this.#currentFunction;
		const previousLoopDepth = this.#loopDepth;
		const previousChildrenSlots = this.#currentComponentChildrenSlots;
		this.#currentFunction = context;
		this.#loopDepth = 0;
		this.#currentComponentChildrenSlots = 0;
		this.checkBlock(declaration.body, scope);
		const controlFlow = analyzeControlFlow(declaration.body, this.arena);
		if (!controlFlow.alwaysTerminates) this.diagnostics.error('L4304', `Component ${declaration.name} must return view on every path`, declaration.span);
		for (const span of controlFlow.unreachable) this.diagnostics.error('L3006', 'Unreachable statement', span);
		this.#currentFunction = previous;
		this.#loopDepth = previousLoopDepth;
		this.#currentComponentChildrenSlots = previousChildrenSlots;
	}

	private checkTest(declaration: A.TestDeclaration): void {
		const scope = new Scope(this.globalScope);
		const previous = this.#currentFunction; const previousLoopDepth = this.#loopDepth;
		this.#currentFunction = { declaration, scope, async: declaration.async, returnType: this.arena.unit, returnTypes: [], typeParameters: new Map(), effects: new Set(['*']) }; this.#loopDepth = 0;
		this.checkBlock(declaration.body, scope);
		this.#currentFunction = previous; this.#loopDepth = previousLoopDepth;
	}

	private checkExtern(declaration: A.ExternDeclaration): void {
		for (const fn of declaration.functions) {
			this.validateEffects(fn.effects, fn.span);
			let optionalSeen = false;
			for (const parameter of fn.parameters) {
				if (parameter.optional) optionalSeen = true;
				else if (optionalSeen) this.diagnostics.error('L2115', 'Optional extern parameters must be trailing', parameter.span);
				const parameterType = this.resolveTypeReference(parameter.type, new Map());
				if (!declaration.unsafe) {
					const problem = this.safeFfiProblem(parameterType);
					if (problem !== undefined) this.diagnostics.error('L4213', `Safe extern parameter ${parameter.name} has type ${this.safeFfiTypeName(parameterType, parameter.type.name, problem)}, which cannot be fully validated; use Unknown or an adapter`, parameter.span);
				}
			}
			const returnType = this.resolveTypeReference(fn.returnType, new Map());
			if (!declaration.unsafe) {
				const type = this.arena.get(returnType);
				if (type.kind !== 'result' && !(type.kind === 'future' && this.arena.get(type.value).kind === 'result')) this.diagnostics.error('L4001', `Safe extern function ${fn.name} must return Result`, fn.span);
				const result = type.kind === 'future' ? this.arena.get(type.value) : type;
				const problem = this.safeFfiProblem(returnType, result.kind === 'result' ? result.value : returnType);
				if (problem !== undefined) this.diagnostics.error('L4213', `Safe extern return type ${this.safeFfiTypeName(returnType, fn.returnType.name, problem)} cannot be fully validated; use Result<Unknown, E> or an adapter`, fn.returnType.span);
			}
		}
	}

	private checkAttributes(declaration: A.Declaration): void {
		const seen = new Set<string>();
		for (const attribute of declaration.attributes) {
			if (seen.has(attribute.name)) this.diagnostics.error('L2051', `Duplicate attribute @${attribute.name}`, attribute.span);
			seen.add(attribute.name);
			if (attribute.name === 'jsExport') {
				if (declaration.kind !== 'FunctionDeclaration') this.diagnostics.error('L2052', '@jsExport can be used only on functions', attribute.span);
				else {
					if (!declaration.public) this.diagnostics.error('L2053', '@jsExport function must be public', attribute.span);
					if (declaration.typeParameters.length > 0) this.diagnostics.error('L2054', '@jsExport does not support generic functions', attribute.span);
					if (attribute.arguments.length > 0) this.diagnostics.error('L2055', '@jsExport does not accept arguments', attribute.span);
				}
			} else if (attribute.name === 'mustUse') {
				if (!['RecordDeclaration', 'EnumDeclaration', 'NewtypeDeclaration'].includes(declaration.kind)) this.diagnostics.error('L2090', '@mustUse can be used only on record, enum, or newtype declarations', attribute.span);
				if (attribute.arguments.length > 0) this.diagnostics.error('L2091', '@mustUse does not accept arguments', attribute.span);
			} else if (attribute.name === 'json') {
				const strict = attribute.arguments.length === 1 && attribute.arguments[0]?.kind === 'IdentifierExpression' && attribute.arguments[0].name === 'strict';
				if (declaration.kind !== 'RecordDeclaration') this.diagnostics.error('L2056', '@json can be used only on records', attribute.span);
				else {
					if (!strict) this.diagnostics.error('L2057', '@json currently accepts only the strict argument', attribute.span);
					if (!declaration.derives.includes('Json')) this.diagnostics.error('L2058', '@json(strict) requires derives Json', attribute.span);
				}
			} else if (attribute.name === 'repetitionHost') {
				if (declaration.kind !== 'ExternDeclaration') this.diagnostics.error('L2130', '@repetitionHost can be used only on extern js declarations', attribute.span);
				else {
					const exportName = attribute.arguments[0];
					const version = attribute.arguments[1];
					const validShape = attribute.arguments.length === 2
						&& exportName?.kind === 'LiteralExpression' && exportName.literalKind === 'String'
						&& version?.kind === 'LiteralExpression' && version.literalKind === 'Int';
					if (!validShape) this.diagnostics.error('L2131', '@repetitionHost requires exactly a String literal export name and Int literal protocol version', attribute.span);
					else if (version.value !== 1) this.diagnostics.error('L2132', '@repetitionHost currently supports only protocol version 1', attribute.span);
					if (declaration.unsafe) this.diagnostics.error('L2133', '@repetitionHost cannot target unsafe extern js declarations', attribute.span);
				}
			} else this.diagnostics.error('L2059', `Unknown attribute @${attribute.name}`, attribute.span);
		}
	}

	private checkRecordFieldAttributes(declaration: A.RecordDeclaration): void {
		const jsonNames = new Set<string>();
		const recordTypeId = this.#namedTypes.get(declaration.name);
		const recordType = recordTypeId === undefined ? undefined : this.arena.get(recordTypeId);
		for (const field of declaration.fields) {
			const seen = new Set<string>();
			for (const attribute of field.attributes) {
				if (seen.has(attribute.name)) this.diagnostics.error('L2078', `Duplicate field attribute @${attribute.name}`, attribute.span);
				seen.add(attribute.name);
				if (attribute.name === 'jsOptional') {
					if (attribute.arguments.length > 0) this.diagnostics.error('L2116', '@jsOptional does not accept arguments', attribute.span);
					const fieldType = recordType?.kind === 'named' ? recordType.fields?.get(field.name) : undefined;
					if (fieldType === undefined || this.arena.get(fieldType).kind !== 'option') this.diagnostics.error('L2116', '@jsOptional can be used only on Option fields', attribute.span);
					continue;
				}
				if (!declaration.derives.includes('Json')) this.diagnostics.error('L2079', `@${attribute.name} requires ${declaration.name} to derive Json`, attribute.span);
				if (attribute.name === 'jsonName') {
					const argument = attribute.arguments[0];
					if (attribute.arguments.length !== 1 || argument?.kind !== 'LiteralExpression' || argument.literalKind !== 'String') {
						this.diagnostics.error('L2080', '@jsonName requires exactly one String literal', attribute.span);
						continue;
					}
					const name = String(argument.value);
					if (jsonNames.has(name)) this.diagnostics.error('L2081', `Duplicate JSON field name ${name}`, attribute.span);
					jsonNames.add(name);
				} else if (attribute.name === 'jsonDefault') {
					const argument = attribute.arguments[0];
					if (attribute.arguments.length !== 1 || argument === undefined || !this.isJsonDefaultExpression(argument)) {
						this.diagnostics.error('L2082', '@jsonDefault requires exactly one compile-time constant expression', attribute.span);
						continue;
					}
					const expected = recordType?.kind === 'named' ? recordType.fields?.get(field.name) : undefined;
					const actual = this.checkExpression(argument, this.globalScope, expected);
					if (expected !== undefined && !this.isAssignable(actual, expected)) this.typeMismatch(actual, expected, argument.span);
				} else this.diagnostics.error('L2083', `Unknown field attribute @${attribute.name}`, attribute.span);
			}
			if (!seen.has('jsonName')) {
				if (jsonNames.has(field.name)) this.diagnostics.error('L2081', `Duplicate JSON field name ${field.name}`, field.span);
				jsonNames.add(field.name);
			}
		}
	}

	private isJsonDefaultExpression(expression: A.Expression): boolean {
		switch (expression.kind) {
			case 'LiteralExpression': return true;
			case 'IdentifierExpression': return expression.name === 'None' || expression.name === 'Unit';
			case 'ListExpression': return expression.items.every(item => this.isJsonDefaultExpression(item));
			case 'TupleExpression': return expression.items.every(item => this.isJsonDefaultExpression(item));
			case 'RecordExpression': return expression.entries.every(item => this.isJsonDefaultExpression(item.value));
			case 'CallExpression': return expression.callee.kind === 'IdentifierExpression' && ['Some', 'Ok', 'Err'].includes(expression.callee.name) && expression.arguments.every(item => this.isJsonDefaultExpression(item));
			default: return false;
		}
	}

	private checkDerives(derives: readonly string[], span: SourceSpan, typeName: string): void {
		const seen = new Set<string>();
		for (const derive of derives) {
			if (seen.has(derive)) this.diagnostics.error('L2060', `Duplicate derive ${derive} on ${typeName}`, span);
			seen.add(derive);
			if (!['Eq', 'Hash', 'Debug', 'Json'].includes(derive)) this.diagnostics.error('L2003', `Unknown derive ${derive} on ${typeName}`, span);
		}
		const typeId = this.#namedTypes.get(typeName);
		const type = typeId === undefined ? undefined : this.arena.get(typeId);
		if (type?.kind !== 'named') return;
		const components = type.fields === undefined ? [...(type.variants?.values() ?? [])].flat() : [...type.fields.values()];
		if (derives.includes('Eq')) for (const component of components) if (!this.supportsDerivedEq(component, typeId!)) { this.diagnostics.error('L2061', `${typeName} cannot derive Eq because ${this.arena.display(component)} does not support derived equality`, span); break; }
		if (derives.includes('Hash')) { if (!derives.includes('Eq')) this.diagnostics.error('L2092', `${typeName} must derive Eq before Hash`, span); for (const component of components) if (!this.supportsHash(component)) { this.diagnostics.error('L2093', `${typeName} cannot derive Hash because ${this.arena.display(component)} is not hashable`, span); break; } }
		if (derives.includes('Json')) for (const component of components) if (!this.supportsJson(component)) { this.diagnostics.error('L2062', `${typeName} cannot derive Json because ${this.arena.display(component)} is not JSON-compatible`, span); break; }
	}

	// A skipped arm still needs ordinary type checking. Its writes, jumps
	// and callback activations must not reach the enclosing path.
	private checkArm<T>(scope: Scope, skipped: boolean, check: () => T, loop?: NodeId): { value: T; branch: RefinementBranch | undefined } {
		const previous = this.#skippedOperand;
		const parent = this.#branch;
		if (skipped) {
			this.#skippedOperand = true;
			this.#branch = undefined;
		}
		this.#branch = this.beginBranch(scope, skipped ? undefined : loop);
		const value = check();
		// endBranch forwards break and continue writes to its parent.
		const branch = this.endBranch(skipped ? undefined : parent);
		if (skipped) this.#branch = parent;
		this.#skippedOperand = previous;
		return { value, branch: skipped ? undefined : branch };
	}

	private checkConditionalBranch(node: A.BlockStatement | A.IfStatement | undefined, scope: Scope, skipped: boolean, writes?: BindingWrite[], loop?: NodeId): RefinementBranch | undefined {
		return this.checkArm(scope, skipped, () => {
			if (writes && !skipped) for (const write of writes) this.refineBinding(write);
			if (node?.kind === 'BlockStatement') this.checkBlock(node, scope);
			else if (node) this.checkStatement(node, scope);
		}, loop).branch;
	}

	private beginBranch(scope: Scope, loop?: NodeId, mode: 'arm' | 'cleanup' = 'arm'): RefinementBranch | undefined {
		const owner = this.#currentFunction;
		if (!owner?.typeParameters.size) return;
		const incoming = owner.deferred;
		const incomingCleanups = owner.cleanups;
		// A cleanup only rolls back ordinary bindings. Earlier registrations
		// are on the same path and do not need copying for each defer.
		if (mode === 'arm') {
			if (incoming) owner.deferred = new Set(incoming);
			if (incomingCleanups) owner.cleanups = incomingCleanups.map(({ write, earlier }) => ({ write, earlier: new Set(earlier) }));
		}
		const parent = this.#branch?.owner === owner ? this.#branch : undefined;
		return { scope, owner, parent, history: parent?.history, incoming, incomingCleanups, loopDepth: this.#loopDepth, writes: [], undo: [], readers: loop === undefined ? [] : [loop], terminates: false };
	}

	private endBranch(parent: RefinementBranch | undefined): RefinementBranch | undefined {
		const branch = this.#branch;
		if (branch?.owner.cleanups?.length) {
			if (branch.terminates && !branch.jumpWrites) this.finishCleanupWrites(branch.owner);
			else branch.cleanups = branch.owner.cleanups;
		}
		this.#branch = parent;
		if (!branch) return;
		if (!branch.terminates || branch.jumpWrites) branch.deferred = branch.owner.deferred;
		branch.owner.deferred = branch.incoming;
		branch.owner.cleanups = branch.incomingCleanups;
		if (branch.jumpWrites) {
			if (parent?.owner === branch.owner && parent.loopDepth === branch.loopDepth) {
				const exits = parent.jumpWrites ??= [];
				if (branch.continues) parent.continues = true;
				for (const write of branch.jumpWrites) exits.push(write);
				if (branch.terminates) {
					for (const write of branch.writes) exits.push(write);
					branch.writes.length = 0;
					delete branch.pending;
				}
			}
		}
		if (branch.terminates && !branch.jumpWrites) {
			// Trace the values a caller can still read before undoing this
			// arm's forwarding assignments. Other locals end with the arm.
			const { declaration, escaping } = branch.owner;
			let sources = escaping && this.#types.capturedSources(escaping);
			const returned = branch.owner.latent?.result;
			if (returned?.size) returned.collectReads(sources ??= new Set());
			this.#types.endReaders(branch.readers, declaration.kind === 'LambdaExpression' ? declaration.id : undefined, sources);
			let kept = 0;
			for (const write of branch.writes) {
				const { target } = write;
				const outside = declaration.kind === 'LambdaExpression' && branch.owner.scope.parent?.lookup(target.name) === target;
				const binding = this.#capturedMutable.get(target.id);
				if (outside) {
					const value = this.#types.leaveActivation(write.value, declaration.id);
					branch.writes[kept++] = value === write.value ? write : { ...write, value };
				} else if (sources && binding !== undefined && this.#types.hasMutableCapture(binding, sources)) {
					branch.writes[kept++] = write;
				}
			}
			branch.writes.length = kept;
		} else if (parent) {
			for (const id of branch.readers) parent.readers.push(id);
		}
		for (let i = branch.undo.length - 1; i >= 0; i--) branch.undo[i]!();
		return branch;
	}

	// Preserve the implicit fallthrough of a missing else. A constant
	// condition selects exactly one path, even if that path is empty.
	private joinConditional(known: boolean | undefined, yes: RefinementBranch | undefined, no: RefinementBranch | undefined): boolean {
		return this.joinRefinements(known === undefined ? [yes, no] : [known ? yes : no]);
	}

	private joinRefinements(branches: (RefinementBranch | undefined)[]): boolean {
		for (const branch of branches) {
			if (branch) for (const write of branch.writes) this.refineBinding(write);
		}
		// Only paths reaching the next statement need to agree on a
		// replacement. Escaping writes from other paths were replayed above.
		const live = branches.some(branch => branch?.terminates) ? branches.filter(branch => !branch?.terminates) : branches;
		if (live[0]?.replaced) for (const target of live[0].replaced) {
			if (live.every(branch => branch?.replaced?.has(target))) this.markReplacement(target);
		}
		const first = live[0]?.pending;
		if (first) for (const target of first.keys()) {
			if (!live.every(branch => branch?.pending?.has(target))) continue;
			const next = new PendingLambdas();
			for (const branch of live) {
				const value = branch?.pending?.get(target);
				if (value) next.merge(value);
			}
			this.setPending(target, next.size ? next : undefined);
		}
		// Merge cleanups after replaying writes. A sibling's writes
		// cannot be observed by a cleanup registered in the other arm.
		for (const branch of branches) {
			if (branch?.cleanups) {
				// The inherited registrations are shared after the join.
				// Registrations introduced by one arm keep their own readers.
				const inherited = branch.incomingCleanups?.length ?? 0;
				for (let i = 0; i < inherited; i++) {
					const earlier = branch.incomingCleanups![i]!.earlier;
					for (const read of branch.cleanups[i]!.earlier) earlier.add(read);
				}
				branch.owner.cleanups = (branch.owner.cleanups ?? []).concat(branch.cleanups.slice(inherited));
			}
			if (!branch?.deferred) continue;
			const reads = branch.owner.deferred ??= new Set();
			for (const slot of branch.deferred) reads.add(slot);
		}
		return live.length === 0;
	}

	private checkLoop(statement: A.ForStatement | A.WhileStatement, scope: Scope, bodyScope = scope): void {
		const previous = this.#loopScope;
		const previousRegions = this.#repetitionRegions;
		const owner = this.#currentFunction;
		const repeats = owner?.typeParameters.size && canRepeatLoop(statement.body, this.arena);
		if (repeats) {
			this.#loopScope = scope;
			this.#repetitionRegions = [...previousRegions, statement.id];
		}
		const writes = statement.kind === 'WhileStatement' ? this.checkCondition(statement.condition, scope) : undefined;
		const condition = statement.kind === 'WhileStatement' ? this.knownBoolean(statement.condition) : undefined;
		const outerExits = this.#loopExits;
		const exits: LoopExits | undefined = condition === true && owner?.typeParameters.size && !repeats
			? { scope, owner, callbacks: new Map(), reached: false } : undefined;
		this.#loopExits = exits;
		this.#loopDepth++;
		const body = this.checkConditionalBranch(statement.body, bodyScope, condition === false, writes?.yes, statement.id);
		this.#loopDepth--;
		this.#loopExits = outerExits;
		this.joinRefinements([body, undefined]);
		if (body?.jumpWrites?.length) {
			// A break cannot feed the next iteration. A continue or a
			// registered cleanup may still observe a jumped path's writes.
			if (!body.continues && !body.deferred?.size) this.#types.endReaders([statement.id], undefined);
			for (const write of body.jumpWrites) this.refineBinding(write);
		}
		if (writes?.no.length) {
			// The final test runs after every possible back edge. Its writes
			// cannot affect earlier iterations, but a deferred read can still run.
			if (body && (!body.terminates || body.continues) && !body.deferred?.size) this.#types.endReaders([statement.id], undefined);
			for (const write of writes.no) this.refineBinding(write);
		}
		// Replaying writes above keeps captures and deferred reads safe.
		// The next call can only load a callback seen at an actual break.
		if (exits?.reached) for (const [target, value] of exits.callbacks) this.setPending(target, value.size ? value : undefined);
		if (exits?.replaced) for (const target of exits.replaced) this.markReplacement(target);
		this.#loopScope = previous;
		this.#repetitionRegions = previousRegions;
	}

	private recordBreak(): void {
		const exits = this.#loopExits;
		if (!exits || exits.owner !== this.#currentFunction || this.#skippedOperand) return;
		if (exits.owner.latent) this.recordReplacements(exits);
		exits.reached = true;
		for (const [target, callbacks] of exits.callbacks) {
			const value = this.#storedLambdas.get(target.id);
			if (value) callbacks.merge(value);
		}
	}

	// A captured assignment has already exposed its new value to readers.
	// Drop the caller's old callback only if every completed path replaced it.
	private markReplacement(target: SymbolInfo): void {
		const owner = this.#currentFunction;
		if (owner?.latent && this.#branch?.owner === owner && owner.scope.parent?.lookup(target.name) === target) {
			(this.#branch.replaced ??= new Set()).add(target);
		}
	}

	private recordReplacements(exit: StoredLambda | LoopExits | undefined = this.#currentFunction?.latent): void {
		if (!exit || this.#skippedOperand) return;
		if (!exit.replaced) {
			exit.replaced = new Set();
			for (let arm = this.#branch; arm; arm = arm.parent) {
				if (arm.replaced) for (const target of arm.replaced) exit.replaced.add(target);
			}
			return;
		}
		for (const target of exit.replaced) {
			let arm = this.#branch;
			while (arm && !arm.replaced?.has(target)) arm = arm.parent;
			if (!arm) exit.replaced.delete(target);
		}
	}

	private recordReturn(value?: TypeId): void {
		const branch = this.#branch;
		if (!branch || branch.owner !== this.#currentFunction) return;
		if (branch.loopDepth === this.#loopDepth) branch.terminates = true;
		if (value !== undefined) this.recordEscape(branch.owner, value);
	}

	private recordEscape(owner: FunctionContext, value: TypeId): void {
		if (this.#types.hasMutableCapture(value)) (owner.escaping ??= new Set()).add(value);
	}

	// A skipped return still has a type, but its callbacks cannot be
	// selected by the caller on a reachable path.
	private returnedCallbacks(): PendingLambdas | undefined {
		return this.#skippedOperand ? undefined : this.#currentFunction?.latent?.result;
	}

	private pendingValue(): PendingLambdas | undefined {
		return this.#currentFunction?.typeParameters.size ? new PendingLambdas() : undefined;
	}

	private pendingLambda(region: NodeId): StoredLambda {
		const stored: StoredLambda = {
			region, reads: new Set(), writes: [], result: new PendingLambdas(),
			observe: slot => {
				slot.collectSources(stored.reads);
				const history = this.#branch?.history;
				if (!history) return;
				const observations = stored.observations ??= new Map();
				let reads = observations.get(history);
				if (!reads) observations.set(history, reads = new Set());
				slot.collectSources(reads);
			},
		};
		return stored;
	}

	private checkObservations(stored: StoredLambda, enclosing: StoredLambda | undefined): string | undefined {
		if (!stored.observations) return;
		let previous: WriteHistory | undefined;
		let writes: InvocationWrites | undefined;
		for (const [history, reads] of stored.observations) {
			// Checking the body already covered the sources at that read.
			// Only a new forwarding link can reach a previously unrelated write.
			let active: MutableReads | undefined;
			for (const read of reads) {
				if (read.hasNewSource(reads)) read.collectSources(active ??= new Set(reads));
			}
			if (active) {
				// Consecutive read sites often share the entire prefix.
				// A different path starts with its own write history.
				if (!writes || history.prior !== previous) {
					writes = new InvocationWrites();
					previous = undefined;
				}
				for (let step: WriteHistory | undefined = history; step && step !== previous; step = step.prior) {
					const { target, value } = step.write;
					const captured = this.#capturedMutable.get(target.id);
					if (captured !== undefined) this.#types.visitMutableWrite(captured, value, (slot, source) => writes!.add(slot, source, target.name));
				}
				previous = history;
				const conflict = writes.conflict(active);
				if (conflict) return conflict;
			}
			this.#cleanup?.after(history, reads);
			if (enclosing) {
				let combined = this.#branch?.history;
				for (let step: WriteHistory | undefined = history; step; step = step.prior) {
					combined = { write: step.write, prior: combined };
				}
				(enclosing.observations ??= new Map()).set(combined!, reads);
			}
		}
		return undefined;
	}

	private checkStoredMember(value: A.Expression, scope: Scope, expected: TypeId | undefined, stored: PendingLambdas | undefined, key: string | number): TypeId {
		if (!stored) return this.checkExpression(value, scope, expected);
		const member = new PendingLambdas();
		const type = this.checkExpression(value, scope, expected, member);
		stored.include(key, member);
		return type;
	}

	private usePending(value: PendingLambdas | undefined, expression: A.Expression, stored: PendingLambdas | undefined): void {
		if (!value || value === stored) return;
		if (stored) stored.merge(value);
		else for (const callback of value) this.useLambda(callback, expression);
	}

	private useLambda(stored: StoredLambda, reference: A.Expression, direct = false, destination?: PendingLambdas): void {
		if (this.#skippedOperand) return;
		const enclosing = this.#currentFunction?.latent;
		const once = direct && this.#repetitionRegions.length === 0;
		// Outside a loop or another callback a use can end with its
		// returning arm. Other references to the same reader stay live.
		let region = stored.region;
		let invocation: { active: boolean } | undefined;
		if (!once && stored.reads.size && this.#branch && !this.#repetitionRegions.length) {
			region = reference.id;
			this.#branch.readers.push(region);
		}
		// Load from the caller's state before replaying this invocation's
		// writes. A repeated or escaped callback can also see later writes.
		let conflict = stored.conflict;
		if (stored.loads) {
			const repeated = !direct || !!this.#cleanup || this.#repetitionRegions.some(id => id !== enclosing?.region);
			for (const load of stored.loads) {
				const { target, storage, value } = load;
				const source = repeated ? storage : target.typeId;
				if (!this.#types.refineMutable(value, source, target.name, this.#branch?.undo)) conflict ??= target.name;
				if (enclosing && this.#currentFunction?.scope.parent?.lookup(target.name) === target) {
					(enclosing.loads ??= new Set()).add(load);
				}
			}
		}
		conflict ??= this.checkObservations(stored, enclosing);
		for (const read of stored.reads) {
			// A returned or forwarded reader can still run after this call.
			const escapes = !direct || stored.escapingReads?.has(read);
			if (once && !escapes && read.activationRegions?.includes(stored.region)) continue;
			// A call within another stored body can itself be pending. A
			// local from this activation is checked in that body instead.
			const repeated = stored.repeatedReads?.has(read);
			if (enclosing && !read.activationRegions?.includes(enclosing.region)) {
				// Capture the sources at this point in the body. A preceding
				// write can already have fixed a source on this particular path.
				if (read.fixed && read.activationRegions) conflict ??= read.fixedBy;
				enclosing.observe(read);
				if (escapes) read.collectSources(enclosing.escapingReads ??= new Set());
				if (repeated || this.#repetitionRegions.length > 1) read.collectSources(enclosing.repeatedReads ??= new Set());
			} else if (direct && !escapes && !repeated) {
				// A completed call reads on entry. A repeated call can also
				// observe later writes, but only across the caller's actual
				// repetitions. Loop-local storage is fresh on the next visit.
				if (read.fixed && read.activationRegions) conflict ??= read.fixedBy;
				for (const active of this.#repetitionRegions) {
					if (!read.specializeAcross(active)) conflict ??= read.fixedBy ?? 'a captured value';
				}
			} else {
				const lifetime = once && !escapes ? invocation ??= { active: true } : region;
				if (!read.specializeAcross(lifetime)) conflict ??= read.fixedBy ?? 'a captured value';
			}
			if (this.#cleanup) {
				if (read.fixed && read.activationRegions) conflict ??= read.fixedBy;
				this.#cleanup.observe(read);
			}
		}
		if (conflict && enclosing) enclosing.conflict ??= conflict;
		else if (conflict) this.diagnostics.error('L2043', `A closure or loop reads ${conflict} at an incompatible type. Annotate the mutable binding with its intended type`, reference.span);
		for (const write of stored.writes) {
			if (write.cleanupOf !== stored.region) this.applyWrite(write);
		}
		// End just this callee's internal repetitions before its cleanups.
		// Escaped readers and calls in an outer loop can still see the writes.
		if (invocation) invocation.active = false;
		for (const write of stored.writes) {
			if (write.cleanupOf === stored.region) this.applyWrite(write);
		}
		// An effect-free alternative is absent from the pending set. Require
		// the callee's identity, even if only one callback had effects.
		if (direct && stored.replaced?.size && this.#origins.isLambda(reference, stored.region)) {
			for (const target of stored.replaced) {
				if (this.#storedLambdas.has(target.id)) this.setPending(target, undefined);
				this.markReplacement(target);
			}
		}
		if (stored.result.size) this.usePending(stored.result, reference, destination);
	}

	private checkCleanupWrite(write: BindingWrite, owner: FunctionContext): void {
		const active = owner.deferred;
		if (!active?.size) return;
		let pending: CleanupWrite[] | undefined;
		const check = (effect: BindingWrite, reads: MutableReads) => {
			const captured = this.#capturedMutable.get(effect.target.id);
			if (captured === undefined) return;
			const valid = this.#types.checkDeferredWrite(captured, effect.value, reads, (slot, source) => {
				if (reads !== active) source.collectSources(active);
				// A forwarded reader can newly reach a pending write. Follow
				// the link on this path, before merging with a sibling arm.
				if (owner.cleanups) for (const cleanup of owner.cleanups) {
					if (!cleanup.earlier.has(slot)) continue;
					const size = cleanup.earlier.size;
					source.collectSources(cleanup.earlier);
					if (cleanup.earlier.size !== size) (pending ??= []).push(cleanup);
				}
			});
			if (valid || effect.diagnosed) return;
			this.diagnostics.error('L2043', `A deferred call reads ${effect.target.name} at an incompatible type. Annotate the mutable binding with its intended type`, effect.span);
			effect.diagnosed = true;
		};
		check(write, active);
		while (pending?.length) {
			const cleanup = pending.pop()!;
			check(cleanup.write, cleanup.earlier);
		}
	}

	private finishCleanupWrites(owner: FunctionContext): void {
		if (!owner.cleanups) return;
		for (let i = owner.cleanups.length - 1; i >= 0; i--) {
			const { write } = owner.cleanups[i]!;
			this.refineBinding(owner.latent ? { ...write, cleanupOf: owner.latent.region } : write);
		}
	}

	private applyWrite(write: BindingWrite, replace = false): void {
		if (!this.#skippedOperand && this.#capturedMutable.has(write.target.id)) {
			for (let fn = this.#currentFunction; fn; fn = fn.enclosing) {
				this.checkCleanupWrite(write, fn);
				if (fn.latent) break;
			}
		}
		this.refineBinding(write, replace);
	}

	private setPending(target: SymbolInfo, next: PendingLambdas | undefined): void {
		const set = (value: PendingLambdas | undefined) => {
			if (value) this.#storedLambdas.set(target.id, value);
			else this.#storedLambdas.delete(target.id);
		};
		const branch = this.#branch;
		if (branch?.scope.lookup(target.name) === target) {
			const prior = this.#storedLambdas.get(target.id);
			const exits = this.#loopExits;
			if (exits && exits.owner === branch.owner && !exits.callbacks.has(target) && exits.scope.lookup(target.name) === target) {
				// Breaks before the first assignment saw the incoming value.
				const callbacks = new PendingLambdas();
				if (exits.reached && prior) callbacks.merge(prior);
				exits.callbacks.set(target, callbacks);
			}
			branch.undo.push(() => set(prior));
			(branch.pending ??= new Map()).set(target, next);
		}
		set(next);
	}

	private refineBinding(write: BindingWrite, replace = false): void {
		const { target, value, span } = write;
		const before = target.typeId;
		const context = this.#currentFunction;
		if (!context?.typeParameters.size) return;
		const refined = this.#types.retainCaptures(before, value, context.typeParameters);
		const prior = this.#storedLambdas.get(target.id);
		// Only an assignment on this path definitely replaces the old
		// value. A skipped branch or an escaped callback can leave it in place.
		const next = replace || !prior ? write.pending : write.pending ? new PendingLambdas().merge(prior).merge(write.pending) : prior;
		const branch = this.#branch?.scope.lookup(target.name) === target ? this.#branch : undefined;
		if (before === refined && prior === next) {
			// An earlier guard may have made the same assignment on a
			// subset of inputs. Retain this guard's independent effect once,
			// without multiplying writes on repeated calls outside guards.
			if (branch && this.#checkingGuard && !branch.writes.includes(write)) branch.writes.push(write);
			return;
		}
		if (branch) branch.writes.push(write);
		if (prior !== next) this.setPending(target, next);
		if (before === refined) return;
		if (branch && (branch.owner.latent || this.#cleanup)) branch.history = { write, prior: branch.history };
		// A callback can save a local reader outside several enclosing
		// lambdas. Returning from those lambdas does not end its lifetime.
		for (let fn: FunctionContext | undefined = context; fn?.declaration.kind === 'LambdaExpression'; fn = fn.enclosing) {
			if (fn.scope.parent?.lookup(target.name) !== target) break;
			this.recordEscape(fn, value);
		}
		branch?.undo.push(() => { target.typeId = before; });
		// A reader first seen after a conditional write must still
		// refer to the original storage when the write is unwound.
		// Writes in skipped code still affect local type checking in that
		// block, but never reach live closures or registered cleanups.
		const captured = this.#skippedOperand ? undefined
			: branch ? this.captureBinding(target, context) : this.#capturedMutable.get(target.id);
		// Replaying a live write can expose a new conflict with a loop
		// reader in the other arm. Report each source assignment once.
		// A stored lambda's outer write is checked against readers when
		// replayed. Its local type still changes while checking its body.
		const latent = branch?.owner.latent && branch.owner.scope.parent?.lookup(target.name) === target;
		if (captured !== undefined && !this.#types.refineMutable(captured, refined, target.name, branch?.undo) && !latent && !write.diagnosed) {
			write.diagnosed = true;
			this.diagnostics.error('L2043', `A closure or loop reads ${target.name} at an incompatible type. Annotate the mutable binding with its intended type`, span);
		}
		target.typeId = refined;
	}

	private captureBinding(symbol: SymbolInfo, context: FunctionContext): TypeId {
		const prior = this.#capturedMutable.get(symbol.id);
		if (prior !== undefined) return prior;
		const captured = this.#types.captureMutable(symbol.typeId, context.typeParameters, this.#mutableActivationRegions.get(symbol.id) ?? []);
		this.#capturedMutable.set(symbol.id, captured);
		if (captured !== symbol.typeId && this.arena.get(captured).kind === 'function') this.#capturedCallees.set(captured, symbol);
		return captured;
	}

	private checkBlock(block: A.BlockStatement, parent: Scope): void {
		const scope = new Scope(parent);
		for (let index = 0; index < block.statements.length; index++) {
			const statement = block.statements[index]!;
			this.checkStatement(statement, scope);
			if (!this.#currentFunction?.typeParameters.size || !this.#origins.propagates(statement)) continue;
			// A definitely absent operand returns before the rest of this
			// block. Check its syntax and types without taking its effects.
			this.recordReturn();
			this.checkArm(scope, true, () => {
				for (let i = index + 1; i < block.statements.length; i++) this.checkStatement(block.statements[i]!, scope);
			});
			break;
		}
	}

	private checkCleanup(expression: A.Expression, scope: Scope): TypeId {
		const owner = this.#currentFunction;
		if (!owner?.typeParameters.size) return this.checkExpression(expression, scope);

		// A cleanup sees its own argument effects in evaluation order, but
		// none of those writes can change the enclosing return expression.
		const previous = this.#cleanup;
		const parent = this.#branch;
		const reads: MutableReads = new Set();
		// A later assignment can redirect a read to storage written by an
		// earlier argument of this same deferred call. Keep the prefix at
		// each read, including writes inside invoked callbacks.
		const following = new Map<BindingWrite, MutableReads>();
		const after = (history: WriteHistory | undefined, observed: MutableReads) => {
			for (let step = history; step && step !== parent?.history; step = step.prior) {
				let slots = following.get(step.write);
				if (!slots) following.set(step.write, slots = new Set());
				for (const read of observed) slots.add(read);
			}
		};
		this.#cleanup = {
			scope, after,
			observe: slot => {
				const history = this.#branch?.history;
				if (!history || history === parent?.history) return slot.collectSources(reads);
				const observed: MutableReads = new Set();
				slot.collectSources(observed);
				for (const read of observed) reads.add(read);
				after(history, observed);
			},
		};
		this.#branch = this.beginBranch(scope, undefined, 'cleanup');
		const result = this.checkExpression(expression, scope);
		this.#cleanup = previous;
		const body = this.endBranch(parent)!;

		const earlier: MutableReads = body.deferred ?? new Set();
		owner.deferred = earlier;
		owner.cleanups = body.cleanups;
		// The cleanup stack runs in reverse registration order. Keep the
		// writes within one expression in their original order.
		for (let i = body.writes.length - 1; i >= 0; i--) {
			const write = body.writes[i]!;
			const affected = new Set(earlier);
			for (const read of following.get(write) ?? []) affected.add(read);
			(owner.cleanups ??= []).push({ write, earlier: affected });
		}
		for (const read of reads) earlier.add(read);
		return result;
	}

	private checkStatement(statement: A.Statement, scope: Scope): void {
		switch (statement.kind) {
			case 'LetStatement': {
				const annotated = statement.annotation === undefined ? undefined : this.resolveTypeReference(statement.annotation);
				const stored = this.pendingValue();
				const valueType = this.checkExpression(statement.value, scope, annotated, stored);
				const expected = annotated ?? valueType;
				if (!this.isAssignable(valueType, expected)) this.typeMismatch(valueType, expected, statement.value.span);
				const symbol = this.#factory.create(statement.name, 'variable', expected, statement.span, { mutable: statement.mutable, declaration: statement });
				if (!scope.define(symbol)) this.diagnostics.error('L1007', `Local name ${statement.name} shadows an existing name`, statement.span);
				else {
					statement.symbolId = symbol.id; statement.inferredTypeId = expected; this.#symbols.set(symbol.id, symbol);
					if (stored?.size) this.#storedLambdas.set(symbol.id, stored);
					if (stored && !symbol.mutable) this.#origins.alias(symbol.id, statement.value);
					if (symbol.mutable) {
						this.#mutableActivationRegions.set(symbol.id, this.#repetitionRegions);
						// The initializer can already read other storage. Creating its
						// slot only inside a later arm would copy that arm's refinements.
						const owner = this.#currentFunction;
						if (owner?.typeParameters.size && this.#types.hasMutableCapture(expected)) this.captureBinding(symbol, owner);
					}
				}
				break;
			}
			case 'ReturnStatement': {
				if (this.#currentFunction?.declaration.kind === 'ComponentDeclaration') {
					if (statement.value?.kind === 'ViewExpression') this.checkViewExpression(statement.value, scope);
					else {
						if (statement.value !== undefined) this.checkExpression(statement.value, scope);
						this.diagnostics.error('L4303', 'Component returns must directly return view', statement.span);
					}
					break;
				}
				const typeId = statement.value === undefined ? this.arena.unit : this.checkExpression(statement.value, scope, this.#currentFunction?.returnType, this.returnedCallbacks());
				this.recordReplacements();
				this.recordReturn(typeId);
				this.#currentFunction?.returnTypes.push(typeId);
				if (this.#currentFunction?.returnType !== undefined && !this.isAssignable(typeId, this.#currentFunction.returnType)) this.typeMismatch(typeId, this.#currentFunction.returnType, statement.span);
				break;
			}
			case 'IfStatement': {
				const writes = this.checkCondition(statement.condition, scope);
				const known = this.#currentFunction?.typeParameters.size ? this.knownBoolean(statement.condition) : undefined;
				const thenBranch = this.checkConditionalBranch(statement.thenBlock, scope, known === false, writes?.yes);
				const elseBranch = statement.elseBranch || writes?.no.length
					? this.checkConditionalBranch(statement.elseBranch, scope, known === true, writes?.no) : undefined;
				if (this.joinConditional(known, thenBranch, elseBranch)) this.recordReturn();
				break;
			}
			case 'ForStatement': {
				const pending = this.pendingValue();
				const iterableType = this.arena.get(this.checkExpression(statement.iterable, scope, undefined, pending));
				let itemType = this.arena.error;
				if (iterableType.kind === 'list' || iterableType.kind === 'set') itemType = iterableType.element;
				else if (iterableType.kind === 'map') itemType = this.arena.tuple([iterableType.key, iterableType.value]);
				else if (iterableType.kind === 'primitive' && iterableType.name === 'String') itemType = this.arena.string;
				else this.diagnostics.error('L2004', 'for requires an iterable List, Set, Map, or String value', statement.iterable.span);
				const child = new Scope(scope); const symbol = this.#factory.create(statement.name, 'variable', itemType, statement.span, { declaration: statement });
				if (!child.define(symbol)) this.diagnostics.error('L1008', `Loop variable ${statement.name} shadows an existing name`, statement.span); else {
					statement.symbolId = symbol.id;
					this.#symbols.set(symbol.id, symbol);
					if (pending?.size) this.#storedLambdas.set(symbol.id, pending.elements());
				}
				this.checkLoop(statement, scope, child);
				break;
			}
			case 'WhileStatement': {
				this.checkLoop(statement, scope);
				break;
			}
			case 'BreakStatement': case 'ContinueStatement':
				if (this.#branch && this.#branch.owner === this.#currentFunction && this.#branch.loopDepth === this.#loopDepth) {
					this.#branch.terminates = true;
					this.#branch.jumpWrites ??= [];
					if (statement.kind === 'ContinueStatement') this.#branch.continues = true;
					else this.recordBreak();
				}
				if (this.#loopDepth === 0) {
					if (statement.kind === 'BreakStatement') this.diagnostics.error('L2095', 'break can be used only inside a loop', statement.span);
					else this.diagnostics.error('L2096', 'continue can be used only inside a loop', statement.span);
				}
				break;
			case 'AssignmentStatement': {
				if (statement.invalidTarget !== undefined) {
					this.checkExpression(statement.invalidTarget, scope);
					this.checkExpression(statement.value, scope);
					this.diagnostics.error('L2118', 'Invalid assignment target; expected a mutable name, member, or index target', statement.span);
					break;
				}
				const target = scope.lookup(statement.name);
				if (target === undefined) this.diagnostics.error('L1009', `Unknown name ${statement.name}`, statement.span);
				else if (!target.mutable) this.diagnostics.error('L2010', `Cannot assign to immutable name ${statement.name}`, statement.span);
				else {
					statement.targetSymbolId = target.id;
					// A prior capture or another iteration can observe a
					// replacement without a further reference in this scope.
					const owner = this.#currentFunction;
					const shared = this.#capturedMutable.has(target.id) || this.#loopScope?.lookup(target.name) === target
						|| (owner?.declaration.kind === 'LambdaExpression' && owner.scope.parent?.lookup(target.name) === target);
					const pending = shared ? undefined : this.pendingValue();
					const valueType = this.checkExpression(statement.value, scope, target.typeId, pending);
					if (this.containsOpenEffect(valueType)) this.diagnostics.error('L2113', 'uses * callbacks are non-escaping and cannot be assigned', statement.span);
					if (!this.isAssignable(valueType, target.typeId)) this.typeMismatch(valueType, target.typeId, statement.value.span);
					else {
						this.applyWrite({ target, value: valueType, span: statement.value.span, ...(pending?.size ? { pending } : {}) }, true);
						this.markReplacement(target);
					}
				}
				break;
			}
			case 'MemberAssignmentStatement': {
				const targetTypeId = this.checkExpression(statement.target, scope);
				const targetType = this.arena.get(targetTypeId);
				if (targetType.kind !== 'foreign') {
					this.checkExpression(statement.value, scope);
					this.diagnostics.error('L2119', 'Member assignment requires a proven writable facet', statement.span);
					break;
				}
				this.requireEffects(['JavaScript'], statement.span);
				const prepared = this.prepareInteropValue(statement.value, scope);
				const provider = this.currentInteropProvider(targetType.snapshot);
				let resolution: import('../interop/types.js').ForeignWriteResolution | undefined;
				if (provider !== undefined && prepared.argument.kind !== 'unknown' && provider.resolveWriteUsage !== undefined) {
					try { resolution = provider.resolveWriteUsage(targetType.ref, { kind: 'property', property: statement.field, value: prepared.argument }); } catch { resolution = undefined; }
				}
				const objectEvidence = provider === undefined ? undefined : this.validateWriteEvidence(resolution, prepared, provider);
				if (objectEvidence === undefined) {
					this.diagnostics.error('L2119', 'Member assignment requires a proven writable facet', statement.span);
					break;
				}
				if (objectEvidence !== null) this.commitContextualObjects([objectEvidence]);
				statement.foreignWrite = true;
				this.#interopUsages.push({ kind: 'write-property', nodeId: statement.id, span: statement.span, foreignType: targetType.snapshot, property: statement.field });
				break;
			}
			case 'IndexAssignmentStatement': {
				const targetTypeId = this.checkExpression(statement.target, scope);
				const indexTypeId = this.checkExpression(statement.index, scope);
				const targetType = this.arena.get(targetTypeId);
				if (targetType.kind !== 'foreign') {
					this.checkExpression(statement.value, scope);
					this.diagnostics.error('L2120', 'Index assignment requires a proven writable facet', statement.span);
					break;
				}
				this.requireEffects(['JavaScript'], statement.span);
				const provider = this.currentInteropProvider(targetType.snapshot);
				const index = this.interopArgumentType(indexTypeId, statement.index, statement.index.span);
				const prepared = this.prepareInteropValue(statement.value, scope);
				let resolution: import('../interop/types.js').ForeignWriteResolution | undefined;
				if (provider !== undefined && index.kind !== 'unknown' && prepared.argument.kind !== 'unknown' && provider.resolveWriteUsage !== undefined) {
					try { resolution = provider.resolveWriteUsage(targetType.ref, { kind: 'index', index, value: prepared.argument }); } catch { resolution = undefined; }
				}
				const objectEvidence = provider === undefined ? undefined : this.validateWriteEvidence(resolution, prepared, provider);
				if (objectEvidence === undefined) {
					this.diagnostics.error('L2120', 'Index assignment requires a proven writable facet', statement.span);
					break;
				}
				if (objectEvidence !== null) this.commitContextualObjects([objectEvidence]);
				statement.foreignWrite = true;
				this.#interopUsages.push({ kind: 'write-index', nodeId: statement.id, span: statement.span, foreignType: targetType.snapshot });
				break;
			}
			case 'DeferStatement': {
				if (this.#currentFunction === undefined) this.diagnostics.error('L2070', 'defer can be used only inside a function or test', statement.span);
				const deferredType = this.checkCleanup(statement.expression, scope);
				if (!this.arena.equals(deferredType, this.arena.unit) && !this.arena.equals(deferredType, this.arena.never)) this.diagnostics.error('L2071', `defer expression must produce Unit, received ${this.arena.display(deferredType)}`, statement.expression.span);
				break;
			}
			case 'DiscardStatement': case 'ExpressionStatement': {
				// Dropping a function value neither calls it nor lets it escape.
				const result = this.checkExpression(statement.expression, scope, undefined, this.pendingValue());
				if (this.arena.equals(result, this.arena.never)) this.recordReturn();
				if (statement.kind === 'ExpressionStatement' && this.isMustUse(result)) this.diagnostics.error('L2097', `Value of type ${this.arena.display(result)} must be used; bind it, return it, await it, handle it, or write discard`, statement.span);
				break;
			}
		}
	}

	private checkExpression(expression: A.Expression, scope: Scope, expected?: TypeId, stored?: PendingLambdas, awaited = false, outcomes?: ConditionWrites): TypeId {
		let typeId: TypeId;
		switch (expression.kind) {
			case 'LiteralExpression': typeId = this.literalType(expression); break;
			case 'IdentifierExpression': {
				const symbol = scope.lookup(expression.name);
				if (symbol && this.#currentFunction?.typeParameters.size) this.#origins.identifier(expression, symbol);
				if (expression.name === 'None' && expected !== undefined && this.arena.get(expected).kind === 'option') { expression.inferredTypeId = expected; return expected; }
				if (symbol === undefined) { this.diagnostics.error('L1010', `Unknown name ${expression.name}`, expression.span); typeId = this.arena.error; }
				else {
					expression.symbolId = symbol.id;
					if (symbol.kind === 'component') {
						this.diagnostics.error('L4305', `Component ${expression.name} cannot be used as an ordinary Virune value; use it as a View tag`, expression.span);
						typeId = this.arena.error;
						break;
					}
					// Reading a stored lambda can invoke it or let another caller
					// retain it. Replay on every path, including uses in sibling arms.
					this.usePending(this.#storedLambdas.get(symbol.id), expression, stored);
					typeId = symbol.typeId;
					const context = this.#currentFunction;
					if (symbol.mutable && context?.typeParameters.size && (this.#loopScope?.lookup(symbol.name) === symbol
						|| this.#cleanup?.scope.lookup(symbol.name) === symbol
						|| (context.declaration.kind === 'LambdaExpression' && context.scope.parent?.lookup(symbol.name) === symbol))) {
						// A closure or a later iteration can see a subsequent assignment.
						// A direct copy outside that scope keeps the original value.
						typeId = this.captureBinding(symbol, context);
					}
					if (symbol.typeOnly) this.diagnostics.error('L1012', `Type-only import ${expression.name} cannot be used as a value`, expression.span);
					if (this.#currentFunction?.declaration.kind === 'LambdaExpression' && this.containsOpenEffect(symbol.typeId) && symbol.declaration !== this.#currentFunction.declaration) this.diagnostics.error('L2113', 'uses * callbacks are non-escaping and cannot be captured by lambdas', expression.span);
					if (expected !== undefined && symbol.kind === 'variant') { const substitutions = new Map<string, TypeId>(); this.unify(typeId, expected, substitutions); typeId = this.substitute(typeId, substitutions); }
				}
				break;
			}
			case 'WildcardExpression': this.diagnostics.error('L2011', 'Wildcard can only be used in patterns or pipeline placeholders', expression.span); typeId = this.arena.error; break;
			case 'CallExpression': case 'PipelineExpression': typeId = this.checkCall(expression, scope, expected, awaited, stored); break;
			case 'FieldExpression': typeId = this.checkField(expression, scope, stored); break;
			case 'IndexExpression': typeId = this.checkForeignIndex(expression, scope); break;
			case 'BinaryExpression': typeId = this.checkBinary(expression, scope, outcomes); break;
			case 'UnaryExpression': typeId = this.checkUnary(expression, scope, outcomes); break;
			case 'TryExpression': typeId = this.checkTry(expression, scope, stored); break;
			case 'AwaitExpression': typeId = this.checkAwait(expression, scope, stored); break;
			case 'RecordExpression': typeId = this.checkRecord(expression, scope, expected, stored); break;
			case 'RecordUpdateExpression': typeId = this.checkRecordUpdate(expression, scope, stored); break;
			case 'ContextualAggregateExpression': typeId = this.checkContextualAggregate(expression, scope, expected); break;
			case 'ListExpression':
				typeId = this.checkList(expression, scope, expected, stored);
				if (stored) this.#origins.list(expression);
				break;
			case 'TupleExpression':
				typeId = this.arena.tuple(expression.items.map((item, i) => this.checkStoredMember(item, scope, undefined, stored, i)));
				if (stored) this.#origins.tuple(expression);
				break;
			case 'ConditionalExpression': {
				const writes = this.checkCondition(expression.condition, scope);
				const known = this.knownBoolean(expression.condition);
				const arm = (item: A.Expression, skipped: boolean, incoming?: BindingWrite[]) => this.checkArm(scope, skipped, () => {
					if (incoming && !skipped) for (const write of incoming) this.refineBinding(write);
					if (outcomes && !skipped) return this.checkOutcome(item, scope, expected, outcomes);
					return this.checkExpression(item, scope, expected, skipped ? this.pendingValue() : stored, awaited);
				});
				const left = arm(expression.thenExpression, known === false, writes?.yes);
				const right = arm(expression.elseExpression, known === true, writes?.no);
				if (!outcomes) this.joinConditional(known, left.branch, right.branch);
				if (stored) this.#origins.select(expression, known === false ? [expression.elseExpression]
					: known === true ? [expression.thenExpression] : [expression.thenExpression, expression.elseExpression]);
				typeId = this.commonType([left.value, right.value], expression.span);
				if (typeId === this.arena.bool) {
					const yes = this.knownBoolean(expression.thenExpression);
					const no = this.knownBoolean(expression.elseExpression);
					const value = known === false ? no : yes;
					if (value !== undefined && (known !== undefined || yes === no)) this.#logicalResults.set(expression, value);
				}
				break;
			}
			case 'MatchExpression': typeId = this.checkMatch(expression, scope, expected, stored, awaited, outcomes); break;
			case 'LambdaExpression': {
				const callback = stored && this.pendingLambda(expression.id);
				typeId = this.checkLambda(expression, scope, expected, undefined, callback);
				if (callback && (callback.writes.length || callback.reads.size || callback.result.size || callback.replaced?.size)) stored!.add(callback);
				break;
			}
			case 'ParallelExpression': typeId = this.checkParallel(expression, scope, stored); break;
			case 'ViewExpression': this.diagnostics.error('L4300', 'view is compiler-controlled and can be used only as a direct component return', expression.span); typeId = this.arena.error; break;
		}
		typeId = this.applyExpectedForeignBridge(expression, typeId, expected);
		expression.inferredTypeId = typeId; return typeId;
	}

	private checkViewExpression(expression: A.ViewExpression, scope: Scope): void {
		this.checkViewBlock(expression.body, scope);
	}

	private checkViewBlock(block: A.ViewBlock, scope: Scope, insideRepetition = false): void {
		for (const child of block.children) {
			switch (child.kind) {
				case 'ViewTextChild': break;
				case 'ViewExpressionChild': this.checkExpression(child.expression, scope); break;
				case 'ViewChildrenSlot':
					if (insideRepetition) {
						this.diagnostics.error('L4311', 'children cannot appear inside View repetition', child.span);
						break;
					}
					this.#currentComponentChildrenSlots++;
					if (this.#currentComponentChildrenSlots > 1) this.diagnostics.error('L4306', 'A component may contain at most one children slot', child.span);
					break;
				case 'ViewElement': {
					const root = child.tag[0];
					const native = child.tag.length === 1 && root !== undefined && this.globalScope.lookup(root)?.kind === 'component';
					const viewCallbackIndexes: number[] = [];
					for (let propertyIndex = 0; propertyIndex < child.properties.length; propertyIndex += 1) {
						const property = child.properties[propertyIndex]!;
						if (!native && this.isFrontendViewCallback(property.value)) {
							viewCallbackIndexes.push(propertyIndex);
							continue;
						}
						const typeId = this.checkExpression(property.value, scope);
						if (native) continue;
						const boundary = this.nativeCallableBoundary(typeId, property.value, true);
						if (boundary === undefined || boundary.version !== 'virune-callable-shim/v1' || boundary.parameters.includes('Int')) continue;
						this.requireEffects(boundary.effects, property.value.span);
						this.#frontendCallableProjections.push({ viewElementNodeId: child.id, propertyIndex, property: property.name, descriptor: boundary });
					}
					for (const propertyIndex of viewCallbackIndexes) this.checkFrontendViewCallback(child, propertyIndex, scope);
					if (child.children !== undefined) this.checkViewBlock(child.children, scope, insideRepetition);
					break;
				}
				case 'ViewConditional':
					this.requireBool(this.checkExpression(child.condition, scope, this.arena.bool), child.condition.span);
					this.checkViewBlock(child.thenBlock, scope, insideRepetition);
					if (child.elseBranch?.kind === 'ViewBlock') this.checkViewBlock(child.elseBranch, scope, insideRepetition);
					else if (child.elseBranch !== undefined) this.checkViewConditional(child.elseBranch, scope, insideRepetition);
					break;
				case 'ViewRepetition': this.checkViewRepetition(child, scope); break;
			}
		}
	}

	private isFrontendViewCallback(expression: A.Expression): expression is A.LambdaExpression {
		return expression.kind === 'LambdaExpression' && expression.expressionBody && expression.body.kind === 'ViewExpression';
	}

	private frontendExternalViewTag(tag: readonly string[]): { readonly ref: import('../interop/types.js').ForeignTypeRef; readonly provider: JsInteropProvider } | undefined {
		const root = tag[0];
		if (root === undefined) return undefined;
		const symbol = this.globalScope.lookup(root);
		if (symbol === undefined) return undefined;
		let type = this.arena.get(symbol.typeId);
		if (type.kind !== 'foreign') return undefined;
		const provider = this.currentInteropProvider(type.snapshot);
		if (provider === undefined) return undefined;
		let snapshot = type.snapshot;
		for (const property of tag.slice(1)) {
			let next: ForeignTypeSnapshot | undefined;
			try { next = provider.getProperty(snapshot.ref, property); } catch { next = undefined; }
			if (!this.isCurrentForeignSnapshot(next, provider, false)) return undefined;
			snapshot = next;
			type = this.arena.get(this.arena.foreign(snapshot));
		}
		return { ref: snapshot.ref, provider };
	}

	private frontendJsxPropertyArgument(element: A.ViewElement, propertyIndex: number): InteropArgumentType | undefined {
		const property = element.properties[propertyIndex];
		if (property === undefined) return undefined;
		if (this.isFrontendViewCallback(property.value)) {
			return { kind: 'contextual-callable', parameterCount: property.value.parameters.length, async: property.value.async };
		}
		const projection = this.#frontendCallableProjections.find(item => item.viewElementNodeId === element.id && item.propertyIndex === propertyIndex && item.property === property.name);
		if (projection?.descriptor !== undefined) {
			return {
				kind: 'native-callable',
				callable: {
					parameters: projection.descriptor.parameters,
					result: projection.descriptor.result,
					async: projection.descriptor.async,
				},
			};
		}
		const typeId = property.value.inferredTypeId;
		if (typeId === undefined) return undefined;
		const type = this.arena.get(typeId);
		if (type.kind === 'foreign') {
			const provider = this.currentInteropProvider(type.snapshot);
			return provider !== undefined && this.isCurrentForeignSnapshot(type.snapshot, provider, false)
				? { kind: 'foreign', type: type.ref }
				: undefined;
		}
		if (type.kind !== 'primitive' || !['Bool', 'Int', 'Float', 'BigInt', 'String', 'Unit'].includes(type.name)) return undefined;
		const primitive = type.name as NativeCallablePrimitiveKind;
		const literal = this.interopLiteralValue(property.value);
		return literal === undefined ? { kind: 'native-primitive', primitive } : { kind: 'native-primitive', primitive, literal };
	}

	private checkFrontendViewCallback(element: A.ViewElement, propertyIndex: number, scope: Scope): void {
		const property = element.properties[propertyIndex];
		if (property === undefined || !this.isFrontendViewCallback(property.value)) return;
		const lambda = property.value;
		const root = element.tag[0];
		const rootSymbol = root === undefined ? undefined : this.globalScope.lookup(root);
		const rootType = rootSymbol === undefined ? undefined : this.arena.get(rootSymbol.typeId);
		if (rootType?.kind !== 'foreign') {
			this.checkExpression(lambda, scope);
			return;
		}
		if (lambda.async) {
			this.diagnostics.error('L4300', 'View-producing External JSX callbacks must be synchronous', lambda.span);
			return;
		}
		if (lambda.parameters.some(parameter => parameter.annotation !== undefined)) {
			this.diagnostics.error('L4300', 'View-producing External JSX callback parameters must use TypeScript contextual typing', lambda.span);
			return;
		}
		if (lambda.returnType !== undefined) {
			this.diagnostics.error('L4300', 'View-producing External JSX callbacks cannot declare a Virune return type', lambda.returnType.span);
			return;
		}
		const target = this.frontendExternalViewTag(element.tag);
		const resolver = target?.provider.resolveJsxCallbackUsage;
		if (target === undefined || resolver === undefined) {
			this.diagnostics.error('L4308', `Cannot resolve contextual View callback for External JSX property ${property.name}`, property.span);
			return;
		}
		const properties: import('../interop/types.js').InteropJsxPropertyUsage[] = [];
		for (let index = 0; index < element.properties.length; index += 1) {
			const item = element.properties[index]!;
			const value = this.frontendJsxPropertyArgument(element, index);
			if (value === undefined) {
				this.diagnostics.error('L4308', `Cannot prove sibling JSX property ${item.name} while resolving contextual View callback ${property.name}`, item.span);
				return;
			}
			properties.push({ property: item.name, value });
		}
		let resolution: import('../interop/types.js').ForeignJsxCallbackResolution | undefined;
		try {
			resolution = resolver.call(target.provider, target.ref, {
				properties: Object.freeze(properties),
				callbackIndex: propertyIndex,
				parameterCount: lambda.parameters.length,
				async: false,
			});
		} catch {
			resolution = undefined;
		}
		if (!isRecord(resolution) || !hasExactEnumerableKeys(resolution, ['parameters']) || !Array.isArray(resolution.parameters) || resolution.parameters.length !== lambda.parameters.length) {
			this.diagnostics.error('L4308', `Cannot prove contextual View callback parameters for External JSX property ${property.name}`, property.span);
			return;
		}
		const parameterTypes: TypeId[] = [];
		for (const parameter of resolution.parameters) {
			if (!this.isCurrentForeignSnapshot(parameter, target.provider, false) || parameter.category !== 'object') {
				this.diagnostics.error('L4308', `Contextual View callback property ${property.name} requires concrete External object parameter evidence`, property.span);
				return;
			}
			parameterTypes.push(this.arena.foreign(parameter));
		}
		this.checkFrontendViewLambda(lambda, scope, parameterTypes);
		const effects = Object.freeze([...new Set(lambda.effects)].sort(compareText));
		this.requireEffects(effects, lambda.span);
		this.#frontendCallableProjections.push({
			viewElementNodeId: element.id,
			propertyIndex,
			property: property.name,
			viewCallback: { parameterCount: lambda.parameters.length, effects },
		});
	}

	private checkFrontendViewLambda(expression: A.LambdaExpression, scope: Scope, contextualParameters: readonly TypeId[]): void {
		const child = new Scope(scope);
		expression.parameters.forEach((parameter, index) => {
			const typeId = contextualParameters[index] ?? this.arena.error;
			const symbol = this.#factory.create(parameter.name, 'parameter', typeId, parameter.span, { declaration: expression });
			if (!child.define(symbol)) this.diagnostics.error('L1012', `Lambda parameter ${parameter.name} shadows an existing name`, parameter.span);
			else {
				parameter.symbolId = symbol.id;
				this.#symbols.set(symbol.id, symbol);
			}
		});
		this.validateEffects(expression.effects, expression.span);
		const previous = this.#currentFunction;
		this.#currentFunction = {
			declaration: expression,
			scope: child,
			async: false,
			returnTypes: [],
			typeParameters: new Map(),
			effects: new Set(expression.effects),
		};
		this.checkViewExpression(expression.body as A.ViewExpression, child);
		this.#currentFunction = previous;
	}

	private checkViewConditional(conditional: A.ViewConditional, scope: Scope, insideRepetition = false): void {
		this.requireBool(this.checkExpression(conditional.condition, scope, this.arena.bool), conditional.condition.span);
		this.checkViewBlock(conditional.thenBlock, scope, insideRepetition);
		if (conditional.elseBranch?.kind === 'ViewBlock') this.checkViewBlock(conditional.elseBranch, scope, insideRepetition);
		else if (conditional.elseBranch !== undefined) this.checkViewConditional(conditional.elseBranch, scope, insideRepetition);
	}

	private checkViewRepetition(repetition: A.ViewRepetition, scope: Scope): void {
		delete repetition.checkedEvidence;
		const sourceTypeId = this.checkExpression(repetition.source, scope);
		const sourceType = this.arena.get(sourceTypeId);
		let sourceKind: A.ViewRepetitionEvidence['sourceKind'] | undefined;
		let itemType = this.arena.error;
		if (sourceType.kind === 'list') {
			sourceKind = 'native-list';
			itemType = sourceType.element;
		} else if (sourceType.kind === 'foreign' && sourceType.snapshot.category === 'array') {
			const provider = this.currentInteropProvider(sourceType.snapshot);
			let element: ForeignTypeSnapshot | undefined;
			if (provider?.resolveArrayElement !== undefined) {
				try { element = provider.resolveArrayElement(sourceType.ref); } catch { element = undefined; }
			}
			if (provider !== undefined && this.isCurrentForeignSnapshot(element, provider, false)) {
				this.requireEffects(['JavaScript'], repetition.span);
				sourceKind = 'external-array';
				itemType = this.arena.foreign(element);
			}
		}
		if (sourceKind === undefined) this.diagnostics.error('L4310', 'View repetition requires a native List or proven External Array source', repetition.source.span);

		const childScope = new Scope(scope);
		const item = this.#factory.create(repetition.itemName, 'variable', itemType, repetition.span, { declaration: repetition });
		let itemSymbolId: SymbolId | undefined;
		if (!childScope.define(item)) this.diagnostics.error('L1008', `View repetition item ${repetition.itemName} shadows an existing name`, repetition.span);
		else { itemSymbolId = item.id; this.#symbols.set(item.id, item); }
		let indexSymbolId: SymbolId | undefined;
		if (repetition.indexName !== undefined) {
			const index = this.#factory.create(repetition.indexName, 'variable', this.arena.int, repetition.span, { declaration: repetition });
			if (!childScope.define(index)) this.diagnostics.error('L1008', `View repetition index ${repetition.indexName} shadows an existing name`, repetition.span);
			else { indexSymbolId = index.id; this.#symbols.set(index.id, index); }
		}
		const identityTypeId = this.checkExpression(repetition.identity, childScope);
		const identityType = this.arena.get(identityTypeId);
		const identityValid = identityTypeId !== this.arena.error && identityType.kind === 'primitive' && (identityType.name === 'String' || identityType.name === 'Int');
		if (identityTypeId !== this.arena.error && !identityValid) this.diagnostics.error('L4312', `View repetition identity must be String or Int, received ${this.arena.display(identityTypeId)}`, repetition.identity.span);
		if (identityValid && sourceKind !== undefined && itemSymbolId !== undefined && (repetition.indexName === undefined || indexSymbolId !== undefined)) {
			repetition.checkedEvidence = { sourceKind, itemSymbolId, indexSymbolId };
		}
		this.checkViewBlock(repetition.body, childScope, true);
	}

	private checkContextualAggregate(expression: A.ContextualAggregateExpression, scope: Scope, expected: TypeId | undefined): TypeId {
		const prepared = this.prepareContextualObject(expression, scope);
		const expectedType = expected === undefined ? undefined : this.arena.get(expected);
		if (expected !== undefined && expectedType?.kind === 'foreign') {
			const provider = this.currentInteropProvider(expectedType.snapshot);
			let resolution: import('../interop/types.js').ForeignObjectResolution | undefined;
			if (provider?.resolveObjectUsage !== undefined) {
				try { resolution = provider.resolveObjectUsage(expectedType.ref, prepared.usage); } catch { resolution = undefined; }
			}
			const validated = provider === undefined ? undefined : this.validateContextualObjectEvidence(resolution, prepared, provider);
			if (validated !== undefined) {
				this.commitContextualObjects([validated]);
				return expected;
			}
		}
		this.diagnostics.error('L2122', 'Contextual aggregate requires a supported expected aggregate facet', expression.span);
		return this.arena.error;
	}

	private checkForeignIndex(expression: A.IndexExpression, scope: Scope): TypeId {
		const targetTypeId = this.checkExpression(expression.target, scope);
		const indexTypeId = this.checkExpression(expression.index, scope);
		const targetType = this.arena.get(targetTypeId);
		if (targetType.kind !== 'foreign') {
			this.diagnostics.error('L2121', 'Index access requires a proven index facet', expression.span);
			return this.arena.error;
		}
		this.requireEffects(['JavaScript'], expression.span);
		const provider = this.currentInteropProvider(targetType.snapshot);
		const index = this.interopArgumentType(indexTypeId, expression.index, expression.index.span);
		let resolution: import('../interop/types.js').ForeignIndexResolution | undefined;
		if (provider !== undefined && index.kind !== 'unknown' && provider.resolveIndexUsage !== undefined) {
			try { resolution = provider.resolveIndexUsage(targetType.ref, { index }); } catch { resolution = undefined; }
		}
		if (provider === undefined || !this.isCurrentForeignSnapshot(resolution?.result, provider, false)) {
			this.diagnostics.error('L2121', 'Index access requires a proven index facet', expression.span);
			return this.arena.error;
		}
		expression.foreignIndex = true;
		this.#interopUsages.push({ kind: 'index', nodeId: expression.id, span: expression.span, foreignType: resolution.result });
		return this.arena.foreign(resolution.result);
	}

	private checkForeignCall(expression: A.CallExpression, scope: Scope, callee: ForeignTypeSnapshot, site: A.CallExpression): TypeId {
		this.requireEffects(['JavaScript'], expression.span);
		if (expression.typeArguments.length > 0) this.diagnostics.error('L4203', 'Explicit Virune type arguments are not supported for JavaScript calls; use a TypeScript interop adapter', expression.span);
		let preparedArguments = expression.arguments.map((argument, index) => this.prepareForeignCallValue(argument, scope, index === expression.arguments.length - 1));
		let interopArguments = preparedArguments.map(argument => argument.argument);
		let callableBoundaries = preparedArguments.map(argument => argument.boundary);
		let target: InteropCallTarget = { kind: 'value' };
		if (expression.callee.kind === 'FieldExpression') {
			const receiverTypeId = expression.callee.target.inferredTypeId;
			const receiver = receiverTypeId === undefined ? undefined : this.arena.get(receiverTypeId);
			if (receiver?.kind === 'foreign') target = { kind: 'member', receiver: receiver.ref, property: expression.callee.field };
		} else if (expression.callee.kind === 'IndexExpression') {
			const receiverTypeId = expression.callee.target.inferredTypeId;
			const indexTypeId = expression.callee.index.inferredTypeId;
			const receiver = receiverTypeId === undefined ? undefined : this.arena.get(receiverTypeId);
			if (receiver?.kind === 'foreign' && indexTypeId !== undefined) {
				const index = this.interopArgumentType(indexTypeId, expression.callee.index, expression.callee.index.span);
				if (index.kind !== 'unknown') target = { kind: 'indexed-member', receiver: receiver.ref, index };
			}
		}
		const provider = this.currentInteropProvider(callee);
		if (provider === undefined) {
			this.diagnostics.error('L4204', `Cannot resolve JavaScript call for ${callee.display}; use a TypeScript interop adapter`, expression.span);
			return this.arena.error;
		}
		let usage: import('../interop/types.js').InteropCallUsage = { target, arguments: interopArguments };
		if (interopArguments.some(argument => this.interopArgumentHasContextualCallable(argument))) {
			if (provider.resolveCallUsage === undefined) {
				this.diagnostics.error('L4204', `Cannot contextually resolve JavaScript callback for ${callee.display}; use a TypeScript interop adapter`, expression.span);
				return this.arena.error;
			}
			let contextualResolution: import('../interop/types.js').ForeignCallResolution | undefined;
			try { contextualResolution = provider.resolveCallUsage(callee.ref, usage); } catch { contextualResolution = undefined; }
			if (contextualResolution === undefined || !this.isValidForeignInvocationResolution(contextualResolution, provider, target, false, true)) {
				this.diagnostics.error('L4204', `Cannot resolve contextual JavaScript callback for ${callee.display}; use a TypeScript interop adapter`, expression.span);
				return this.arena.error;
			}
			const contextualEvidence = this.validateContextualCallableArgumentEvidence(contextualResolution.contextualCallableArguments, interopArguments, provider);
			if (contextualEvidence === undefined) {
				this.diagnostics.error('L4204', `Cannot prove contextual JavaScript callback for ${callee.display}; use a TypeScript interop adapter`, expression.span);
				return this.arena.error;
			}
			const evidenceByIndex = new Map(contextualEvidence.map(evidence => [evidence.index, evidence]));
			const finalized: PreparedInteropValue[] = [];
			for (let index = 0; index < preparedArguments.length; index++) {
				const prepared = preparedArguments[index]!;
				if (prepared.argument.kind !== 'contextual-callable') { finalized.push(prepared); continue; }
				const argument = expression.arguments[index];
				const evidence = evidenceByIndex.get(index);
				if (argument?.kind !== 'LambdaExpression' || evidence === undefined) {
					this.diagnostics.error('L4204', `Cannot prove contextual JavaScript callback for ${callee.display}; use a TypeScript interop adapter`, expression.span);
					return this.arena.error;
				}
				const parameterTypes = evidence.target.parameters.map(parameter => this.contextualCallableTypeId(parameter, provider));
				if (parameterTypes.some(parameter => parameter === undefined)) {
					this.diagnostics.error('L4204', `Cannot safely project contextual JavaScript callback parameters for ${callee.display}`, argument.span);
					return this.arena.error;
				}
				const typeId = this.checkLambda(argument, scope, undefined, parameterTypes as TypeId[]);
				argument.inferredTypeId = typeId;
				const projection = this.externalInlineCallableProjection(typeId, argument);
				if (projection === undefined) {
					this.diagnostics.error('L4206', `Contextually typed native callback ${this.arena.display(typeId)} cannot cross the generated JavaScript callable boundary`, argument.span);
					return this.arena.error;
				}
				finalized.push({ expression: argument, argument: { kind: 'native-callable', callable: projection.callable }, boundary: projection.boundary, point: prepared.point });
			}
			const finalizedObjects = this.finalizeContextualObjectArguments(contextualResolution.objectArguments, finalized, provider, scope);
			if (finalizedObjects === undefined) {
				this.diagnostics.error('L4204', `Cannot prove contextual JavaScript object callback for ${callee.display}; use a TypeScript interop adapter`, expression.span);
				return this.arena.error;
			}
			preparedArguments = [...finalizedObjects];
			interopArguments = preparedArguments.map(argument => argument.argument);
			callableBoundaries = preparedArguments.map(argument => argument.boundary);
			usage = { target, arguments: interopArguments };
		}
		let resolution: import('../interop/types.js').ForeignCallResolution | undefined;
		let invocationKind: 'call' | 'construct' = 'call';
		const wholeUsageResolution = provider.resolveCallUsage !== undefined;
		try {
			resolution = wholeUsageResolution
				? provider.resolveCallUsage!(callee.ref, usage)
				: provider.resolveCall(callee.ref, interopArguments);
		} catch {
			this.diagnostics.error('L4204', `Cannot resolve JavaScript call for ${callee.display}; use a TypeScript interop adapter`, expression.span);
			return this.arena.error;
		}
		if (resolution !== undefined) {
			if (!this.isValidForeignInvocationResolution(resolution, provider, usage.target, false, wholeUsageResolution)) {
				this.diagnostics.error('L4204', `Cannot prove JavaScript call for ${callee.display}; use a TypeScript interop adapter`, expression.span);
				return this.arena.error;
			}
		} else if (provider.resolveConstructUsage !== undefined) {
			let constructResolution: import('../interop/types.js').ForeignCallResolution | undefined;
			try { constructResolution = provider.resolveConstructUsage(callee.ref, usage); } catch { constructResolution = undefined; }
			if (constructResolution !== undefined) {
				if (!this.isValidForeignInvocationResolution(constructResolution, provider, usage.target, true, true)) {
					this.diagnostics.error('L4204', `Cannot prove JavaScript construct for ${callee.display}; use a TypeScript interop adapter`, expression.span);
					return this.arena.error;
				}
				resolution = constructResolution;
				invocationKind = 'construct';
			}
		}
		if (resolution === undefined) {
			this.diagnostics.error('L4204', `Cannot resolve JavaScript call or construct for ${callee.display}; use a TypeScript interop adapter`, expression.span);
			return this.arena.error;
		}
		if (invocationKind === 'construct' && expression.arguments.some((argument, index) => argument.kind === 'LambdaExpression' && argument.parameters.length === 0 && callableBoundaries[index]?.version === 'virune-callable-shim/v1')) {
			this.diagnostics.error('L4204', `Zero-argument inline generated callbacks are not supported for JavaScript construct ${callee.display}; use a TypeScript interop adapter`, expression.span);
			return this.arena.error;
		}
		if (resolution.contextualCallableArguments !== undefined && resolution.contextualCallableArguments.length !== 0) {
			this.diagnostics.error('L4204', `Final JavaScript call retained provisional callback evidence for ${callee.display}`, expression.span);
			return this.arena.error;
		}
		const callableEvidence = this.validateCallableArgumentEvidence(resolution.callableArguments, interopArguments, callableBoundaries, provider);
		const objectEvidence = this.validateObjectArgumentEvidence(resolution.objectArguments, preparedArguments, provider);
		if (callableEvidence === undefined || objectEvidence === undefined) {
			this.diagnostics.error('L4204', `Cannot prove generated boundary for JavaScript ${invocationKind} ${callee.display}; use a TypeScript interop adapter`, expression.span);
			return this.arena.error;
		}
		const pendingObjects = this.commitContextualObjects(objectEvidence);
		const minimum = resolution.minimumArgumentCount ?? Math.max(0, resolution.parameterCount - resolution.optionalParameterCount);
		if (expression.arguments.length < minimum || (!resolution.rest && expression.arguments.length > resolution.parameterCount)) this.diagnostics.error('L4205', `JavaScript ${invocationKind} expects ${minimum}${resolution.rest ? '+' : `..${resolution.parameterCount}`} arguments, received ${expression.arguments.length}`, expression.span);
		for (const evidence of callableEvidence) {
			const argument = expression.arguments.at(evidence.index);
			const prepared = preparedArguments.at(evidence.index);
			const boundary = callableBoundaries.at(evidence.index);
			if (argument === undefined || prepared === undefined || boundary === undefined) {
				this.diagnostics.error('L4204', `Cannot prove generated callback boundary for JavaScript ${invocationKind} ${callee.display}; use a TypeScript interop adapter`, expression.span);
				return this.arena.error;
			}
			this.requireEffects(boundary.effects, argument.span);
			if (boundary.version === 'virune-callable-shim/v3') this.requireEffects(boundary.result.effects, argument.span);
			this.#callableProjections.push({
				callNodeId: expression.id,
				argumentIndex: evidence.index,
				nodeId: argument.id,
				span: argument.span,
				beforeUsageIndex: this.adjustedUsageIndex(prepared.point, pendingObjects),
				descriptor: boundary,
			});
		}
		// Preserve the proof on the original syntax, including an explicit pipeline target.
		if (invocationKind === 'call') site.foreignCall = true;
		else site.foreignConstruct = true;
		this.#interopUsages.push({ kind: invocationKind, nodeId: expression.id, span: expression.span, foreignType: resolution.result, receiverMode: invocationKind === 'call' ? resolution.receiverMode : 'none', ...(invocationKind === 'call' ? { mayReject: resolution.mayReject } : {}) });
		return this.arena.foreign(resolution.result);
	}

	private semanticPoint(): SemanticPoint {
		return { usageIndex: this.#interopUsages.length, order: this.#semanticOrder++ };
	}

	private interopArgumentHasContextualCallable(argument: InteropArgumentType): boolean {
		return argument.kind === 'contextual-callable'
			|| argument.kind === 'contextual-object' && argument.object.entries.some(entry => this.interopArgumentHasContextualCallable(entry.value));
	}

	private prepareForeignCallValue(expression: A.Expression, scope: Scope, allowContextual: boolean): PreparedInteropValue {
		if (allowContextual && expression.kind === 'LambdaExpression' && expression.parameters.length > 0 && expression.parameters.every(parameter => parameter.annotation === undefined)) {
			return { expression, argument: { kind: 'contextual-callable', parameterCount: expression.parameters.length, async: expression.async }, point: this.semanticPoint() };
		}
		return this.prepareInteropValue(expression, scope, true);
	}

	private prepareInteropValue(expression: A.Expression, scope: Scope, allowInlineZeroArgument = false): PreparedInteropValue {
		if (expression.kind === 'ContextualAggregateExpression') {
			const object = this.prepareContextualObject(expression, scope);
			return { expression, argument: { kind: 'contextual-object', object: object.usage }, object, point: this.semanticPoint() };
		}
		const typeId = this.checkExpression(expression, scope);
		const boundary = this.nativeCallableBoundary(typeId, expression, allowInlineZeroArgument);
		const callable: import('../interop/types.js').NativeCallableTypeTemplate | undefined = boundary === undefined
			? undefined
			: boundary.version === 'virune-callable-shim/v3'
				? { parameters: boundary.parameters, result: { kind: 'callable', callable: { parameters: boundary.result.parameters, result: boundary.result.result, async: false } }, async: false }
				: { parameters: boundary.parameters, result: boundary.result, async: boundary.async };
		const argument: InteropArgumentType = callable === undefined
			? this.interopArgumentType(typeId, expression, expression.span)
			: { kind: 'native-callable', callable };
		return { expression, argument, ...(boundary === undefined ? {} : { boundary }), point: this.semanticPoint() };
	}

	private prepareContextualObjectValue(expression: A.Expression, scope: Scope): PreparedInteropValue {
		if (expression.kind === 'LambdaExpression' && expression.parameters.length > 0 && expression.parameters.every(parameter => parameter.annotation === undefined)) {
			return { expression, argument: { kind: 'contextual-callable', parameterCount: expression.parameters.length, async: expression.async }, point: this.semanticPoint() };
		}
		return this.prepareInteropValue(expression, scope);
	}

	private prepareContextualObject(expression: A.ContextualAggregateExpression, scope: Scope): PreparedContextualObject {
		const supplied = new Set<string>();
		const entries: PreparedInteropValue[] = [];
		for (const entry of expression.entries) {
			if (supplied.has(entry.name)) this.diagnostics.error('L2025', `Duplicate contextual aggregate field ${entry.name}`, entry.span);
			supplied.add(entry.name);
			entries.push(this.prepareContextualObjectValue(entry.value, scope));
		}
		return {
			expression,
			entries,
			usage: { entries: expression.entries.map((entry, index) => ({ property: entry.name, value: entries[index]!.argument })) },
			point: this.semanticPoint(),
		};
	}

	private finalizeContextualObjectArguments(
		raw: unknown,
		preparedArguments: readonly PreparedInteropValue[],
		provider: JsInteropProvider,
		scope: Scope,
	): readonly PreparedInteropValue[] | undefined {
		const expected = preparedArguments.flatMap((argument, index) => argument.object === undefined ? [] : [{ index, object: argument.object }]);
		if (expected.length === 0) return raw === undefined || Array.isArray(raw) && raw.length === 0 ? Object.freeze([...preparedArguments]) : undefined;
		if (!Array.isArray(raw) || raw.length !== expected.length) return undefined;
		const finalized = [...preparedArguments];
		for (let position = 0; position < expected.length; position++) {
			const item = raw[position];
			const expectedItem = expected[position]!;
			if (!isRecord(item) || !hasExactEnumerableKeys(item, ['index', 'object']) || item.index !== expectedItem.index) return undefined;
			const object = this.finalizeContextualObjectCallbacks(item.object, expectedItem.object, provider, scope);
			const prepared = finalized[expectedItem.index];
			if (object === undefined || prepared?.object === undefined) return undefined;
			finalized[expectedItem.index] = { ...prepared, argument: { kind: 'contextual-object', object: object.usage }, object };
		}
		return Object.freeze(finalized);
	}

	private finalizeContextualObjectCallbacks(
		raw: unknown,
		prepared: PreparedContextualObject,
		provider: JsInteropProvider,
		scope: Scope,
	): PreparedContextualObject | undefined {
		if (!isRecord(raw) || !hasExactEnumerableKeys(raw, ['entries', 'result']) || !Array.isArray(raw.entries)) return undefined;
		if (!this.isCurrentForeignSnapshot(raw.result, provider, false) || raw.entries.length !== prepared.entries.length) return undefined;
		const finalized: PreparedInteropValue[] = [];
		for (let index = 0; index < prepared.entries.length; index++) {
			const entry = raw.entries[index];
			const preparedEntry = prepared.entries[index]!;
			const property = prepared.expression.entries[index]?.name;
			if (!isRecord(entry) || property === undefined || entry.index !== index || entry.property !== property) return undefined;
			if (preparedEntry.argument.kind === 'contextual-callable') {
				if (!hasExactEnumerableKeys(entry, ['callable', 'index', 'property'])) return undefined;
				const callable = entry.callable;
				if (!isRecord(callable) || !hasExactEnumerableKeys(callable, ['parameters', 'result']) || !Array.isArray(callable.parameters) || callable.parameters.length !== preparedEntry.argument.parameterCount) return undefined;
				if (!callable.parameters.every(parameter => typeof parameter !== 'string' && parameter.category === 'object' && this.isCurrentForeignSnapshot(parameter, provider, false))) return undefined;
				const contextualResult = canonicalContextualCallableResult(callable.result);
				if (contextualResult?.kind !== 'deferred' || preparedEntry.expression.kind !== 'LambdaExpression') return undefined;
				const parameterTypes = (callable.parameters as ForeignTypeSnapshot[]).map(parameter => this.contextualCallableTypeId(parameter, provider));
				if (parameterTypes.some(parameter => parameter === undefined)) return undefined;
				const typeId = this.checkLambda(preparedEntry.expression, scope, undefined, parameterTypes as TypeId[]);
				preparedEntry.expression.inferredTypeId = typeId;
				const projection = this.externalInlineCallableProjection(typeId, preparedEntry.expression);
				if (projection === undefined) return undefined;
				finalized.push({ expression: preparedEntry.expression, argument: { kind: 'native-callable', callable: projection.callable }, boundary: projection.boundary, point: preparedEntry.point });
			} else if (preparedEntry.object !== undefined) {
				if (!hasExactEnumerableKeys(entry, ['index', 'object', 'property'])) return undefined;
				const object = this.finalizeContextualObjectCallbacks(entry.object, preparedEntry.object, provider, scope);
				if (object === undefined) return undefined;
				finalized.push({ ...preparedEntry, argument: { kind: 'contextual-object', object: object.usage }, object });
			} else {
				const expectedKeys = preparedEntry.boundary === undefined ? ['index', 'property'] : ['callable', 'index', 'property'];
				if (!hasExactEnumerableKeys(entry, expectedKeys)) return undefined;
				finalized.push(preparedEntry);
			}
		}
		return {
			expression: prepared.expression,
			entries: Object.freeze(finalized),
			usage: { entries: prepared.expression.entries.map((entry, index) => ({ property: entry.name, value: finalized[index]!.argument })) },
			point: prepared.point,
		};
	}

	private validateObjectArgumentEvidence(
		raw: unknown,
		preparedArguments: readonly PreparedInteropValue[],
		provider: JsInteropProvider,
	): readonly ValidatedContextualObject[] | undefined {
		const expected = preparedArguments.flatMap((argument, index) => argument.object === undefined ? [] : [{ index, object: argument.object }]);
		if (expected.length === 0) return raw === undefined || Array.isArray(raw) && raw.length === 0 ? [] : undefined;
		if (!Array.isArray(raw) || raw.length !== expected.length) return undefined;
		const validated: ValidatedContextualObject[] = [];
		for (let position = 0; position < expected.length; position++) {
			const item = raw[position];
			const expectedItem = expected[position]!;
			if (!isRecord(item) || !hasExactEnumerableKeys(item, ['index', 'object']) || item.index !== expectedItem.index) return undefined;
			const object = this.validateContextualObjectEvidence(item.object, expectedItem.object, provider);
			if (object === undefined) return undefined;
			validated.push(object);
		}
		return Object.freeze(validated);
	}

	private validateContextualObjectEvidence(
		raw: unknown,
		prepared: PreparedContextualObject,
		provider: JsInteropProvider,
	): ValidatedContextualObject | undefined {
		if (!isRecord(raw) || !hasExactEnumerableKeys(raw, ['entries', 'result']) || !Array.isArray(raw.entries)) return undefined;
		const result = raw.result;
		if (!this.isCurrentForeignSnapshot(result, provider, false) || raw.entries.length !== prepared.entries.length) return undefined;
		const nested: (ValidatedContextualObject | undefined)[] = [];
		const entries: import('../interop/types.js').ForeignObjectEntryResolution[] = [];
		for (let index = 0; index < prepared.entries.length; index++) {
			const entry = raw.entries[index];
			const preparedEntry = prepared.entries[index]!;
			const property = prepared.expression.entries[index]?.name;
			if (!isRecord(entry) || property === undefined || entry.index !== index || entry.property !== property) return undefined;
			if (preparedEntry.boundary !== undefined) {
				if (!hasExactEnumerableKeys(entry, ['callable', 'index', 'property'])) return undefined;
				const callable = entry.callable;
				if (!isRecord(callable) || !hasExactEnumerableKeys(callable, ['parameters', 'result']) || !Array.isArray(callable.parameters)) return undefined;
				let parameters: readonly InteropCallableArgumentResolution['target']['parameters'][number][];
				if (preparedEntry.boundary.version === 'virune-callable-shim/v1' || preparedEntry.boundary.version === 'virune-callable-shim/v3') {
					const primitives: ContextualCallablePrimitiveKind[] = [];
					for (const parameter of callable.parameters) {
						if (!isContextualCallablePrimitive(parameter)) return undefined;
						primitives.push(parameter);
					}
					parameters = Object.freeze(primitives);
				} else {
					if (!callable.parameters.every(parameter => typeof parameter !== 'string' && parameter.category === 'object' && this.isCurrentForeignSnapshot(parameter, provider, false))) return undefined;
					parameters = Object.freeze(callable.parameters as ForeignTypeSnapshot[]);
				}
				const contextualResult = canonicalContextualCallableResult(callable.result);
				if (contextualResult === undefined || !this.callableBoundaryMatchesContext(preparedEntry.boundary, parameters, contextualResult)) return undefined;
				entries.push({ index, property, callable: Object.freeze({ parameters, result: contextualResult }) });
				nested.push(undefined);
			} else if (preparedEntry.object !== undefined) {
				if (!hasExactEnumerableKeys(entry, ['index', 'object', 'property'])) return undefined;
				const child = this.validateContextualObjectEvidence(entry.object, preparedEntry.object, provider);
				if (child === undefined) return undefined;
				entries.push({ index, property, object: child.resolution });
				nested.push(child);
			} else {
				if (!hasExactEnumerableKeys(entry, ['index', 'property'])) return undefined;
				entries.push({ index, property });
				nested.push(undefined);
			}
		}
		return { prepared, resolution: { result, entries: Object.freeze(entries) }, nested: Object.freeze(nested) };
	}

	private validateWriteEvidence(
		raw: unknown,
		prepared: PreparedInteropValue,
		provider: JsInteropProvider,
	): ValidatedContextualObject | null | undefined {
		if (!isRecord(raw) || raw.accepted !== true) return undefined;
		if (prepared.object === undefined) return hasExactEnumerableKeys(raw, ['accepted']) ? null : undefined;
		if (!hasExactEnumerableKeys(raw, ['accepted', 'objectValue'])) return undefined;
		return this.validateContextualObjectEvidence(raw.objectValue, prepared.object, provider);
	}

	private commitContextualObjects(validatedRoots: readonly ValidatedContextualObject[]): readonly PendingObjectUsage[] {
		const pendingObjects: PendingObjectUsage[] = [];
		const pendingProjections: { readonly prepared: PreparedInteropValue; readonly owner: PreparedContextualObject; readonly entryIndex: number; readonly property: string; readonly descriptor: NativeCallableBoundaryDescriptor }[] = [];
		const collect = (validated: ValidatedContextualObject): void => {
			for (let index = 0; index < validated.prepared.entries.length; index++) {
				const nested = validated.nested[index];
				if (nested !== undefined) collect(nested);
				const preparedEntry = validated.prepared.entries[index]!;
				const descriptor = preparedEntry.boundary;
				const property = validated.prepared.expression.entries[index]?.name;
				if (descriptor !== undefined && property !== undefined) pendingProjections.push({ prepared: preparedEntry, owner: validated.prepared, entryIndex: index, property, descriptor });
			}
			validated.prepared.expression.foreignObject = true;
			validated.prepared.expression.inferredTypeId = this.arena.foreign(validated.resolution.result);
			pendingObjects.push({ point: validated.prepared.point, usage: { kind: 'object', nodeId: validated.prepared.expression.id, span: validated.prepared.expression.span, foreignType: validated.resolution.result } });
		};
		for (const root of validatedRoots) collect(root);
		pendingObjects.sort((left, right) => compareSemanticPoint(left.point, right.point));
		let inserted = 0;
		for (const pending of pendingObjects) {
			this.#interopUsages.splice(pending.point.usageIndex + inserted, 0, pending.usage);
			inserted++;
		}
		for (const projection of pendingProjections) {
			this.requireEffects(projection.descriptor.effects, projection.prepared.expression.span);
			if (projection.descriptor.version === 'virune-callable-shim/v3') this.requireEffects(projection.descriptor.result.effects, projection.prepared.expression.span);
			this.#objectCallableProjections.push({
				objectNodeId: projection.owner.expression.id,
				entryIndex: projection.entryIndex,
				property: projection.property,
				beforeUsageIndex: this.adjustedUsageIndex(projection.prepared.point, pendingObjects),
				descriptor: projection.descriptor,
			});
		}
		return Object.freeze(pendingObjects);
	}

	private adjustedUsageIndex(point: SemanticPoint, pendingObjects: readonly PendingObjectUsage[]): number {
		let before = 0;
		for (const pending of pendingObjects) if (compareSemanticPoint(pending.point, point) < 0) before++;
		return point.usageIndex + before;
	}

	private currentInteropProvider(snapshot: ForeignTypeSnapshot): JsInteropProvider | undefined {
		const provider = this.#jsInteropProvider;
		if (provider === undefined || !isRecord(snapshot) || !isRecord(snapshot.ref)) return undefined;
		return snapshot.ref.providerId === provider.id && snapshot.ref.generation === provider.generation ? provider : undefined;
	}

	private isCurrentForeignSnapshot(snapshot: unknown, provider: JsInteropProvider, allowUnknown: boolean): snapshot is ForeignTypeSnapshot {
		if (!isRecord(snapshot) || !isRecord(snapshot.ref)) return false;
		if (snapshot.ref.providerId !== provider.id || snapshot.ref.generation !== provider.generation || typeof snapshot.ref.id !== 'string' || snapshot.ref.id.length === 0) return false;
		if (!Number.isSafeInteger(snapshot.ref.generation) || typeof snapshot.display !== 'string' || snapshot.display.length === 0) return false;
		const categories: readonly string[] = allowUnknown
			? ['primitive', 'literal', 'object', 'function', 'constructor', 'promise', 'array', 'tuple', 'union', 'unknown']
			: ['primitive', 'literal', 'object', 'function', 'constructor', 'promise', 'array', 'tuple', 'union'];
		if (typeof snapshot.category !== 'string' || !categories.includes(snapshot.category)) return false;
		const primitives: readonly string[] = ['boolean', 'string', 'number', 'bigint', 'void', 'undefined', 'null'];
		if (snapshot.primitive !== undefined && (typeof snapshot.primitive !== 'string' || !primitives.includes(snapshot.primitive))) return false;
		if (snapshot.category === 'primitive' && snapshot.primitive === undefined) return false;
		if (snapshot.primitive !== undefined && snapshot.category !== 'primitive' && snapshot.category !== 'literal') return false;
		if (snapshot.mustUse !== undefined && typeof snapshot.mustUse !== 'boolean') return false;
		if (snapshot.origin !== undefined) {
			if (!isRecord(snapshot.origin) || typeof snapshot.origin.moduleSpecifier !== 'string' || snapshot.origin.moduleSpecifier.length === 0) return false;
			for (const field of ['packageName', 'packageVersion', 'declarationPath', 'exportName']) {
				const value = snapshot.origin[field];
				if (value !== undefined && typeof value !== 'string') return false;
			}
		}
		if (snapshot.navigation !== undefined && (!isRecord(snapshot.navigation) || typeof snapshot.navigation.declarationPath !== 'string')) return false;
		try {
			if (provider.display(snapshot.ref as unknown as import('../interop/types.js').ForeignTypeRef) !== snapshot.display) return false;
		} catch {
			return false;
		}
		return true;
	}

	private isValidForeignInvocationResolution(
		resolution: import('../interop/types.js').ForeignCallResolution,
		provider: JsInteropProvider,
		target: InteropCallTarget,
		construct: boolean,
		wholeUsage: boolean,
	): boolean {
		if (!isRecord(resolution) || !this.isCurrentForeignSnapshot(resolution.result, provider, !construct)) return false;
		if (!Number.isSafeInteger(resolution.parameterCount) || resolution.parameterCount < 0) return false;
		if (!Number.isSafeInteger(resolution.optionalParameterCount) || resolution.optionalParameterCount < 0 || resolution.optionalParameterCount > resolution.parameterCount) return false;
		const arityLowerBound = Math.max(0, resolution.parameterCount - resolution.optionalParameterCount);
		if (resolution.minimumArgumentCount !== undefined && (
			!Number.isSafeInteger(resolution.minimumArgumentCount)
			|| resolution.minimumArgumentCount < arityLowerBound
			|| resolution.minimumArgumentCount > resolution.parameterCount
		)) return false;
		if (wholeUsage && resolution.minimumArgumentCount === undefined) return false;
		if (typeof resolution.rest !== 'boolean' || typeof resolution.mayReject !== 'boolean') return false;
		if (resolution.receiverMode !== 'none' && resolution.receiverMode !== 'preserve-this') return false;
		if (wholeUsage) {
			const expectedReceiverMode = construct || target.kind === 'value' ? 'none' : 'preserve-this';
			if (resolution.receiverMode !== expectedReceiverMode) return false;
		}
		return !construct || resolution.receiverMode === 'none';
	}

	private nativeCallableBoundary(typeId: TypeId, expression: A.Expression, allowInlineZeroArgument = false): Exclude<NativeCallableBoundaryDescriptor, { readonly version: 'virune-callable-shim/v2' }> | undefined {
		const type = this.arena.get(typeId);
		if (type.kind !== 'function' || type.typeParameters.length !== 0 || type.effects.some(effect => effect === '*' || !this.#effects.has(effect))) return undefined;
		if (expression.kind === 'LambdaExpression') {
			if (!allowInlineZeroArgument || expression.async || expression.parameters.length !== 0 || type.parameters.length !== 0) return undefined;
		} else {
			if (expression.kind !== 'IdentifierExpression' || expression.symbolId === undefined) return undefined;
			const symbol = this.#symbols.get(expression.symbolId);
			const declaration = symbol?.declaration;
			if (symbol?.kind !== 'function' || declaration?.kind !== 'FunctionDeclaration') return undefined;
			const functionDeclaration = declaration as A.FunctionDeclaration;
			if (functionDeclaration.typeParameters.length !== 0 || functionDeclaration.attributes.some(attribute => attribute.name === 'jsExport')) return undefined;
		}
		const parameters: NativeCallablePrimitiveKind[] = [];
		for (const parameter of type.parameters) {
			const primitive = this.nativeCallablePrimitive(parameter);
			if (primitive === undefined) return undefined;
			parameters.push(primitive);
		}
		const result = this.nativeCallablePrimitive(type.result);
		const effects = Object.freeze([...new Set(type.effects)].sort(compareText));
		if (result !== undefined) {
			return Object.freeze({
				version: 'virune-callable-shim/v1',
				parameters: Object.freeze(parameters),
				result,
				async: type.async,
				effects,
				contextMode: 'root-argument',
			});
		}
		if (type.async) return undefined;
		const nested = this.arena.get(type.result);
		if (nested.kind !== 'function' || nested.async || nested.typeParameters.length !== 0 || nested.effects.some(effect => effect === '*' || !this.#effects.has(effect))) return undefined;
		const nestedParameters: NativeCallablePrimitiveKind[] = [];
		for (const parameter of nested.parameters) {
			const primitive = this.nativeCallablePrimitive(parameter);
			if (primitive === undefined) return undefined;
			nestedParameters.push(primitive);
		}
		const nestedResult = this.nativeCallablePrimitive(nested.result);
		if (nestedResult === undefined) return undefined;
		const nestedBoundary = Object.freeze({
			version: 'virune-callable-shim/v1' as const,
			parameters: Object.freeze(nestedParameters),
			result: nestedResult,
			async: false,
			effects: Object.freeze([...new Set(nested.effects)].sort(compareText)),
			contextMode: 'root-argument' as const,
		});
		return Object.freeze({
			version: 'virune-callable-shim/v3',
			parameters: Object.freeze(parameters),
			result: nestedBoundary,
			async: false,
			effects,
			contextMode: 'root-argument',
		});
	}

	private nativeCallablePrimitive(typeId: TypeId): NativeCallablePrimitiveKind | undefined {
		const type = this.arena.get(typeId);
		if (type.kind !== 'primitive') return undefined;
		return ['Bool', 'Int', 'Float', 'BigInt', 'String', 'Unit'].includes(type.name) ? type.name as NativeCallablePrimitiveKind : undefined;
	}

	private externalInlineCallableProjection(typeId: TypeId, expression: A.LambdaExpression): { readonly boundary: NativeCallableBoundaryDescriptor; readonly callable: import('../interop/types.js').NativeCallableTypeTemplate } | undefined {
		const type = this.arena.get(typeId);
		if (type.kind !== 'function' || type.async !== expression.async || type.typeParameters.length !== 0 || type.parameters.length === 0 || type.effects.some(effect => effect === '*' || !this.#effects.has(effect))) return undefined;
		const parameters: { readonly kind: 'foreign'; readonly type: import('../interop/types.js').ForeignTypeRef }[] = [];
		for (const parameter of type.parameters) {
			const foreign = this.currentExternalObjectRef(parameter);
			if (foreign === undefined) return undefined;
			parameters.push({ kind: 'foreign', type: foreign });
		}
		const resultType = this.arena.get(type.result);
		const result = resultType.kind === 'primitive' && resultType.name === 'Never' ? 'Never' as const : this.currentExternalRef(type.result);
		if (result === undefined) return undefined;
		return Object.freeze({
			callable: Object.freeze({
				parameters: Object.freeze(parameters),
				result: result === 'Never' ? result : { kind: 'foreign' as const, type: result },
				async: type.async,
			}),
			boundary: Object.freeze({
				version: 'virune-callable-shim/v2',
				parameters: Object.freeze(parameters.map(() => 'External' as const)),
				result: result === 'Never' ? 'Never' : 'External',
				async: type.async,
				effects: Object.freeze([...new Set(type.effects)].sort(compareText)),
				contextMode: 'root-argument',
			}),
		});
	}

	private currentExternalRef(typeId: TypeId): import('../interop/types.js').ForeignTypeRef | undefined {
		const type = this.arena.get(typeId);
		if (type.kind !== 'foreign') return undefined;
		const provider = this.currentInteropProvider(type.snapshot);
		return provider !== undefined && this.isCurrentForeignSnapshot(type.snapshot, provider, false) ? type.ref : undefined;
	}

	private currentExternalObjectRef(typeId: TypeId): import('../interop/types.js').ForeignTypeRef | undefined {
		const type = this.arena.get(typeId);
		if (type.kind !== 'foreign' || type.snapshot.category !== 'object') return undefined;
		const provider = this.currentInteropProvider(type.snapshot);
		return provider !== undefined && this.isCurrentForeignSnapshot(type.snapshot, provider, false) ? type.ref : undefined;
	}

	private validateContextualCallableArgumentEvidence(
		raw: unknown,
		interopArguments: readonly InteropArgumentType[],
		provider: JsInteropProvider,
	): readonly InteropCallableArgumentResolution[] | undefined {
		const expectedIndexes = interopArguments.flatMap((argument, index) => argument.kind === 'contextual-callable' ? [index] : []);
		if (expectedIndexes.length === 0) return raw === undefined || Array.isArray(raw) && raw.length === 0 ? [] : undefined;
		if (!Array.isArray(raw) || raw.length !== expectedIndexes.length) return undefined;
		const result: InteropCallableArgumentResolution[] = [];
		for (let position = 0; position < raw.length; position++) {
			const item = raw[position];
			const expectedIndex = expectedIndexes[position];
			if (!isRecord(item) || !hasExactEnumerableKeys(item, ['index', 'target']) || item.index !== expectedIndex || expectedIndex === undefined) return undefined;
			const target = item.target;
			const expectedArgument = interopArguments[expectedIndex];
			if (!isRecord(target) || !hasExactEnumerableKeys(target, ['parameters', 'result']) || !Array.isArray(target.parameters) || expectedArgument?.kind !== 'contextual-callable' || target.parameters.length !== expectedArgument.parameterCount) return undefined;
			const parameters = target.parameters.every(parameter => typeof parameter !== 'string' && parameter.category === 'object' && this.isCurrentForeignSnapshot(parameter, provider, false))
				? Object.freeze(target.parameters as ForeignTypeSnapshot[])
				: undefined;
			const contextualResult = canonicalContextualCallableResult(target.result);
			if (parameters === undefined || contextualResult?.kind !== 'deferred') return undefined;
			result.push(Object.freeze({ index: expectedIndex, target: Object.freeze({ parameters, result: contextualResult }) }));
		}
		return Object.freeze(result);
	}

	private validateCallableArgumentEvidence(
		raw: unknown,
		interopArguments: readonly InteropArgumentType[],
		boundaries: readonly (NativeCallableBoundaryDescriptor | undefined)[],
		provider: JsInteropProvider,
	): readonly InteropCallableArgumentResolution[] | undefined {
		const expectedIndexes = interopArguments.flatMap((argument, index) => argument.kind === 'native-callable' ? [index] : []);
		if (expectedIndexes.length === 0) return raw === undefined || Array.isArray(raw) && raw.length === 0 ? [] : undefined;
		if (!Array.isArray(raw) || raw.length !== expectedIndexes.length) return undefined;
		const result: InteropCallableArgumentResolution[] = [];
		for (let position = 0; position < raw.length; position++) {
			const item = raw[position];
			if (!isRecord(item) || !hasExactEnumerableKeys(item, ['index', 'target'])) return undefined;
			const index = item.index;
			const expectedIndex = expectedIndexes.at(position);
			if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || expectedIndex === undefined || index !== expectedIndex) return undefined;
			const target = item.target;
			const boundary = boundaries.at(index);
			if (!isRecord(target) || !hasExactEnumerableKeys(target, ['parameters', 'result']) || !Array.isArray(target.parameters) || boundary === undefined) return undefined;
			const contextualResult = canonicalContextualCallableResult(target.result);
			if (contextualResult === undefined) return undefined;
			let parameters: readonly InteropCallableArgumentResolution['target']['parameters'][number][];
			if (boundary.version === 'virune-callable-shim/v1' || boundary.version === 'virune-callable-shim/v3') {
				const primitives: ContextualCallablePrimitiveKind[] = [];
				for (const parameter of target.parameters) {
					if (!isContextualCallablePrimitive(parameter)) return undefined;
					primitives.push(parameter);
				}
				parameters = Object.freeze(primitives);
			} else {
				if (!target.parameters.every(parameter => typeof parameter !== 'string' && parameter.category === 'object' && this.isCurrentForeignSnapshot(parameter, provider, false))) return undefined;
				parameters = Object.freeze(target.parameters as ForeignTypeSnapshot[]);
			}
			if (!this.callableBoundaryMatchesContext(boundary, parameters, contextualResult)) return undefined;
			result.push(Object.freeze({ index, target: Object.freeze({ parameters, result: contextualResult }) }));
		}
		return Object.freeze(result);
	}

	private contextualCallableTypeId(value: InteropCallableArgumentResolution['target']['parameters'][number], provider: JsInteropProvider): TypeId | undefined {
		return typeof value !== 'string' && value.category === 'object' && this.isCurrentForeignSnapshot(value, provider, false)
			? this.arena.foreign(value)
			: undefined;
	}

	private callableBoundaryMatchesContext(
		boundary: NativeCallableBoundaryDescriptor,
		parameters: readonly InteropCallableArgumentResolution['target']['parameters'][number][],
		result: ContextualCallableResult,
	): boolean {
		if (boundary.parameters.length !== parameters.length || result.kind === 'deferred') return false;
		if (boundary.version === 'virune-callable-shim/v3') {
			if (boundary.async || result.kind !== 'callable' || parameters.some(parameter => typeof parameter !== 'string')) return false;
			if (boundary.parameters.some((parameter, index) => !callableParameterMatchesContext(parameter, parameters[index] as ContextualCallablePrimitiveKind))) return false;
			return this.callableBoundaryMatchesContext(boundary.result, result.callable.parameters, result.callable.result);
		}
		if (boundary.version === 'virune-callable-shim/v2') {
			return boundary.parameters.every(parameter => parameter === 'External')
				&& parameters.every(parameter => typeof parameter !== 'string')
				&& result.kind === 'external';
		}
		if (parameters.some(parameter => typeof parameter !== 'string')) return false;
		if (boundary.parameters.some((parameter, index) => !callableParameterMatchesContext(parameter, parameters[index] as ContextualCallablePrimitiveKind))) return false;
		if (result.kind === 'external' || result.kind === 'callable') return false;
		if (result.kind === 'void') return !boundary.async && boundary.result === 'Unit';
		if (boundary.async !== (result.kind === 'promise')) return false;
		if (boundary.result === 'Unit') return result.value === 'undefined' || result.kind === 'promise' && result.value === 'void';
		return callablePrimitiveExternalName(boundary.result) === result.value;
	}

	private interopArgumentType(typeId: TypeId, expression: A.Expression, span: SourceSpan): InteropArgumentType {
		const type = this.arena.get(typeId);
		if (type.kind === 'foreign') return { kind: 'foreign', type: type.ref };
		if (type.kind === 'primitive') {
			if (type.name === 'Unknown' || type.name === 'Never' || type.name === 'InvalidType') return { kind: 'unknown' };
			const literal = this.interopLiteralValue(expression);
			return literal === undefined ? { kind: 'native-primitive', primitive: type.name } : { kind: 'native-primitive', primitive: type.name, literal };
		}
		this.diagnostics.error('L4206', `Native value of type ${this.arena.display(typeId)} must be explicitly encoded before passing it to JavaScript`, span);
		return { kind: 'unknown' };
	}

	private interopLiteralValue(expression: A.Expression): InteropLiteralValue | undefined {
		let literal: A.LiteralExpression | undefined;
		let negative = false;
		if (expression.kind === 'LiteralExpression') literal = expression;
		else if (expression.kind === 'UnaryExpression' && expression.operator === '-' && expression.operand.kind === 'LiteralExpression' && ['Int', 'Float', 'BigInt'].includes(expression.operand.literalKind)) {
			literal = expression.operand;
			negative = true;
		}
		if (literal === undefined) return undefined;
		if (literal.literalKind === 'String' && typeof literal.value === 'string') return { kind: 'String', value: literal.value };
		if (literal.literalKind === 'Bool' && typeof literal.value === 'boolean') return { kind: 'Bool', value: literal.value };
		if ((literal.literalKind === 'Int' || literal.literalKind === 'Float') && typeof literal.value === 'number') {
			const value = negative ? -literal.value : literal.value;
			return Number.isFinite(value) ? { kind: literal.literalKind, value } : undefined;
		}
		if (literal.literalKind === 'BigInt' && typeof literal.value === 'bigint') {
			const value = negative ? -literal.value : literal.value;
			return { kind: 'BigInt', value: value.toString(10) };
		}
		return undefined;
	}

	private applyExpectedForeignBridge(expression: A.Expression, actual: TypeId, expected: TypeId | undefined): TypeId {
		if (expected === undefined) return actual;
		const source = this.arena.get(actual);
		if (source.kind !== 'foreign') return actual;
		const provider = this.currentInteropProvider(source.snapshot);
		if (provider === undefined || !this.isCurrentForeignSnapshot(source.snapshot, provider, true)) return actual;
		const bridge = this.primitiveBridge(source.snapshot, expected);
		if (bridge === undefined) return actual;
		expression.foreignBridge = bridge;
		this.#interopUsages.push({ kind: 'bridge', nodeId: expression.id, span: expression.span, foreignType: source.snapshot, bridge: { kind: 'primitive', bridge, targetType: expected } });
		return expected;
	}

	private primitiveBridge(source: ForeignTypeSnapshot, target: TypeId): PrimitiveBridgeKind | undefined {
		if (source.primitive === 'string' && this.arena.equals(target, this.arena.string)) return 'string';
		if (source.primitive === 'boolean' && this.arena.equals(target, this.arena.bool)) return 'bool';
		if (source.primitive === 'number' && this.arena.equals(target, this.arena.float)) return 'float';
		if (source.primitive === 'bigint' && this.arena.equals(target, this.arena.bigint)) return 'bigint';
		if (source.primitive === 'void' && this.arena.equals(target, this.arena.unit)) return 'unit';
		if (source.category === 'unknown' && this.arena.equals(target, this.arena.unknown)) return 'unknown';
		return undefined;
	}

	private literalType(expression: A.LiteralExpression): TypeId {
		switch (expression.literalKind) {
			case 'String': return this.arena.string;
			case 'Int':
				if (!Number.isSafeInteger(expression.value)) this.diagnostics.error('L2065', 'Int literal is outside the JavaScript safe integer range; use BigInt', expression.span);
				return this.arena.int;
			case 'Float': return this.arena.float;
			case 'BigInt': return this.arena.bigint;
			case 'Bool': return this.arena.bool;
		}
	}

	private callSubstitutions(parameters: readonly string[]): Map<string, TypeId> {
		const context = this.#currentFunction;
		// Keep enclosing parameters fixed for diagnostics, but a dead call
		// cannot impose reads on a loop, closure or deferred action.
		if (this.#skippedOperand) return this.#types.callSubstitutions(parameters, context?.typeParameters, []);
		return this.#types.callSubstitutions(parameters, context?.typeParameters, this.#repetitionRegions, this.#cleanup, context?.latent);
	}

	private checkCall(source: A.CallExpression | A.PipelineExpression, scope: Scope, expected?: TypeId, awaited = false, destination?: PendingLambdas): TypeId {
		const pipelineTarget = source.kind === 'PipelineExpression' ? source.right : undefined;
		const expression = source.kind === 'PipelineExpression' ? pipelineCall(source) : source;
		const callSpan = pipelineTarget?.span ?? expression.span;
		if (expression.callee.kind === 'IdentifierExpression') {
			const component = scope.lookup(expression.callee.name);
			if (component?.kind === 'component') {
				expression.callee.symbolId = component.id;
				this.diagnostics.error('L4305', `Component ${expression.callee.name} cannot be called as an ordinary Virune function; use it as a View tag`, expression.callee.span);
				for (const argument of expression.arguments) this.checkExpression(argument, scope);
				return this.arena.error;
			}
		}
		// An inline or computed callee runs after its arguments, just like
		// a callback loaded from a local or a field.
		const stored = this.pendingValue();
		const calleeTypeId = this.checkExpression(expression.callee, scope, undefined, stored);
		const calleeType = this.arena.get(calleeTypeId);
		if (pipelineTarget !== undefined && pipelineTarget.kind !== 'CallExpression' && (calleeType.kind !== 'function' || calleeType.parameters.length !== 1)) {
			this.diagnostics.error('L2019', 'Pipeline target must be a function accepting the piped value', pipelineTarget.span);
			for (const argument of expression.arguments) this.checkExpression(argument, scope);
			return this.arena.error;
		}
		if (calleeType.kind === 'foreign') {
			const site = pipelineTarget?.kind === 'CallExpression' ? pipelineTarget : expression;
			return this.checkForeignCall(expression, scope, calleeType.snapshot, site);
		}
		if (calleeType.kind !== 'function') { this.diagnostics.error('L2012', `Value of type ${this.arena.display(calleeTypeId)} is not callable`, expression.callee.span); expression.arguments.forEach(arg => this.checkExpression(arg, scope)); return this.arena.error; }
		this.requireEffects(calleeType.effects.filter(effect => effect !== '*'), callSpan);
		if (expression.arguments.length !== calleeType.parameters.length) {
			if (pipelineTarget !== undefined) this.diagnostics.error('L2018', `Pipeline target expects ${calleeType.parameters.length} arguments`, callSpan);
			else this.diagnostics.error('L2013', `Expected ${calleeType.parameters.length} arguments, received ${expression.arguments.length}`, callSpan);
		}
		const context = this.#currentFunction;
		// Deferred calls and another iteration can load after a replacement.
		const target = context?.latent && !this.#cleanup && this.#repetitionRegions.length === 1 && expression.arguments.length
			? this.#capturedCallees.get(calleeTypeId) : undefined;
		const loaded = target?.typeId;
		const substitutions = this.callSubstitutions(calleeType.typeParameters);
		const argumentTypes: TypeId[] = [];
		if (expression.typeArguments.length > 0) {
			if (expression.typeArguments.length !== calleeType.typeParameters.length) this.diagnostics.error('L2046', `Expected ${calleeType.typeParameters.length} type arguments, received ${expression.typeArguments.length}`, callSpan);
			expression.typeArguments.forEach((argument, index) => {
				const name = calleeType.typeParameters[index];
				if (name !== undefined) substitutions.set(name, this.resolveTypeArgument(argument));
			});
		}
		// Evaluating a callback argument does not run it. A normal call can
		// use any callback after argument evaluation. A constructor just
		// keeps the arguments, distinguished by variant and payload index.
		const pending = this.pendingValue();
		const variant = destination && this.#origins.constructorName(expression.callee);
		expression.arguments.forEach((argument, index) => {
			const parameter = calleeType.parameters[index] ?? this.arena.error;
			// Explicit pipelines have historically contextualized later arguments
			// using the input and earlier type evidence. Preserve that accepted
			// syntax while checking every argument through the shared call path.
			const argumentExpected = pipelineTarget?.kind === 'CallExpression' && index > 0
				? this.substitute(parameter, substitutions) : parameter;
			const argumentType = this.checkStoredMember(argument, scope, argumentExpected, pending, index);
			argumentTypes.push(argumentType);
			this.unify(parameter, argumentType, substitutions);
			const substituted = this.substitute(parameter, substitutions);
			if (!this.isAssignable(argumentType, substituted)) {
				const span = argument.kind === 'RecordExpression' ? recordConstructorSpanOf(argument) : argument.span;
				this.typeMismatch(argumentType, substituted, span);
			}
			const argumentFunction = this.arena.get(argumentType);
			if (argumentFunction.kind === 'function') this.requireEffects(argumentFunction.effects.filter(effect => effect !== '*'), argument.span);
		});
		const list = destination && this.#origins.projection(expression, source);
		if (pending?.size && !this.#origins.isQuery(expression.callee)) {
			if (this.#origins.isNewtypeConstructor(expression.callee)) {
				const wrapped = pending.member(0);
				if (wrapped) destination?.merge(wrapped);
			} else if (destination && variant) destination.include(variant, pending);
			else if (destination && list) destination.projectList(list, pending);
			else this.usePending(pending, expression, undefined);
		}
		if (stored?.size) {
			// Only one of the possible functions is the callee. Check it
			// after the arguments, from the same state for each alternative.
			const parent = this.#branch;
			const alternatives = stored.size > 1 ? [] as (RefinementBranch | undefined)[] : undefined;
			for (const callback of stored) {
				if (alternatives) this.#branch = this.beginBranch(scope);
				this.useLambda(callback, expression.callee, !calleeType.async || awaited, destination);
				if (alternatives) alternatives.push(this.endBranch(parent));
			}
			if (alternatives) this.joinRefinements(alternatives);
		}
		const known = this.#origins.booleanResult(expression.callee);
		if (known !== undefined && !calleeType.async) this.#logicalResults.set(source, known);
		let returnType = calleeType.result;
		if (context?.latent && target && loaded !== undefined && loaded !== target.typeId) {
			// The function value was loaded before evaluating the arguments.
			// Its own captures still see their effects, but replacing the
			// binding cannot retroactively replace this callee.
			const value = this.#types.captureMutable(loaded, context.typeParameters, this.#mutableActivationRegions.get(target.id) ?? []);
			(context.latent.loads ??= new Set()).add({ target, storage: calleeTypeId, value });
			const type = this.arena.get(value);
			if (type.kind === 'function') returnType = type.result;
		}
		if (expected !== undefined) this.#types.unify(returnType, expected, substitutions, 'result');
		const result = this.substitute(returnType, substitutions);
		if (expression.callee.kind === 'FieldExpression' && expression.callee.target.kind === 'IdentifierExpression' && expression.callee.target.name === 'Json') {
			const resultType = this.arena.get(result);
			const jsonTarget = expression.callee.field === 'decode' && resultType.kind === 'result' ? resultType.value : expression.callee.field === 'encode' ? argumentTypes[0] : undefined;
			if (jsonTarget !== undefined) {
				if (this.containsTypeVariable(jsonTarget)) this.diagnostics.error('L2047', `Cannot infer JSON target type for Json.${expression.callee.field}`, expression.span);
				else if (!this.supportsJson(jsonTarget)) this.diagnostics.error('L2048', `Type ${this.arena.display(jsonTarget)} does not support Json`, expression.span);
			}
		}
		if (expression.callee.kind === 'FieldExpression' && expression.callee.target.kind === 'IdentifierExpression') {
			const namespace = expression.callee.target.name;
			const target = argumentTypes[0];
			if (namespace === 'Debug' && target !== undefined && !this.supportsDerive(target, 'Debug')) this.diagnostics.error('L2063', `Type ${this.arena.display(target)} does not support Debug`, expression.span);
			if (namespace === 'Map') {
				const key = substitutions.get('T') ?? (expression.callee.field === 'empty' ? undefined : expression.callee.field === 'size' || expression.callee.field === 'keys' || expression.callee.field === 'values' || expression.callee.field === 'entries' || expression.callee.field === 'mapValues' ? this.mapKeyOf(argumentTypes[0]) : argumentTypes[1]);
				if (key !== undefined && (!this.supportsEq(key) || !this.supportsHash(key))) this.diagnostics.error('L2109', `Map key type ${this.arena.display(key)} must support structural Eq and Hash`, expression.span);
			}
			if (namespace === 'Set') {
				const element = substitutions.get('T') ?? (expression.callee.field === 'from' ? this.listElementOf(argumentTypes[0]) : expression.callee.field === 'empty' ? undefined : this.setElementOf(argumentTypes[0]) ?? argumentTypes[1]);
				if (element !== undefined && (!this.supportsEq(element) || !this.supportsHash(element))) this.diagnostics.error('L2110', `Set element type ${this.arena.display(element)} must support structural Eq and Hash`, expression.span);
			}
			if (namespace === 'List' && expression.callee.field === 'unique') { const element = this.listElementOf(argumentTypes[0]); if (element !== undefined && (!this.supportsEq(element) || !this.supportsHash(element))) this.diagnostics.error('L2111', `List.unique element type ${this.arena.display(element)} must support structural Eq and Hash`, expression.span); }
			if (namespace === 'List' && expression.callee.field === 'uniqueBy') { const key = substitutions.get('U'); if (key !== undefined && (!this.supportsEq(key) || !this.supportsHash(key))) this.diagnostics.error('L2111', `List.uniqueBy key type ${this.arena.display(key)} must support structural Eq and Hash`, expression.span); }
		}
		return calleeType.async ? this.arena.future(result) : result;
	}

	private checkField(expression: A.FieldExpression, scope: Scope, stored?: PendingLambdas): TypeId {
		if (expression.target.kind === 'IdentifierExpression') {
			const namespace = expression.target.name;
			this.checkBuiltinPlatform(namespace, expression.span);
			const builtin = this.builtinMember(namespace, expression.field);
			if (builtin !== undefined) {
				this.checkExpression(expression.target, scope);
				if (stored && scope.lookup(namespace)?.kind === 'builtin') this.#origins.builtin(expression, namespace);
				return builtin;
			}
			const symbol = scope.lookup(namespace);
			if (symbol?.kind === 'type') {
				const named = this.arena.get(symbol.typeId);
				if (named.kind === 'named' && named.declarationKind === 'newtype' && named.underlying !== undefined && expression.field === 'create') {
					expression.target.symbolId = symbol.id;
					if (symbol.typeOnly) this.diagnostics.error('L1012', `Type-only import ${namespace} cannot be used as a value`, expression.span);
					if (symbol.declaration !== undefined && this.#signatureOnlyNodeIds.has(symbol.declaration.id)) this.diagnostics.error('L2117', `newtype constructor ${namespace}.create is private to its declaring module`, expression.span);
					if (stored) this.#origins.newtypeConstructor(expression);
					return this.arena.function([named.underlying], symbol.typeId);
				}
				if (named.kind === 'named' && named.declarationKind === 'enum' && named.variants?.has(expression.field)) {
					if (this.#currentFunction?.typeParameters.size) this.#origins.qualified(expression);
					expression.target.symbolId = symbol.id;
					if (symbol.typeOnly) this.diagnostics.error('L1012', `Type-only import ${namespace} cannot be used as a value`, expression.span);
					const values = named.variants.get(expression.field) ?? [];
					return values.length === 0 ? symbol.typeId : this.arena.function(values, symbol.typeId);
				}
			}
		}
		const receiver = this.pendingValue();
		const targetTypeId = this.checkExpression(expression.target, scope, undefined, receiver);
		this.usePending(receiver?.member(expression.field), expression, stored);
		const targetType = this.arena.get(targetTypeId);
		if (targetType.kind === 'foreign') {
			this.requireEffects(['JavaScript'], expression.span);
			const property = this.#jsInteropProvider?.getProperty(targetType.ref, expression.field);
			if (property === undefined) { this.diagnostics.error('L4202', `Foreign type ${targetType.snapshot.display} has no accessible property ${expression.field}`, expression.span); return this.arena.error; }
			this.#interopUsages.push({ kind: 'property', nodeId: expression.id, span: expression.span, foreignType: property });
			return this.arena.foreign(property);
		}
		if (targetType.kind === 'named' && targetType.fields?.has(expression.field)) return targetType.fields.get(expression.field)!;
		if (targetType.kind === 'list' && expression.field === 'length') return this.arena.int;
		this.diagnostics.error('L2014', `Type ${this.diagnosticTypeName(targetTypeId)} has no field ${expression.field}`, expression.span);
		return this.arena.error;
	}

	private builtinMember(namespace: string, member: string): TypeId | undefined {
		return builtinMember(this.arena, this.#namedTypes, namespace, member);
	}

	private checkBuiltinPlatform(namespace: string, span: A.AstNode['span']): void {
		const nodeOnly = new Set(['File', 'Path', 'Process', 'Http', 'Crypto']);
		const browserOnly = new Set(['Fetch', 'Storage', 'Dom']);
		if (nodeOnly.has(namespace) && this.#platform !== 'node') this.diagnostics.error('L4010', `${namespace} is only available on the node platform`, span);
		if (browserOnly.has(namespace) && this.#platform !== 'browser') this.diagnostics.error('L4011', `${namespace} is only available on the browser platform`, span);
	}

	private requireEffects(required: readonly string[], span: A.AstNode['span']): void {
		if (required.length === 0) return;
		const allowed = this.#currentFunction?.effects;
		for (const effect of required) {
			if (allowed?.has('*') === true || allowed?.has(effect) === true) continue;
			this.diagnostics.error('L2076', `Effect ${effect} is not declared by the enclosing function; add uses ${effect}`, span);
		}
	}

	private validateEffects(effects: readonly string[], span: A.AstNode['span']): void {
		for (const effect of effects) if (effect !== '*' && !this.#effects.has(effect)) this.diagnostics.error('L2085', `Unknown effect ${effect}; Virune supports only built-in effects`, span);
	}

	private knownBoolean(expression: A.Expression): boolean | undefined {
		if (expression.kind === 'UnaryExpression' && expression.operator === '!') {
			const operand = this.knownBoolean(expression.operand);
			return operand === undefined ? undefined : !operand;
		}
		return literalBool(expression) ?? this.#logicalResults.get(expression);
	}

	// A condition can run different calls on the paths to true and false.
	// Check each operand once, exposing the left input to the right only
	// on the path where short-circuit evaluation reaches it.
	private checkCondition(expression: A.Expression, scope: Scope, split = !!this.#currentFunction?.typeParameters.size): ConditionWrites | undefined {
		const writes = split ? { yes: [], no: [] } : undefined;
		const type = this.checkExpression(expression, scope, this.arena.bool, undefined, false, writes);
		this.requireBool(type, expression.span);
		return writes;
	}

	// An arm of a Boolean-valued choice contributes its writes only to
	// outcomes that can reach the enclosing branch. Still check its type
	// against the other arms before requiring Bool on the whole expression.
	private checkOutcome(item: A.Expression, scope: Scope, expected: TypeId | undefined, outcomes: ConditionWrites, prior?: BindingWrite[]): TypeId {
		const nested: ConditionWrites = { yes: [], no: [] };
		const type = this.checkExpression(item, scope, expected, undefined, false, nested);
		const known = this.knownBoolean(item);
		const writes = this.#branch?.writes ?? [];
		if (known !== false) outcomes.yes.push(...(prior ?? []), ...writes, ...nested.yes);
		if (known !== true) outcomes.no.push(...(prior ?? []), ...writes, ...nested.no);
		return type;
	}

	private checkLogical(expression: A.BinaryExpression, scope: Scope, outcomes?: ConditionWrites): void {
		const split = outcomes !== undefined;
		const left = this.checkCondition(expression.left, scope, split);
		const stop = expression.operator === '||';
		const condition = this.knownBoolean(expression.left);
		const skipped = condition === stop;
		const check = () => {
			if (left && !skipped) for (const write of stop ? left.no : left.yes) this.refineBinding(write);
			return this.checkCondition(expression.right, scope, split);
		};
		// Even outside a condition, short-circuiting may leave the original
		// callback in place. Merge both paths before checking the next use.
		const optional = !split && condition === undefined && this.#currentFunction?.typeParameters.size;
		const right = skipped || split || optional ? this.checkArm(scope, skipped, check) : { value: check(), branch: undefined };
		if (optional) this.joinRefinements([right.branch, undefined]);
		const value = skipped ? stop : this.knownBoolean(expression.right);
		if (value !== undefined && (condition !== undefined || value === stop)) this.#logicalResults.set(expression, value);
		if (!outcomes) return;
		const writes = (outcome: boolean, result: BindingWrite[]) => {
			if (left && outcome === stop && (condition === undefined || condition === stop)) result.push(...(outcome ? left.yes : left.no));
			if (!skipped && (value === undefined || value === outcome)) {
				if (right.branch) result.push(...right.branch.writes);
				if (right.value) result.push(...(outcome ? right.value.yes : right.value.no));
			}
		};
		writes(true, outcomes.yes);
		writes(false, outcomes.no);
	}

	private checkBinary(expression: A.BinaryExpression, scope: Scope, outcomes?: ConditionWrites): TypeId {
		if (expression.operator === '&&' || expression.operator === '||') {
			this.checkLogical(expression, scope, outcomes);
			return this.arena.bool;
		}
		const equality = expression.operator === '==' || expression.operator === '!=';
		let leftPath: ConditionWrites | undefined;
		let rightPath: ConditionWrites | undefined;
		if (outcomes && equality) {
			// A comparison with a Boolean literal preserves or inverts the
			// other operand's outcome. Both operands are still evaluated.
			const path = (literal: boolean | undefined) => literal === undefined ? undefined
				: literal === (expression.operator === '==') ? outcomes : { yes: outcomes.no, no: outcomes.yes };
			leftPath = path(literalBool(expression.right));
			rightPath = path(literalBool(expression.left));
		}
		const left = this.checkExpression(expression.left, scope, undefined, undefined, false, leftPath);
		const right = this.checkExpression(expression.right, scope, undefined, undefined, false, rightPath);
		if (equality) {
			if (!this.arena.equals(left, right)) this.typeMismatch(right, left, expression.right.span);
			else if (!this.supportsEq(left)) this.diagnostics.error('L2049', `Type ${this.arena.display(left)} does not support equality`, expression.span);
			return this.arena.bool;
		}
		if (['<', '<=', '>', '>='].includes(expression.operator)) { if (!this.arena.equals(left, right) || ![this.arena.int, this.arena.float, this.arena.bigint, this.arena.string].includes(left)) this.diagnostics.error('L2015', 'Comparison requires operands of the same ordered type', expression.span); return this.arena.bool; }
		if (!this.arena.equals(left, right)) { this.typeMismatch(right, left, expression.right.span); return this.arena.error; }
		if (expression.operator === '+' && left === this.arena.string) return this.arena.string;
		if (![this.arena.int, this.arena.float, this.arena.bigint].includes(left)) { this.diagnostics.error('L2016', `Operator ${expression.operator} cannot be applied to ${this.arena.display(left)}`, expression.span); return this.arena.error; }
		return left;
	}

	private checkUnary(expression: A.UnaryExpression, scope: Scope, outcomes?: ConditionWrites): TypeId {
		const inverse = outcomes && expression.operator === '!' ? { yes: outcomes.no, no: outcomes.yes } : undefined;
		const operand = this.checkExpression(expression.operand, scope, expression.operator === '!' ? this.arena.bool : undefined, undefined, false, inverse);
		if (expression.operator === '!') { this.requireBool(operand, expression.operand.span); return this.arena.bool; }
		if (![this.arena.int, this.arena.float, this.arena.bigint].includes(operand)) this.diagnostics.error('L2017', 'Unary minus requires a numeric value', expression.span);
		return operand;
	}

	private checkTry(expression: A.TryExpression, scope: Scope, stored?: PendingLambdas): TypeId {
		const pending = this.pendingValue();
		const operandId = this.checkExpression(expression.operand, scope, undefined, pending);
		const operand = this.arena.get(operandId);
		// None or Err can complete this invocation before the next write.
		this.recordReplacements();
		const returnId = this.#currentFunction?.returnType;
		if (returnId === undefined) { this.diagnostics.error('L2020', '? requires an enclosing function with a known return type', expression.span); return this.arena.error; }
		const returnType = this.arena.get(returnId);
		if (operand.kind === 'result' && returnType.kind === 'result') {
			if (!this.arena.equals(operand.error, returnType.error)) this.typeMismatch(operand.error, returnType.error, expression.span);
			// Err propagates out of this function. Only the Ok payload
			// becomes the value of the expression on the continuing path.
			const failure = pending?.member('Err');
			const returned = this.returnedCallbacks();
			if (failure && returned) returned.include('Err', failure);
			else this.usePending(failure, expression, undefined);
			this.usePending(pending?.member('Ok')?.member(0), expression, stored);
			return operand.value;
		}
		if (operand.kind === 'option' && returnType.kind === 'option') {
			this.usePending(pending?.member('Some')?.member(0), expression, stored);
			return operand.value;
		}
		this.diagnostics.error('L2021', `Cannot propagate ${this.arena.display(operandId)} from function returning ${this.arena.display(returnId)}`, expression.span); return this.arena.error;
	}

	private checkAwait(expression: A.AwaitExpression, scope: Scope, stored?: PendingLambdas): TypeId {
		if (!this.#currentFunction?.async) this.diagnostics.error('L2022', 'await can only be used in an async function or test', expression.span);
		// Only the operand call has completed at this boundary. An async
		// call nested in its arguments can still be outstanding.
		// A returned callback remains pending until its own use.
		const operandId = this.checkExpression(expression.operand, scope, undefined, stored, true);
		const operand = this.arena.get(operandId);
		if (operand.kind === 'foreign') {
			this.requireEffects(['JavaScript'], expression.span);
			const awaited = this.#jsInteropProvider?.getAwaitedType(operand.ref);
			if (awaited === undefined) { this.diagnostics.error('L2023', `await requires Future or JavaScript PromiseLike, received ${this.arena.display(operandId)}`, expression.span); return this.arena.error; }
			this.#interopUsages.push({ kind: 'await', nodeId: expression.id, span: expression.span, foreignType: awaited, mayReject: true });
			return this.arena.foreign(awaited);
		}
		if (operand.kind !== 'future') { this.diagnostics.error('L2023', `await requires Future, received ${this.arena.display(operandId)}`, expression.span); return this.arena.error; }
		return operand.value;
	}

	private checkRecord(expression: A.RecordExpression, scope: Scope, expected?: TypeId, stored?: PendingLambdas): TypeId {
		const typeId = this.#namedTypes.get(expression.name); const type = typeId === undefined ? undefined : this.arena.get(typeId);
		if (typeId === undefined || type?.kind !== 'named' || type.declarationKind !== 'record' || type.fields === undefined) { this.diagnostics.error('L2024', `Unknown record type ${expression.name}`, expression.span); expression.entries.forEach(entry => this.checkExpression(entry.value, scope)); return this.arena.error; }
		const declaration = this.#recordDeclarations.get(expression.name);
		const substitutions = declaration?.typeParameters.length
			? this.callSubstitutions(declaration.typeParameters.map(parameter => parameter.name))
			: new Map<string, TypeId>();
		if (declaration !== undefined && expression.typeArguments.length > 0) {
			if (expression.typeArguments.length !== declaration.typeParameters.length) this.diagnostics.error('L2046', `Expected ${declaration.typeParameters.length} type arguments, received ${expression.typeArguments.length}`, expression.span);
			expression.typeArguments.forEach((argument, index) => {
				const parameter = declaration.typeParameters[index];
				if (parameter !== undefined) substitutions.set(parameter.name, this.resolveTypeArgument(argument));
			});
		}
		if (expected !== undefined) {
			const expectedType = this.arena.get(expected);
			if (expectedType.kind === 'named' && expectedType.name === expression.name && declaration !== undefined) {
				declaration.typeParameters.forEach((parameter, index) => {
					const expectedArgument = expectedType.arguments[index] ?? this.arena.error;
					const explicitArgument = substitutions.get(parameter.name);
					if (explicitArgument === undefined) substitutions.set(parameter.name, expectedArgument);
				});
			}
		}
		const supplied = new Set<string>();
		for (const entry of expression.entries) {
			if (supplied.has(entry.name)) this.diagnostics.error('L2025', `Duplicate record field ${entry.name}`, entry.span); supplied.add(entry.name);
			const rawExpected = type.fields.get(entry.name);
			const preliminaryExpected = rawExpected === undefined ? undefined : this.substitute(rawExpected, substitutions);
			const actual = this.checkStoredMember(entry.value, scope, preliminaryExpected, stored, entry.name);
			if (rawExpected === undefined) this.diagnostics.error('L2026', `Record ${expression.name} has no field ${entry.name}`, entry.span);
			else { this.unify(rawExpected, actual, substitutions); const fieldExpected = this.substitute(rawExpected, substitutions); if (!this.isAssignable(actual, fieldExpected)) this.typeMismatch(actual, fieldExpected, entry.value.span); }
		}
		for (const field of type.fields.keys()) if (!supplied.has(field)) this.diagnostics.error('L2027', `Missing record field ${field}`, expression.span);
		if (declaration === undefined || declaration.typeParameters.length === 0) return typeId;
		const argumentsList = declaration.typeParameters.map(parameter => substitutions.get(parameter.name) ?? this.arena.error);
		declaration.typeParameters.forEach((parameter, index) => { if (argumentsList[index] === this.arena.error) this.diagnostics.error('L2045', `Cannot infer type argument ${parameter.name} for ${expression.name}`, expression.span); });
		return this.arena.namedInstance(type, argumentsList, { fields: new Map([...type.fields].map(([name, field]) => [name, this.substitute(field, substitutions)])) });
	}

	private checkRecordUpdate(expression: A.RecordUpdateExpression, scope: Scope, stored?: PendingLambdas): TypeId {
		const original = stored && new PendingLambdas();
		const base = this.checkExpression(expression.base, scope, undefined, original);
		if (stored && original?.size) {
			const replaced = new Set(expression.entries.map(entry => entry.name));
			stored.merge(original, key => typeof key === 'string' && !replaced.has(key) ? key : undefined);
		}
		const type = this.arena.get(base);
		if (type.kind !== 'named' || type.declarationKind !== 'record' || type.fields === undefined) { this.diagnostics.error('L2028', 'Record update requires a record value', expression.base.span); return this.arena.error; }
		// Updating a field can also refine an open argument to a captured
		// enclosing parameter. Keep the nominal declaration's arguments and
		// its field descriptors in agreement, without changing concrete types.
		const declaration = this.#recordDeclarations.get(type.name);
		const templateId = this.#namedTypes.get(type.name);
		const template = templateId === undefined ? undefined : this.arena.get(templateId);
		const parameters = declaration?.typeParameters ?? [];
		const substitutions = parameters.length && template?.kind === 'named' && template.definitionId === type.definitionId
			? this.callSubstitutions(parameters.map(parameter => parameter.name)) : undefined;
		if (substitutions) parameters.forEach((parameter, index) => substitutions.set(parameter.name, type.arguments[index] ?? this.arena.error));
		for (const entry of expression.entries) {
			const expected = type.fields.get(entry.name);
			const actual = this.checkStoredMember(entry.value, scope, expected, stored, entry.name);
			if (expected === undefined) this.diagnostics.error('L2029', `Record has no field ${entry.name}`, entry.span);
			else if (!this.isAssignable(actual, expected)) this.typeMismatch(actual, expected, entry.value.span);
			else if (substitutions && template?.kind === 'named') {
				const raw = template.fields?.get(entry.name);
				if (raw !== undefined) this.unify(raw, actual, substitutions);
			}
		}
		if (substitutions && template?.kind === 'named' && template.fields) {
			const args = parameters.map(parameter => substitutions.get(parameter.name) ?? this.arena.error);
			if (args.some((arg, index) => arg !== type.arguments[index])) {
				return this.arena.namedInstance(template, args, { fields: new Map([...template.fields].map(([name, field]) => [name, this.substitute(field, substitutions)])) });
			}
		}
		return base;
	}

	private checkList(expression: A.ListExpression, scope: Scope, expected?: TypeId, stored?: PendingLambdas): TypeId {
		if (expression.items.length === 0) {
			const expectedType = expected === undefined ? undefined : this.arena.get(expected);
			if (expected !== undefined && expectedType?.kind === 'list') return expected;
			this.diagnostics.error('L2030', 'Empty List requires an explicit type annotation', expression.span); return this.arena.list(this.arena.error);
		}
		const itemTypes = expression.items.map((item, i) => this.checkStoredMember(item, scope, undefined, stored, i)); const element = this.commonType(itemTypes, expression.span); return this.arena.list(element);
	}

	private checkMatch(expression: A.MatchExpression, scope: Scope, expected?: TypeId, stored?: PendingLambdas, awaited = false, outcomes?: ConditionWrites): TypeId {
		const pending = this.pendingValue();
		const target = this.checkExpression(expression.target, scope, undefined, pending);
		const resultTypes: TypeId[] = [];
		const members = new Map<TypeId, readonly string[]>();
		const coverage = new PatternCoverage(pattern => {
			const id = this.#patternTargets.get(pattern)!;
			const cached = members.get(id);
			if (cached) return cached;
			const type = this.arena.get(id);
			if (type.kind === 'option') return ['Some', 'None'];
			if (type.kind === 'result') return ['Ok', 'Err'];
			if (type.kind !== 'named') return [];
			const shape = pattern.kind === 'RecordPattern' ? type.fields : this.enumDefinition(type.definitionId)?.type.variants ?? type.variants;
			const names = [...shape?.keys() ?? []];
			members.set(id, names);
			return names;
		});
		const seen = new Set<string>();
		let invalid: Set<string> | undefined;
		const parent = this.#branch;
		const branches: (RefinementBranch | undefined)[] = [];
		const guards: { inputs: GuardInputs; writes: BindingWrite[] }[] = [];
		const consumed: A.Pattern[] = [];
		const results: A.Expression[] = [];
		const remaining = pending && expression.arms.some(arm => arm.guard) ? new GuardInputs() : undefined;
		for (const arm of expression.arms) {
			const child = new Scope(scope);
			const before = this.diagnostics.items.length;
			const key = this.checkPattern(arm.pattern, target, child, pending);
			if (pending) this.#origins.bind(arm.pattern, expression.target);
			const guarded = arm.guard !== undefined;
			// A shadowed or disallowed binding still matches every value
			// of its declared type. Other errors can invalidate the shape.
			const malformed = this.diagnostics.items.length !== before
				&& this.diagnostics.items.slice(before).some(item => item.code !== 'L1011' && item.code !== 'L2075');
			const duplicate = key !== undefined && key !== '*' && seen.has(key);
			// An ill-typed row cannot be specialized. Remember just the outer
			// case to avoid reporting holes inside the malformed payload.
			if (malformed) {
				invalid ??= new Set();
				if (!guarded && arm.pattern.kind === 'VariantPattern') invalid.add(arm.pattern.name);
				else if (!guarded && key === '*' && arm.pattern.kind !== 'LiteralPattern') invalid.add('*');
			}
			if (!guarded) {
				if (duplicate) this.diagnostics.error('L3002', `Unreachable duplicate pattern ${key}`, arm.pattern.span);
				if (key !== undefined) seen.add(key);
				if (!malformed) coverage.add(arm.pattern);
			}
			if (remaining && !remaining.reaches(arm.pattern, !arm.guard)) {
				resultTypes.push(this.checkArm(scope, true, () => {
					if (arm.guard) this.requireBool(this.checkExpression(arm.guard, child, this.arena.bool), arm.guard.span);
					return this.checkExpression(arm.expression, child, expected, this.pendingValue(), awaited);
				}).value);
				continue;
			}
			this.#branch = this.beginBranch(scope);
			// Only earlier guards for this input may have run. Record just the
			// guard's own writes, never the writes from its result expression.
			for (const prior of guards) {
				if (prior.inputs.reaches(arm.pattern, arm.guard === undefined)) {
					for (const write of prior.writes) this.applyWrite(write);
				}
			}
			// A failed guard can feed the next result, but its writes
			// must stay separate from the current guard's contributions.
			const replayed = outcomes && this.#branch?.writes.length ? this.#branch.writes.slice() : undefined;
			if (this.#branch) this.#branch.writes.length = 0;
			if (arm.guard !== undefined) {
				const outer = this.#checkingGuard;
				this.#checkingGuard = true;
				const paths = this.checkCondition(arm.guard, child, !!outcomes);
				this.#checkingGuard = outer;
				const known = this.knownBoolean(arm.guard);
				if (known === true) {
					remaining?.reaches(arm.pattern, true);
					for (const prior of guards) prior.inputs.reaches(arm.pattern, true);
					consumed.push(arm.pattern);
				} else if (this.#branch && (this.#branch.writes.length || paths?.no.length)) {
					const writes = this.#branch.writes.concat(paths?.no ?? []);
					guards.push({ inputs: new GuardInputs(arm.pattern, consumed), writes });
				}
				if (paths && known !== false) for (const write of paths.yes) this.refineBinding(write);
			} else {
				consumed.push(arm.pattern);
			}
			// The guard itself has run, even when it always fails. Only
			// its result expression and the value it would supply are dead.
			if (arm.guard && this.knownBoolean(arm.guard) === false) {
				resultTypes.push(this.checkArm(scope, true, () =>
					this.checkExpression(arm.expression, child, expected, this.pendingValue(), awaited)).value);
			} else if (outcomes) {
				resultTypes.push(this.checkOutcome(arm.expression, child, expected, outcomes, replayed));
			} else {
				resultTypes.push(this.checkExpression(arm.expression, child, expected, stored, awaited));
				if (stored) results.push(arm.expression);
			}
			branches.push(this.endBranch(parent));
		}
		if (stored) this.#origins.select(expression, results);
		if (!outcomes) this.joinRefinements(branches);
		const targetType = this.arena.get(target);
		if (!invalid?.has('*') && !coverage.exhaustive) {
			const requireVariant = (name: string, arity: number) => {
				if (invalid?.has(name) || !coverage.missing(name)) return;
				if (coverage.mentions(name)) {
					const fallback = `${name}(${Array<string>(arity).fill('_').join(', ')})`;
					this.diagnostics.error('L3004', `Non-exhaustive match: some ${name} payloads are not covered`, expression.span, {
						help: `Add an unguarded ${fallback} arm after the more specific patterns.`,
					});
				} else this.diagnostics.error('L3004', `Non-exhaustive match: missing ${name}`, expression.span);
			};
			if (target === this.arena.bool) this.diagnostics.error('L3003', 'Bool match must cover true and false', expression.span);
			if (targetType.kind === 'named' && targetType.declarationKind === 'enum') {
				const variants = this.enumDefinition(targetType.definitionId)?.type.variants ?? targetType.variants;
				for (const [name, fields] of variants ?? []) requireVariant(name, fields.length);
			}
			if (targetType.kind === 'option') { requireVariant('Some', 1); requireVariant('None', 0); }
			if (targetType.kind === 'result') { requireVariant('Ok', 1); requireVariant('Err', 1); }
			if (!invalid && (targetType.kind === 'tuple' || targetType.kind === 'list' || (targetType.kind === 'named' && targetType.declarationKind === 'record'))) {
				this.diagnostics.error('L3004', 'Non-exhaustive match: some values are not covered', expression.span);
			}
			if ([this.arena.int, this.arena.string].includes(target)) this.diagnostics.error('L3005', 'Int and String matches require a wildcard arm', expression.span);
		}
		return this.commonType(resultTypes, expression.span);
	}

	// A generic instance can have been created before declaration details were
	// finalized. Use the declared enum shape with the scrutinee's type arguments.
	private enumDefinition(definitionId: string) {
		const declaration = this.#enumDefinitions.get(definitionId);
		if (declaration === undefined) return undefined;
		const type = this.arena.get(this.#namedTypes.get(declaration.name)!);
		return type.kind === 'named' ? { declaration, type } : undefined;
	}

	private checkPattern(pattern: A.Pattern, target: TypeId, scope: Scope, pending?: PendingLambdas): string | undefined {
		if (pattern.kind === 'VariantPattern' || pattern.kind === 'RecordPattern') this.#patternTargets.set(pattern, target);
		switch (pattern.kind) {
			case 'WildcardPattern': return '*';
			case 'BindingPattern': {
				const symbol = this.#factory.create(pattern.name, 'variable', target, pattern.span, { declaration: pattern });
				if (!scope.define(symbol)) this.diagnostics.error('L1011', `Pattern name ${pattern.name} shadows an existing name`, pattern.span);
				else {
					pattern.symbolId = symbol.id;
					this.#symbols.set(symbol.id, symbol);
					if (pending?.size) this.#storedLambdas.set(symbol.id, pending);
				}
				return '*';
			}
			case 'LiteralPattern': {
				const literalType = pattern.literalKind === 'Bool' ? this.arena.bool : pattern.literalKind === 'Int' ? this.arena.int : this.arena.string;
				if (!this.arena.equals(literalType, target)) this.typeMismatch(literalType, target, pattern.span);
				// Keep quotes and escapes in the key, including inside constructor
				// payloads. A string value cannot stand for a wildcard or separator.
				return pattern.literalKind === 'String' ? JSON.stringify(pattern.value) : String(pattern.value);
			}
			case 'VariantPattern': {
				let values: readonly TypeId[] | undefined;
				if (pattern.name === 'Some') { const t = this.arena.get(target); if (t.kind === 'option') { values = [t.value]; } }
				else if (pattern.name === 'None') { const t = this.arena.get(target); if (t.kind === 'option') { values = []; } }
				else if (pattern.name === 'Ok') { const t = this.arena.get(target); if (t.kind === 'result') { values = [t.value]; } }
				else if (pattern.name === 'Err') { const t = this.arena.get(target); if (t.kind === 'result') { values = [t.error]; } }
				else {
					const instance = this.arena.get(target);
					if (instance.kind === 'named' && instance.declarationKind === 'enum') {
						const definition = this.enumDefinition(instance.definitionId);
						const payload = definition?.type.variants?.get(pattern.name);
						if (definition !== undefined && payload !== undefined && definition.declaration.typeParameters.length === instance.arguments.length) {
							const substitutions = new Map(definition.declaration.typeParameters.map((parameter, index) => [parameter.name, instance.arguments[index]!]));
							values = payload.map(value => this.substitute(value, substitutions));
							const symbol = this.globalScope.lookupCurrent(pattern.name);
							if (symbol?.kind === 'variant' && symbol.declaration === definition.declaration) pattern.symbolId = symbol.id;
						}
					}
				}
				if (values === undefined) { this.diagnostics.error('L2031', `Variant ${pattern.name} does not belong to ${this.diagnosticTypeName(target)}`, pattern.span); return pattern.name; }
				if (values.length !== pattern.values.length) this.diagnostics.error('L2032', `Variant ${pattern.name} expects ${values.length} patterns`, pattern.span);
				const payload = pending?.member(pattern.name);
				const childKeys = pattern.values.map((item, index) => this.checkPattern(item, values[index] ?? this.arena.error, scope, payload?.member(index)) ?? '?');
				return `${pattern.name}(${childKeys.join(',')})`;
			}
			case 'RecordPattern': {
				const typeId = this.#namedTypes.get(pattern.name); const type = typeId === undefined ? undefined : this.arena.get(typeId);
				if (typeId === undefined || !this.arena.equals(typeId, target) || type?.kind !== 'named' || type.fields === undefined) {
					this.diagnostics.error('L2033', `Record pattern ${pattern.name} does not match ${this.arena.display(target)}`, pattern.span);
					return undefined;
				}
				const fields: string[] = [];
				for (const field of pattern.fields) {
					const fieldType = type.fields.get(field.name);
					if (fieldType === undefined) this.diagnostics.error('L2034', `Unknown field ${field.name}`, field.span);
					else fields.push(`${field.name}:${this.checkPattern(field.pattern, fieldType, scope, pending?.member(field.name)) ?? '?'}`);
				}
				// A record tests named fields in any order. Keep the source order
				// for binding and diagnostics, then canonicalize only the key.
				return `${pattern.name}{${fields.sort().join(',')}}`;
			}
			case 'RangePattern': {
				if (!this.arena.equals(target, this.arena.int)) this.typeMismatch(this.arena.int, target, pattern.span);
				if (pattern.start > pattern.end) this.diagnostics.error('L2073', 'Range pattern start must not exceed its end', pattern.span);
				return `${pattern.start}..=${pattern.end}`;
			}
			case 'ListPattern': {
				const targetType = this.arena.get(target);
				if (targetType.kind !== 'list') { this.diagnostics.error('L2074', `List pattern does not match ${this.arena.display(target)}`, pattern.span); return '*'; }
				const keys = pattern.items.map((item, i) => this.checkPattern(item, targetType.element, scope, pending?.member(i)) ?? '?');
				if (pattern.rest?.kind === 'BindingPattern') {
					const symbol = this.#factory.create(pattern.rest.name, 'variable', target, pattern.rest.span, { declaration: pattern.rest });
					if (!scope.define(symbol)) this.diagnostics.error('L1011', `Pattern name ${pattern.rest.name} shadows an existing name`, pattern.rest.span); else {
						pattern.rest.symbolId = symbol.id;
						this.#symbols.set(symbol.id, symbol);
						if (pending?.size) {
							const offset = pattern.items.length;
							const rest = new PendingLambdas().merge(pending, i => i === anyIndex ? anyIndex : typeof i === 'number' && i >= offset ? i - offset : undefined);
							if (rest.size) this.#storedLambdas.set(symbol.id, rest);
						}
					}
				}
				if (pattern.rest !== undefined) keys.push('...*');
				return `[${keys.join(',')}]`;
			}
			case 'TuplePattern': {
				const targetType = this.arena.get(target);
				if (targetType.kind !== 'tuple') { this.diagnostics.error('L2111', `Tuple pattern does not match ${this.arena.display(target)}`, pattern.span); return '*'; }
				if (targetType.items.length !== pattern.items.length) this.diagnostics.error('L2112', `Tuple pattern expects ${targetType.items.length} items, received ${pattern.items.length}`, pattern.span);
				const keys = pattern.items.map((item, index) => this.checkPattern(item, targetType.items[index] ?? this.arena.error, scope, pending?.member(index)) ?? '?');
				return `(${keys.join(',')})`;
			}
			case 'OrPattern': {
				if (pattern.alternatives.some(item => this.patternHasBinding(item))) this.diagnostics.error('L2075', 'OR patterns cannot bind names in Virune 1.0', pattern.span);
				return pattern.alternatives.map(item => this.checkPattern(item, target, new Scope(scope)) ?? '?').join('|');
			}
		}
	}

	private patternHasBinding(pattern: A.Pattern): boolean {
		switch (pattern.kind) {
			case 'BindingPattern': return true;
			case 'VariantPattern': return pattern.values.some(item => this.patternHasBinding(item));
			case 'RecordPattern': return pattern.fields.some(field => this.patternHasBinding(field.pattern));
			case 'ListPattern': return pattern.items.some(item => this.patternHasBinding(item)) || pattern.rest?.kind === 'BindingPattern';
			case 'TuplePattern': return pattern.items.some(item => this.patternHasBinding(item));
			case 'OrPattern': return pattern.alternatives.some(item => this.patternHasBinding(item));
			default: return false;
		}
	}

	private checkLambda(expression: A.LambdaExpression, scope: Scope, expected?: TypeId, contextualParameters?: readonly TypeId[], pending?: StoredLambda): TypeId {
		const expectedType = expected === undefined ? undefined : this.arena.get(expected);
		const child = new Scope(scope); const parameters: TypeId[] = [];
		const typeParameters = this.#currentFunction?.typeParameters ?? new Map<string, TypeId>();
		// A callback assigned to shared storage can escape unused. Check
		// its writes in isolation, then expose only their possible effects.
		const stored = pending ?? (typeParameters.size ? this.pendingLambda(expression.id) : undefined);
		expression.parameters.forEach((parameter, index) => {
			const contextual = contextualParameters?.[index];
			const typeId = parameter.annotation === undefined ? contextual ?? (expectedType?.kind === 'function' ? expectedType.parameters[index] ?? this.arena.error : this.arena.error) : this.resolveTypeReference(parameter.annotation);
			if (typeId === this.arena.error) this.diagnostics.error('L2035', `Cannot infer type of lambda parameter ${parameter.name}`, parameter.span);
			const symbol = this.#factory.create(parameter.name, 'parameter', typeId, parameter.span, { declaration: expression }); if (!child.define(symbol)) this.diagnostics.error('L1012', `Lambda parameter ${parameter.name} shadows an existing name`, parameter.span); else { parameter.symbolId = symbol.id; this.#symbols.set(symbol.id, symbol); } parameters.push(typeId);
		});
		if (expectedType?.kind === 'function' && expression.async !== expectedType.async) this.diagnostics.error('L2083', `Lambda async mode does not match expected ${expectedType.async ? 'async ' : ''}function`, expression.span);
		const expectedResult = expression.returnType === undefined ? expectedType?.kind === 'function' ? expectedType.result : undefined : this.resolveTypeReference(expression.returnType);
		if (!expression.expressionBody && expectedResult === undefined) this.diagnostics.error('L2084', 'Block lambdas require a return type unless the expected function type supplies one', expression.span);
		const effects = expression.effects.length > 0 ? expression.effects : expectedType?.kind === 'function' ? expectedType.effects : [];
		const previous = this.#currentFunction;
		const previousRegions = this.#repetitionRegions;
		this.#branch?.readers.push(expression.id);
		// A stored callback contributes to its enclosing regions only on use.
		this.#repetitionRegions = stored ? [expression.id] : [...previousRegions, expression.id];
		const context: FunctionContext = { ...(previous === undefined ? {} : { enclosing: previous }), declaration: expression, scope: child, async: expression.async, returnTypes: [], typeParameters, effects: new Set(effects), ...(expectedResult === undefined ? {} : { returnType: expectedResult }) };
		this.#currentFunction = context;
		// Checking the declaration does not run the body. Keep writes
		// local to this check until the function is invoked or escapes.
		const parent = this.#branch;
		if (stored) {
			context.latent = stored;
			this.#branch = this.beginBranch(child);
		}
		let result: TypeId;
		if (expression.expressionBody) {
			result = this.checkExpression(expression.body as A.Expression, child, expectedResult, stored?.result);
			context.returnTypes.push(result);
		} else {
			// A break or continue in a callback can only target a loop
			// in that callback, even if the callback is created inside a loop.
			const previousLoopDepth = this.#loopDepth;
			this.#loopDepth = 0;
			this.checkBlock(expression.body as A.BlockStatement, child);
			this.#loopDepth = previousLoopDepth;
			result = expectedResult ?? this.commonType(context.returnTypes, expression.span);
			const controlFlow = analyzeControlFlow(expression.body as A.BlockStatement, this.arena);
			if (result !== this.arena.unit && !controlFlow.alwaysTerminates) this.diagnostics.error('L3001', 'Lambda does not return on every path', expression.span);
			for (const span of controlFlow.unreachable) this.diagnostics.error('L3006', 'Unreachable statement', span);
		}
		this.finishCleanupWrites(context);
		if (context.cleanups) context.cleanups.length = 0;
		if (stored) {
			if (!this.#branch?.terminates && (stored.replaced || this.#branch?.replaced)) this.recordReplacements();
			let value: boolean | undefined;
			if (!expression.async && context.returnTypes.length === 1) {
				const last = expression.body.kind === 'BlockStatement' ? expression.body.statements.at(-1) : undefined;
				const returned = expression.body.kind !== 'BlockStatement' ? expression.body : last?.kind === 'ReturnStatement' ? last.value : undefined;
				value = returned && this.knownBoolean(returned);
			}
			if (stored.replaced?.size || value !== undefined) this.#origins.lambda(expression, value);
			const body = this.endBranch(parent);
			if (body) for (const write of body.writes) stored.writes.push(write);
		}
		this.#currentFunction = previous;
		this.#repetitionRegions = previousRegions;
		if (expectedResult !== undefined && !this.isAssignable(result, expectedResult)) this.typeMismatch(result, expectedResult, expression.span);
		// An expected type can contain open slots, even for a block lambda.
		// Every return can tie those slots to an enclosing type parameter.
		let resultType = expectedResult ?? result;
		if (expectedResult !== undefined && typeParameters.size > 0) {
			for (const actual of context.returnTypes) resultType = this.#types.retainCaptures(resultType, actual, typeParameters);
		}
		if (stored && !pending) this.useLambda(stored, expression);
		return this.arena.function(parameters, resultType, [], expression.async, effects);
	}

	private checkParallel(expression: A.ParallelExpression, scope: Scope, stored?: PendingLambdas): TypeId {
		const fields = new Map<string, TypeId>(); let commonError: TypeId | undefined;
		const successes = stored && expression.tryMode ? new PendingLambdas() : undefined;
		for (const entry of expression.entries) {
			if (fields.has(entry.name)) this.diagnostics.error('L2036', `Duplicate parallel entry ${entry.name}`, entry.span);
			// Each entry runs its factory. Callbacks it returns belong to the
			// resulting field and can be invoked independently of its siblings.
			const pending = stored && new PendingLambdas();
			const futureId = this.checkExpression(entry.value, scope, undefined, pending);
			const future = this.arena.get(futureId);
			if (future.kind !== 'future') { this.diagnostics.error('L2037', 'parallel entries must be async expressions', entry.value.span); fields.set(entry.name, this.arena.error); continue; }
			if (expression.tryMode) {
				const result = this.arena.get(future.value); if (result.kind !== 'result') { this.diagnostics.error('L2038', 'parallel try entries must return Result', entry.value.span); fields.set(entry.name, this.arena.error); continue; }
				if (commonError !== undefined && !this.arena.equals(commonError, result.error)) this.diagnostics.error('L2039', 'parallel try entries must share the same error type', entry.value.span); commonError ??= result.error; fields.set(entry.name, result.value);
				const value = pending?.member('Ok')?.member(0);
				if (value) successes?.include(entry.name, value);
				const error = pending?.member('Err');
				if (error) stored?.include('Err', error);
			} else {
				fields.set(entry.name, future.value);
				if (pending) stored?.include(entry.name, pending);
			}
		}
		// A successful parallel try wraps the whole record in one Ok.
		if (successes?.size) {
			const payload = new PendingLambdas();
			payload.include(0, successes);
			stored?.include('Ok', payload);
		}
		const record = this.arena.add({ kind: 'named', name: `$Parallel${expression.id}`, definitionId: `${this.#moduleId}#$Parallel${expression.id}`, declarationKind: 'record', arguments: [], fields });
		return this.arena.future(expression.tryMode ? this.arena.result(record, commonError ?? this.arena.error) : record);
	}

	private resolveTypeArgument(reference: A.TypeReferenceNode): TypeId {
		const context = this.#currentFunction;
		// Explicit arguments in a named function already prefer its binder.
		// Inside a lambda they follow the same lookup as its annotations.
		return this.resolveTypeReference(reference, context?.declaration.kind === 'LambdaExpression' ? undefined : context?.typeParameters);
	}

	private resolveTypeReference(reference: A.TypeReferenceNode, typeParameters?: ReadonlyMap<string, TypeId>): TypeId {
		if (reference.functionType !== undefined) {
			const functionType = reference.functionType;
			this.validateEffects(functionType.effects, reference.span);
			let resolved = this.arena.function(
				functionType.parameters.map(parameter => this.resolveTypeReference(parameter, typeParameters)),
				this.resolveTypeReference(functionType.result, typeParameters),
				[],
				functionType.async,
				functionType.effects,
			);
			if (reference.optional) resolved = this.arena.option(resolved);
			reference.resolvedTypeId = resolved;
			return resolved;
		}
		const binding = this.#signatureTypeBindings?.get(reference.id);
		// The import already reports L4011. Diagnose the original annotation
		// in its declaring module, never again on the synthetic copy.
		if (binding === null) {
			reference.resolvedTypeId = this.arena.error;
			return this.arena.error;
		}
		let typeId = binding === undefined ? typeParameters?.get(reference.name) ?? this.#namedTypes.get(reference.name) : this.#namedTypes.get(binding);
		if (binding === undefined && typeId === undefined) {
			const imported = this.globalScope.lookup(reference.name);
			if (imported?.typeOnly === true) {
				const importedType = this.arena.get(imported.typeId);
				if (importedType.kind === 'foreign') typeId = imported.typeId;
			}
			// Locals and lambdas previously resolved only module types. Allow
			// captured parameters without redirecting an existing reference.
			if (typeParameters === undefined) typeId ??= this.#currentFunction?.typeParameters.get(reference.name);
		}
		const args = reference.arguments.map(item => this.resolveTypeReference(item, typeParameters));
		const unboundName = binding === undefined ? reference.name : undefined;
		if (unboundName === 'List') typeId = args.length === 1 ? this.arena.list(args[0]!) : this.invalidArity(reference, 1, args.length);
		else if (unboundName === 'Map') typeId = args.length === 2 ? this.arena.map(args[0]!, args[1]!) : this.invalidArity(reference, 2, args.length);
		else if (unboundName === 'Set') typeId = args.length === 1 ? this.arena.set(args[0]!) : this.invalidArity(reference, 1, args.length);
		else if (unboundName === 'Option') typeId = args.length === 1 ? this.arena.option(args[0]!) : this.invalidArity(reference, 1, args.length);
		else if (unboundName === 'Result') typeId = args.length === 2 ? this.arena.result(args[0]!, args[1]!) : this.invalidArity(reference, 2, args.length);
		else if (unboundName === 'Validation') typeId = args.length === 2 ? this.arena.result(args[0]!, this.arena.list(args[1]!)) : this.invalidArity(reference, 2, args.length);
		else if (unboundName === '$Tuple') typeId = args.length >= 2 ? this.arena.tuple(args) : this.invalidArity(reference, 2, args.length);
		else if (unboundName === 'Stream') typeId = args.length === 1 ? this.arena.add({ kind: 'named', name: 'Stream', definitionId: 'std:Stream', declarationKind: 'alias', arguments: [args[0]!] }) : this.invalidArity(reference, 1, args.length);
		else if (typeId === undefined) { this.diagnostics.error('L2040', `Unknown type ${reference.name}`, reference.span); typeId = this.arena.error; }
		else if (args.length > 0) {
			const named = this.arena.get(typeId);
			if (named.kind === 'named') {
				const name = binding ?? reference.name;
				const declaration = this.#recordDeclarations.get(name) ?? this.#enumDeclarations.get(name) ?? this.#typeAliasDeclarations.get(name);
				const parameters = declaration?.typeParameters ?? [];
				if (parameters.length !== args.length) this.diagnostics.error('L2041', `${reference.name} expects ${parameters.length} type arguments, received ${args.length}`, reference.span);
				const substitutions = new Map(parameters.map((item, index) => [item.name, args[index] ?? this.arena.error]));
				if ((named.declarationKind === 'record' && named.fields !== undefined) || (named.declarationKind === 'enum' && named.variants !== undefined)) typeId = this.#types.applyNamed(typeId, args, substitutions);
				else typeId = this.arena.add({ ...named, arguments: args, ...(named.fields === undefined ? {} : { fields: new Map([...named.fields].map(([field, fieldType]) => [field, this.substitute(fieldType, substitutions)])) }), ...(named.variants === undefined ? {} : { variants: new Map([...named.variants].map(([variant, values]) => [variant, values.map(value => this.substitute(value, substitutions))])) }), ...(named.underlying === undefined ? {} : { underlying: this.substitute(named.underlying, substitutions) }) });
			}
		}
		const resolvedNamed = this.arena.get(typeId);
		if (resolvedNamed.kind === 'named' && resolvedNamed.declarationKind === 'alias' && resolvedNamed.underlying !== undefined) typeId = resolvedNamed.underlying;

		if (reference.optional) typeId = this.arena.option(typeId);
		reference.resolvedTypeId = typeId; return typeId;
	}

	private containsForeignType(typeId: TypeId): boolean {
		const seen = new Set<TypeId>();
		const pending = [typeId];
		while (pending.length > 0) {
			const id = pending.pop()!;
			if (seen.has(id)) continue;
			seen.add(id);
			const type = this.arena.get(id);
			switch (type.kind) {
				case 'foreign': return true;
				case 'function':
					pending.push(type.result);
					for (const parameter of type.parameters) pending.push(parameter);
					break;
				case 'list': case 'set': pending.push(type.element); break;
				case 'map': pending.push(type.key, type.value); break;
				case 'tuple': for (const item of type.items) pending.push(item); break;
				case 'option': case 'future': pending.push(type.value); break;
				case 'result': pending.push(type.value, type.error); break;
				case 'named':
					for (const argument of type.arguments) pending.push(argument);
					if (type.underlying !== undefined) pending.push(type.underlying);
					break;
			}
		}
		return false;
	}

	private containsOpenEffect(typeId: TypeId): boolean {
		const seen = new Set<TypeId>();
		const pending = [typeId];
		let complete = true;
		while (pending.length > 0) {
			const id = pending.pop()!;
			if (seen.has(id) || this.#noOpenEffect.has(id)) continue;
			seen.add(id);
			const type = this.arena.get(id);
			switch (type.kind) {
				case 'function':
					if (type.effects.includes('*')) return true;
					pending.push(type.result);
					for (const parameter of type.parameters) pending.push(parameter);
					break;
				case 'list': case 'set': pending.push(type.element); break;
				case 'map': pending.push(type.key, type.value); break;
				case 'tuple': for (const item of type.items) pending.push(item); break;
				case 'option': case 'future': pending.push(type.value); break;
				case 'result': pending.push(type.value, type.error); break;
				case 'named': {
					for (const argument of type.arguments) pending.push(argument);
					const base = this.#types.appliedNamedBase(id);
					if (base !== undefined) { pending.push(base); break; }
					if (!this.#declarationsFinalized && !this.#finalizedTypeIds.has(id)) complete = false;
					if (type.underlying !== undefined) pending.push(type.underlying);
					for (const field of type.fields?.values() ?? []) pending.push(field);
					for (const values of type.variants?.values() ?? []) for (const value of values) pending.push(value);
					break;
				}
			}
		}
		// A false result is reusable only when the entire reached graph is
		// finalized. Recursive or forward declarations can still add members.
		if (complete) for (const id of seen) this.#noOpenEffect.add(id);
		return false;
	}

	private safeFfiTypeName(typeId: TypeId, annotation: string, problem: SafeFfiProblem): string {
		return problem === 'depth' ? `${annotation} (Safe FFI descriptor depth exceeds ${maximumSafeFfiDescriptorDepth})` : this.arena.display(typeId);
	}

	private safeFfiProblem(typeId: TypeId, descriptorType = typeId): SafeFfiProblem | undefined {
		if (!this.safeFfiDescriptorDepth(descriptorType)) return 'depth';
		return this.isSafeFfiType(typeId) ? undefined : 'unsafe';
	}

	private safeFfiDescriptorDepth(typeId: TypeId): boolean {
		const pending = [{ id: typeId, depth: 0, exit: false }];
		const active = new Set<TypeId>();
		const deepest = new Map<TypeId, number>();
		while (pending.length > 0) {
			const { id, depth, exit } = pending.pop()!;
			if (exit) { active.delete(id); continue; }
			// Type cycles are rejected by the semantic boundary check below.
			if (active.has(id)) continue;
			if (depth > maximumSafeFfiDescriptorDepth) return false;
			if ((deepest.get(id) ?? -1) >= depth) continue;
			deepest.set(id, depth);
			active.add(id);
			pending.push({ id, depth, exit: true });
			const type = this.arena.get(id);
			const child = (id: TypeId): void => { pending.push({ id, depth: depth + 1, exit: false }); };
			switch (type.kind) {
				case 'list': case 'set': child(type.element); break;
				case 'tuple': for (const item of type.items) child(item); break;
				case 'map': child(type.key); child(type.value); break;
				case 'option': child(type.value); break;
				case 'result': child(type.value); child(type.error); break;
				case 'named':
					if (type.definitionId === 'std:Bytes') break;
					if ((type.declarationKind === 'alias' || type.declarationKind === 'newtype') && type.underlying !== undefined) pending.push({ id: type.underlying, depth, exit: false });
					else if (type.declarationKind === 'record') for (const field of type.fields?.values() ?? []) child(field);
					else if (type.declarationKind === 'enum') for (const values of type.variants?.values() ?? []) for (const value of values) child(value);
					break;
			}
		}
		return true;
	}

	private isSafeFfiType(typeId: TypeId): boolean {
		const active = new Set<TypeId>();
		const pending: { id: TypeId; exit: boolean }[] = [{ id: typeId, exit: false }];
		while (pending.length > 0) {
			const { id, exit } = pending.pop()!;
			if (exit) { active.delete(id); continue; }
			const type = this.arena.get(id);
			if (type.kind === 'primitive') {
				if (type.name === 'Never' || type.name === 'InvalidType') return false;
				continue;
			}
			if (active.has(id)) return false;
			active.add(id);
			pending.push({ id, exit: true });
			const child = (id: TypeId): void => { pending.push({ id, exit: false }); };
			switch (type.kind) {
				case 'function': case 'foreign': case 'typeVariable': return false;
				case 'list': child(type.element); break;
				case 'tuple': for (const item of type.items) child(item); break;
				case 'option': case 'future': child(type.value); break;
				case 'result': child(type.value); child(type.error); break;
				case 'map': if (!this.isSafeFfiPrimitiveKey(type.key)) return false; child(type.value); break;
				case 'set': if (!this.isSafeFfiPrimitiveKey(type.element)) return false; break;
				case 'named':
					if (type.arguments.some(item => this.arena.get(item).kind === 'typeVariable')) return false;
					if (type.underlying !== undefined) child(type.underlying);
					else if (type.fields !== undefined) for (const field of type.fields.values()) child(field);
					else if (type.variants !== undefined) for (const values of type.variants.values()) for (const value of values) child(value);
					else return false;
					break;
			}
		}
		return true;
	}

	private isSafeFfiPrimitiveKey(typeId: TypeId): boolean {
		const type = this.arena.get(typeId);
		return type.kind === 'primitive' && ['String', 'Int', 'BigInt', 'Bool'].includes(type.name);
	}

	private invalidArity(reference: A.TypeReferenceNode, expected: number, actual: number): TypeId { this.diagnostics.error('L2041', `${reference.name} expects ${expected} type arguments, received ${actual}`, reference.span); return this.arena.error; }

	private isAssignable(source: TypeId, target: TypeId): boolean { return this.#types.isAssignable(source, target); }
	private listElementOf(typeId: TypeId | undefined): TypeId | undefined { return this.#types.listElementOf(typeId); }
	private setElementOf(typeId: TypeId | undefined): TypeId | undefined { return this.#types.setElementOf(typeId); }
	private mapKeyOf(typeId: TypeId | undefined): TypeId | undefined { return this.#types.mapKeyOf(typeId); }
	private isMustUse(typeId: TypeId, seen = new Set<TypeId>()): boolean { return this.#types.isMustUse(typeId, seen); }
	private supportsHash(typeId: TypeId, seen = new Set<TypeId>()): boolean { return this.#types.supportsHash(typeId, seen); }
	private containsTypeVariable(typeId: TypeId, seen = new Set<TypeId>()): boolean { return this.#types.containsTypeVariable(typeId, seen); }
	private supportsDerive(typeId: TypeId, derive: 'Debug', seen = new Set<TypeId>()): boolean { return this.#types.supportsDerive(typeId, derive, seen); }
	private supportsJson(typeId: TypeId, seen = new Set<TypeId>()): boolean { return this.#types.supportsJson(typeId, seen); }
	private supportsDerivedEq(typeId: TypeId, owner: TypeId, seen = new Set<TypeId>()): boolean { return this.#types.supportsDerivedEq(typeId, owner, seen); }
	private supportsEq(typeId: TypeId, seen = new Set<TypeId>()): boolean { return this.#types.supportsEq(typeId, seen); }
	private commonType(types: readonly TypeId[], span: SourceSpan): TypeId { return this.#types.commonType(types, span, this.#currentFunction?.typeParameters); }

	private isConstantExpression(expression: A.Expression): boolean {
		switch (expression.kind) {
			case 'LiteralExpression': return true;
			case 'IdentifierExpression': return expression.symbolId !== undefined && this.#symbols.get(expression.symbolId)?.constant === true;
			case 'UnaryExpression': return this.isConstantExpression(expression.operand);
			case 'BinaryExpression': return this.isConstantExpression(expression.left) && this.isConstantExpression(expression.right);
			case 'ListExpression': case 'TupleExpression': return expression.items.every(item => this.isConstantExpression(item));
			case 'RecordExpression': return expression.entries.every(entry => this.isConstantExpression(entry.value));
			case 'ConditionalExpression': return this.isConstantExpression(expression.condition) && this.isConstantExpression(expression.thenExpression) && this.isConstantExpression(expression.elseExpression);
			default: return false;
		}
	}

	private requireBool(typeId: TypeId, span: SourceSpan): void { if (!this.arena.equals(typeId, this.arena.bool)) this.typeMismatch(typeId, this.arena.bool, span); }
	private diagnosticTypeName(type: TypeId): string { return displaySignatureType(this.arena, type, this.#signatureDisplayNames); }
	private typeMismatch(actual: TypeId, expected: TypeId, span: SourceSpan): void {
		const [actualName, expectedName] = displaySignatureMismatch(this.arena, actual, expected, this.#signatureDisplayNames);
		const expectedType = this.arena.get(expected);
		if (actualName === expectedName && expectedType.kind === 'function' && expectedType.typeParameters.length > 0) {
			this.diagnostics.error('L2043', `${actualName} cannot be used as a generic function with type parameters <${expectedType.typeParameters.join(', ')}>`, span);
			return;
		}
		this.diagnostics.error('L2043', `${actualName} cannot be used as ${expectedName}`, span);
	}

	private unify(pattern: TypeId, actual: TypeId, substitutions: Map<string, TypeId>): void { this.#types.unify(pattern, actual, substitutions); }
	private substitute(typeId: TypeId, substitutions: ReadonlyMap<string, TypeId>): TypeId { return this.#types.substitute(typeId, substitutions); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactEnumerableKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const actual = Object.keys(value).sort(compareText);
	const canonicalExpected = [...expected].sort(compareText);
	return actual.length === canonicalExpected.length && actual.every((key, index) => key === canonicalExpected[index]);
}

function isContextualCallablePrimitive(value: unknown): value is ContextualCallablePrimitiveKind {
	return typeof value === 'string' && ['boolean', 'string', 'number', 'bigint', 'undefined'].includes(value);
}

function canonicalContextualCallableResult(value: unknown): ContextualCallableResult | undefined {
	if (!isRecord(value) || typeof value.kind !== 'string') return undefined;
	if (value.kind === 'void' || value.kind === 'external' || value.kind === 'deferred') return hasExactEnumerableKeys(value, ['kind']) ? Object.freeze({ kind: value.kind }) as ContextualCallableResult : undefined;
	if (value.kind === 'callable') {
		if (!hasExactEnumerableKeys(value, ['callable', 'kind']) || !isRecord(value.callable) || !hasExactEnumerableKeys(value.callable, ['parameters', 'result']) || !Array.isArray(value.callable.parameters)) return undefined;
		const parameters: ContextualCallablePrimitiveKind[] = [];
		for (const parameter of value.callable.parameters) {
			if (!isContextualCallablePrimitive(parameter)) return undefined;
			parameters.push(parameter);
		}
		const result = canonicalContextualCallableResult(value.callable.result);
		if (result === undefined || (result.kind !== 'void' && result.kind !== 'value')) return undefined;
		return Object.freeze({ kind: 'callable', callable: Object.freeze({ parameters: Object.freeze(parameters), result }) });
	}
	if (value.kind !== 'value' && value.kind !== 'promise') return undefined;
	if (!hasExactEnumerableKeys(value, ['kind', 'value'])) return undefined;
	if (value.kind === 'promise' && value.value === 'void') return Object.freeze({ kind: 'promise', value: 'void' });
	if (!isContextualCallablePrimitive(value.value)) return undefined;
	return value.kind === 'value'
		? Object.freeze({ kind: 'value', value: value.value })
		: Object.freeze({ kind: 'promise', value: value.value });
}

function callableParameterMatchesContext(native: NativeCallablePrimitiveKind, target: ContextualCallablePrimitiveKind): boolean {
	return native === 'Bool' ? target === 'boolean'
		: native === 'String' ? target === 'string'
			: native === 'Float' ? target === 'number'
				: native === 'BigInt' ? target === 'bigint'
					: native === 'Unit' ? target === 'undefined'
						: false;
}

function callablePrimitiveExternalName(native: NativeCallablePrimitiveKind): ContextualCallablePrimitiveKind | undefined {
	return native === 'Bool' ? 'boolean'
		: native === 'String' ? 'string'
			: native === 'Int' || native === 'Float' ? 'number'
				: native === 'BigInt' ? 'bigint'
					: native === 'Unit' ? 'undefined'
						: undefined;
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function compareSemanticPoint(left: SemanticPoint, right: SemanticPoint): number {
	if (left.usageIndex !== right.usageIndex) return left.usageIndex - right.usageIndex;
	return left.order - right.order;
}

function stableForeignUsage(usage: import('../interop/types.js').ForeignUsage): import('../interop/types.js').ForeignUsageIR {
	const snapshot = usage.foreignType;
	const foreignType: import('../interop/types.js').StableForeignTypeSnapshot = {
		display: snapshot.display,
		category: snapshot.category,
		...(snapshot.canonicalIdentity === undefined ? {} : { canonicalIdentity: snapshot.canonicalIdentity }),
		...(snapshot.primitive === undefined ? {} : { primitive: snapshot.primitive }),
		...(snapshot.mustUse === undefined ? {} : { mustUse: snapshot.mustUse }),
		...(snapshot.origin === undefined ? {} : { origin: snapshot.origin }),
	};
	return {
		kind: usage.kind,
		nodeId: usage.nodeId,
		span: usage.span,
		foreignType,
		...(usage.runtimeImport === undefined ? {} : { runtimeImport: usage.runtimeImport }),
		...(usage.moduleWitness === undefined ? {} : { moduleWitness: usage.moduleWitness }),
		...(usage.receiverMode === undefined ? {} : { receiverMode: usage.receiverMode }),
		...(usage.mayReject === undefined ? {} : { mayReject: usage.mayReject }),
		...(usage.property === undefined ? {} : { property: usage.property }),
		...(usage.bridge === undefined ? {} : { bridge: usage.bridge }),
	};
}

export function checkModule(module: A.ModuleNode, options: TypeCheckerOptions = {}): SemanticModel { return new TypeChecker(options).check(module); }
