import type * as A from '../ast/nodes.js';
import type { SemanticModel } from '../checker/checker.js';
import type { NativeCallableBoundaryDescriptor, NativeCallablePrimitiveKind } from '../interop/types.js';
import type { HirModule } from '../hir/lower.js';
import type { SourceFile, SymbolId, TypeId } from '../source.js';
import { escapeTemplate, javascriptStringLiteral, panicEmitter, safeName } from './helpers.js';
import { BASE_RUNTIME_IMPORT_LINE, runtimeImportLines } from './runtime-imports.js';
import { SourceWriter } from './writer.js';

export interface EmitResult { readonly code: string; readonly map: string; }
interface RepetitionHostEmitBinding { readonly moduleSpecifier: string; readonly exportName: string; }
export interface EmitOptions {
	readonly sourceMap?: boolean;
	readonly sourcesContent?: boolean;
	readonly sourcePath?: string;
	readonly repetitionHost?: RepetitionHostEmitBinding;
	readonly nativeLinks?: { readonly imports: ReadonlySet<string>; readonly exports: ReadonlySet<string> };
}

// Unit must not read a JavaScript identifier that a Virune binding can shadow.
const unitExpression = '(void 0)';
const nativeChildrenProperty = '$viruneChildren';

// Strict-mode binding restrictions do not apply to record keys or exports.
// Keep local symbols distinct from generated references to base runtime imports.
const runtimeBindings = BASE_RUNTIME_IMPORT_LINE.slice(
	BASE_RUNTIME_IMPORT_LINE.indexOf('{') + 1, BASE_RUNTIME_IMPORT_LINE.indexOf('}'),
).trim().split(', ');
const moduleBindings = new Set([...runtimeBindings, 'Intl']);
function moduleBinding(name: string): string {
	return moduleBindings.has(name) ? `$v_${name}` : safeName(name);
}
function nativeBinding(name: string): string {
	return `$virune_native_${name}`;
}
function exportBinding(name: string): string {
	const local = moduleBinding(name);
	const visible = safeName(name);
	return local === visible ? local : `${local} as ${visible}`;
}
const reservedLocals = new Set([...moduleBindings, 'arguments', 'eval', 'implements', 'interface', 'package', 'private', 'protected', 'public', 'enum']);
function localBinding(name: string): string {
	return reservedLocals.has(name) ? `$v_${name}` : safeName(name);
}


export class JavaScriptEmitter {
	readonly #writer: SourceWriter;
	readonly #semantic: SemanticModel;
	readonly #source: SourceFile;
	readonly #outputFile: string;
	readonly #symbolNames = new Map<SymbolId, string>();
	readonly #futureResults = new Map<TypeId, boolean>();
	#marksTasks = false;
	#invokesTasks = false;
	#bindsTasks = false;
	readonly #componentParameterReads = new Map<SymbolId, string>();
	readonly #repetitionReads = new Map<SymbolId, string>();
	readonly #repetitionHost: RepetitionHostEmitBinding | undefined;
	readonly #nativeLinks: EmitOptions['nativeLinks'];
	readonly #sourceMap: boolean;
	#contextName = '$ctx';
	#temporary = 0;
	#currentAsync = false;

	public constructor(hir: HirModule, source: SourceFile, outputFile: string, options: EmitOptions = {}) {
		this.#semantic = hir.semantic;
		this.#source = source;
		this.#outputFile = outputFile;
		this.#repetitionHost = options.repetitionHost;
		this.#nativeLinks = options.nativeLinks;
		this.#sourceMap = options.sourceMap ?? true;
		this.#writer = new SourceWriter(source, outputFile, options.sourcePath ?? source.path, options.sourcesContent ?? true);
		for (const [id, symbol] of hir.semantic.symbols) {
			const local = symbol.kind === 'parameter' || symbol.kind === 'variable';
			this.#symbolNames.set(id, local ? localBinding(symbol.name) : safeName(symbol.name));
		}
	}

	public emit(module: A.ModuleNode): EmitResult {
		this.#moduleDeclarations = module.declarations;
		for (const declaration of module.declarations) {
			if (declaration.kind === 'FunctionDeclaration' && declaration.symbolId !== undefined) {
				const wrapper = declaration.attributes.some(item => item.name === 'jsExport');
				this.#symbolNames.set(declaration.symbolId, wrapper ? `$impl_${safeName(declaration.name)}` : moduleBinding(declaration.name));
			}
		}
		this.emitHeader(module);
		for (const declaration of module.imports) this.emitImport(declaration);
		this.emitExternImports(module.declarations);
		// Declarations are hoisted. Register before any initializer uses them.
		for (const declaration of module.declarations) {
			if (declaration.kind !== 'FunctionDeclaration' || declaration.async || declaration.symbolId === undefined) continue;
			if (this.hasTaskContext(this.#semantic.symbols.get(declaration.symbolId)?.typeId)) {
				this.#marksTasks = true;
				this.#writer.line(`$viruneMarkTask(${this.nameOf(declaration.symbolId, declaration.name)});`);
			}
		}
		if (this.#repetitionHost !== undefined) this.#writer.line(`import * as $viruneRepetitionHostModule from ${JSON.stringify(this.#repetitionHost.moduleSpecifier)};`);
		if (module.imports.length > 0 || module.declarations.some(item => item.kind === 'ExternDeclaration') || this.#repetitionHost !== undefined) this.#writer.line();
		for (const declaration of declarationEmissionOrder(module.declarations)) {
			this.emitDeclaration(declaration);
			this.#writer.line();
		}
		this.emitTaskHelpers();
		const result = this.#writer.result();
		return { code: this.#sourceMap ? `${result.code}//# sourceMappingURL=${this.outputMapName()}\n` : result.code, map: result.map };
	}

	private emitHeader(module: A.ModuleNode): void {
		const hasCallableProjection = (this.#semantic.interop.callableProjections?.length ?? 0) > 0 || (this.#semantic.interop.objectCallableProjections?.length ?? 0) > 0 || this.#semantic.frontendCallableProjections.length > 0;
		for (const line of runtimeImportLines(module, hasCallableProjection)) this.#writer.line(line);
		if (hasCallableProjection) {
			this.#writer.line("const $viruneCallableShimCacheKey = '$virune.callable-shim.cache/v1';");
			this.#writer.line('const $viruneCallableShimObject = ({}).constructor;');
			this.#writer.line('function $viruneProjectCallable($fn, $descriptor, $factory) {');
			this.#writer.indent(() => {
				this.#writer.line('let $cache = $viruneCallableShimObject.getOwnPropertyDescriptor($fn, $viruneCallableShimCacheKey)?.value;');
				this.#writer.line('if ($cache === undefined) {');
				this.#writer.indent(() => {
					this.#writer.line('$cache = [];');
					this.#writer.line('$viruneCallableShimObject.defineProperty($fn, $viruneCallableShimCacheKey, { value: $cache, enumerable: false, configurable: false, writable: false });');
				});
				this.#writer.line('}');
				this.#writer.line('for (const $entry of $cache) if ($entry[0] === $descriptor) return $entry[1];');
				this.#writer.line('const $shim = $factory($fn);');
				this.#writer.line('$cache.push([$descriptor, $shim]);');
				this.#writer.line('return $shim;');
			});
			this.#writer.line('}');
			this.#writer.line();
		}
	}

	private outputMapName(): string { return `${this.#outputFile.split(/[\\/]/u).at(-1) ?? 'module.js'}.map`; }

	// Virune imports can retain the provider's symbol kind. Bind the actual
	// local symbol at the same point where its JavaScript name is emitted.
	private importBinding(name: string): string {
		const local = moduleBinding(name);
		const symbol = this.#semantic.globalScope.lookup(name);
		if (symbol !== undefined) this.#symbolNames.set(symbol.id, local);
		return local;
	}

	private emitImport(declaration: A.ImportDeclaration): void {
		if (declaration.typeOnly) return;
		const source = declaration.sourceKind === 'virune' && declaration.source.endsWith('.virune')
			? declaration.source.slice(0, -7) + '.js'
			: declaration.sourceKind === 'javascript' && declaration.source.endsWith('.interop.ts')
				? declaration.source.slice(0, -3) + '.mjs'
				: declaration.source;
		this.#writer.mark(declaration.span);
		if (declaration.defaultImport !== undefined) {
			this.#writer.line(`import ${this.importBinding(declaration.defaultImport)} from ${JSON.stringify(source)};`);
			if (declaration.public) this.#writer.line(`export { ${exportBinding(declaration.defaultImport)} };`);
			return;
		}
		if (declaration.namespaceImport !== undefined) {
			this.#writer.line(`import * as ${this.importBinding(declaration.namespaceImport)} from ${JSON.stringify(source)};`);
			if (declaration.public) this.#writer.line(`export { ${exportBinding(declaration.namespaceImport)} };`);
			return;
		}
		if (declaration.items.length === 0) { this.#writer.line(`import ${JSON.stringify(source)};`); return; }
		let bindings = declaration.items;
		if (declaration.sourceKind === 'virune' && !declaration.public && bindings.length > 1) {
			// Identical type imports can name one local binding several times.
			// ESM permits only one declaration for that binding.
			const importedByLocal = new Map<string, string>();
			bindings = bindings.filter(item => {
				if (importedByLocal.get(item.local) === item.imported) return false;
				importedByLocal.set(item.local, item.imported);
				return true;
			});
		}
		const exports: string[] = [];
		const wrappers: string[] = [];
		const items = bindings.map(item => {
			// Virune providers export their JavaScript binding, including at re-export edges.
			// External modules retain their original property names.
			const visible = declaration.sourceKind === 'virune' ? safeName(item.imported) : item.imported;
			const native = declaration.sourceKind === 'virune' && this.#nativeLinks?.imports.has(item.local);
			const imported = native ? nativeBinding(item.imported) : visible;
			const local = this.importBinding(item.local);
			if (declaration.public) {
				if (!native) exports.push(exportBinding(item.local));
				else {
					// Keep the JS wrapper under the public name and pass the original
					// implementation on only to Virune callers that need it.
					const alias = safeName(item.local);
					wrappers.push(visible === alias ? visible : `${visible} as ${alias}`);
					if (this.#nativeLinks?.exports.has(item.local)) exports.push(`${local} as ${nativeBinding(item.local)}`);
				}
			}
			return imported === local ? imported : `${imported} as ${local}`;
		}).join(', ');
		this.#writer.line(`import { ${items} } from ${JSON.stringify(source)};`);
		if (exports.length > 0) this.#writer.line(`export { ${exports.join(', ')} };`);
		if (wrappers.length > 0) this.#writer.line(`export { ${wrappers.join(', ')} } from ${JSON.stringify(source)};`);
	}

	private emitExternImports(declarations: readonly A.Declaration[]): void {
		let index = 0;
		for (const declaration of declarations) {
			if (declaration.kind !== 'ExternDeclaration') continue;
			this.#writer.line(`import * as $ffi${index} from ${JSON.stringify(declaration.module)};`);
			index++;
		}
	}

	private emitDeclaration(declaration: A.Declaration): void {
		this.#writer.mark(declaration.span, 'name' in declaration ? declaration.name : undefined);
		switch (declaration.kind) {
			case 'FunctionDeclaration': this.emitFunction(declaration); break;
			case 'ComponentDeclaration': this.emitComponent(declaration); break;
			case 'RecordDeclaration': this.emitRecordDeclaration(declaration); break;
			case 'EnumDeclaration': this.emitEnumDeclaration(declaration); break;
			case 'NewtypeDeclaration': this.emitNewtypeDeclaration(declaration); break;
			case 'TypeAliasDeclaration': this.#writer.line(`// type ${declaration.name} is erased during JavaScript emission.`); break;
			case 'ExternDeclaration': this.emitExternDeclaration(declaration); break;
			case 'TestDeclaration': this.emitTest(declaration); break;
			case 'TopLevelLetDeclaration': {
				const prefix = this.moduleExported(declaration) ? 'export ' : this.exportPrefix(declaration.attributes);
				const name = this.nameOf(declaration.symbolId, declaration.name);
				const visible = safeName(declaration.name);
				const alias = prefix !== '' && name !== visible;
				// Initializers and synchronous lambdas defined here have no enclosing $ctx.
				const value = this.expression(declaration.value, 'rootTaskContext()');
				this.#writer.line(`${alias ? '' : prefix}const ${name} = ${value};`);
				if (alias) this.#writer.line(`export { ${name} as ${visible} };`);
				break;
			}
		}
	}

	private emitRecordDeclaration(declaration: A.RecordDeclaration): void {
		this.#writer.line(`// record ${declaration.name}`);
		if (this.moduleExported(declaration)) this.#writer.line(`export const ${safeName(declaration.name)} = Object.freeze({ name: ${JSON.stringify(declaration.name)}, typeId: ${JSON.stringify(this.declarationTypeId(declaration.symbolId, declaration.definitionId ?? declaration.name))} });`);
	}

	private emitEnumDeclaration(declaration: A.EnumDeclaration): void {
		// A source binding named Object can be initialized after a hoisted enum.
		// Resolve the constructor from a literal, as for pattern intrinsics.
		this.#writer.line(`// enum ${declaration.name}`);
		for (const variant of declaration.variants) {
			const prefix = this.moduleExported(declaration) ? 'export ' : '';
			const name = this.nameOf(variant.symbolId, variant.name);
			if (variant.values.length === 0) this.#writer.line(`${prefix}const ${name} = ({}).constructor.freeze(makeVariant(${JSON.stringify(variant.name)}, [], ${JSON.stringify(this.declarationTypeId(declaration.symbolId, declaration.definitionId ?? declaration.name))}));`);
			else {
				const args = variant.values.map((_, index) => `$value${index}`).join(', ');
				this.#writer.line(`${prefix}function ${name}(${args}) { return makeVariant(${JSON.stringify(variant.name)}, [${args}], ${JSON.stringify(this.declarationTypeId(declaration.symbolId, declaration.definitionId ?? declaration.name))}); }`);
			}
		}
		this.#writer.line(`${this.moduleExported(declaration) ? 'export ' : ''}const ${safeName(declaration.name)} = ({}).constructor.freeze({ ${declaration.variants.map(variant => safeName(variant.name)).join(', ')} });`);
	}

	private emitNewtypeDeclaration(declaration: A.NewtypeDeclaration): void {
		const prefix = this.moduleExported(declaration) ? 'export ' : '';
		this.#writer.line(`${prefix}const ${safeName(declaration.name)} = Object.freeze({ create: value => value });`);
	}

	private emitFunction(declaration: A.FunctionDeclaration): void {
		const jsExport = declaration.attributes.some(item => item.name === 'jsExport');
		const alias = this.moduleExported(declaration) && moduleBindings.has(declaration.name);
		const prefix = this.moduleExported(declaration) && !jsExport && !alias ? 'export ' : '';
		const asyncKeyword = declaration.async ? 'async ' : '';
		const name = this.nameOf(declaration.symbolId, declaration.name);
		const parameters = declaration.parameters.map(parameter => this.nameOf(parameter.symbolId, parameter.name));
		parameters.push('$ctx = rootTaskContext()');
		this.#writer.line(`${prefix}${asyncKeyword}function ${name}(${parameters.join(', ')}) {`);
		const previousAsync = this.#currentAsync;
		const previousContextName = this.#contextName;
		this.#currentAsync = declaration.async;
		this.#contextName = '$ctx';
		this.#writer.indent(() => {
			this.#writer.line('try {');
			this.#writer.indent(() => {
				if (declaration.expressionBody) this.#writer.line(`return ${this.expression(declaration.body as A.Expression)};`);
				else this.emitCallableBody(declaration.body as A.BlockStatement);
			});
			this.#writer.line('} catch ($error) {');
			this.#writer.indent(() => {
				this.#writer.line('if (isPropagation($error)) return $error.value;');
				this.#writer.line('throw $error;');
			});
			this.#writer.line('}');
		});
		this.#writer.line('}');
		this.#currentAsync = previousAsync;
		this.#contextName = previousContextName;
		if (jsExport) {
			this.emitJsExportWrapper(declaration, name);
			if (this.#nativeLinks?.exports.has(declaration.name)) this.#writer.line(`export { ${name} as ${nativeBinding(declaration.name)} };`);
		}
		if (alias) this.#writer.line(`export { ${exportBinding(declaration.name)} };`);
	}

	private emitComponent(declaration: A.ComponentDeclaration): void {
		const prefix = this.moduleExported(declaration) ? 'export ' : '';
		const name = this.nameOf(declaration.symbolId, declaration.name);
		this.#componentParameterReads.clear();
		for (const parameter of declaration.parameters) {
			if (parameter.symbolId === undefined) return panicEmitter(`Component parameter ${parameter.name} reached emission without a symbol`);
			this.#componentParameterReads.set(parameter.symbolId, `$viruneValidateSafeFfiValue($props[${javascriptStringLiteral(parameter.name)}], ${this.safeFfiBoundary(this.typeDescriptor(parameter.type))}, ${javascriptStringLiteral(`$.${parameter.name}`)})`);
		}
		const previousAsync = this.#currentAsync;
		const previousContextName = this.#contextName;
		this.#currentAsync = false;
		this.#contextName = '$ctx';
		this.#writer.line(`${prefix}function ${name}($props) {`);
		this.#writer.indent(() => {
			this.#writer.line('const $ctx = rootTaskContext();');
			this.#writer.line('try {');
			this.#writer.indent(() => this.emitCallableBody(declaration.body));
			this.#writer.line('} catch ($error) {');
			this.#writer.indent(() => {
				this.#writer.line('if (isPropagation($error)) return $error.value;');
				this.#writer.line('throw $error;');
			});
			this.#writer.line('}');
		});
		this.#writer.line('}');
		this.#currentAsync = previousAsync;
		this.#contextName = previousContextName;
		this.#componentParameterReads.clear();
	}

	private emitJsExportWrapper(declaration: A.FunctionDeclaration, implementationName: string): void {
		const rawParameters = declaration.parameters.map(parameter => `$js_${safeName(parameter.name)}`);
		this.#writer.line(`${moduleBindings.has(declaration.name) ? '' : 'export '}${declaration.async ? 'async ' : ''}function ${moduleBinding(declaration.name)}(${rawParameters.join(', ')}) {`);
		this.#writer.indent(() => {
			const validated = declaration.parameters.map((parameter, index) => {
				const local = `$arg_${safeName(parameter.name)}`;
				this.#writer.line(`const ${local} = $viruneValidateSafeFfiValue(${rawParameters[index]}, ${this.safeFfiBoundary(this.typeDescriptor(parameter.type))}, ${javascriptStringLiteral(`$.${parameter.name}`)});`);
				return local;
			});
			const call = `${implementationName}(${[...validated, 'rootTaskContext()'].join(', ')})`;
			this.#writer.line(`return $viruneEncodeSafeFfiValue(${declaration.async ? `await ${call}` : call}, ${this.safeFfiBoundary(this.typeDescriptor(declaration.returnType))});`);
		});
		this.#writer.line('}');
	}

	private emitExternDeclaration(declaration: A.ExternDeclaration): void {
		const externIndex = this.externIndex(declaration);
		for (const fn of declaration.functions) {
			const name = this.nameOf(fn.symbolId, fn.name);
			const args = fn.parameters.map(parameter => this.nameOf(parameter.symbolId, parameter.name));
			if (fn.async) args.push('$ctx = rootTaskContext()');
			const encoded = fn.parameters.map(parameter => declaration.unsafe
				? `encodeFfiValue(${this.nameOf(parameter.symbolId, parameter.name)}, ${this.typeDescriptor(parameter.type)})`
				: `$viruneEncodeSafeFfiValue(${this.nameOf(parameter.symbolId, parameter.name)}, ${this.safeFfiBoundary(this.typeDescriptor(parameter.type))})`);
			const optionalCount = [...fn.parameters].reverse().findIndex(parameter => !parameter.optional);
			const trailingOptional = optionalCount < 0 ? fn.parameters.length : optionalCount;
			const encodedArguments = encoded.join(', ');
			const requiredCount = fn.parameters.length - trailingOptional;
			const foreignMember = `$ffi${externIndex}[${javascriptStringLiteral(fn.jsName)}]`;
			const directCall = `${foreignMember}(${encodedArguments})`;
			const spreadCall = `${foreignMember}(...$args)`;
			// A parameter or a module binding can shadow the JavaScript name undefined.
			const argumentSetup = `const $args = [${encodedArguments}]; while ($args.length > ${requiredCount} && $args[$args.length - 1] === void 0) $args.pop();`;
			if (declaration.unsafe) {
				const body = trailingOptional === 0 ? `{ return ${directCall}; }` : `{ ${argumentSetup} return ${spreadCall}; }`;
				this.#writer.line(`${fn.async ? 'async ' : ''}function ${name}(${args.join(', ')}) ${body}`);
				continue;
			}
			const descriptor = this.safeExternResultDescriptor(fn);
			if (fn.async) {
				const operation = trailingOptional === 0 ? `() => ${directCall}` : `() => { ${argumentSetup} return ${spreadCall}; }`;
				this.#writer.line(`async function ${name}(${args.join(', ')}) { return safeCallAsync(${operation}, $value => $viruneValidateSafeFfiValue($value, ${descriptor}, '$')); }`);
			} else {
				const directValidated = `$viruneValidateSafeFfiValue(${directCall}, ${descriptor}, '$')`;
				const spreadValidated = `$viruneValidateSafeFfiValue(${spreadCall}, ${descriptor}, '$')`;
				const operation = trailingOptional === 0 ? `() => ${directValidated}` : `() => { ${argumentSetup} return ${spreadValidated}; }`;
				this.#writer.line(`function ${name}(${args.join(', ')}) { return safeCall(${operation}); }`);
			}
		}
	}

	private safeExternResultDescriptor(fn: A.ExternFunctionNode): string {
		// The declared spelling can be a local or imported alias. Use the same
		// resolved Result that the checker validated at the Safe boundary.
		const id = fn.returnType.resolvedTypeId;
		if (id === undefined) return panicEmitter(`Safe extern ${fn.name} has no checked return type`);
		const declared = this.#semantic.arena.get(id);
		const result = declared.kind === 'future' ? this.#semantic.arena.get(declared.value) : declared;
		if (result.kind !== 'result') return panicEmitter(`Safe extern ${fn.name} has no checked Result payload`);
		return this.safeFfiBoundary(this.typeDescriptorFromTypeId(result.value));
	}

	private externIndex(target: A.ExternDeclaration): number {
		let index = 0;
		for (const declaration of this.currentModuleDeclarations()) {
			if (declaration === target) return index;
			if (declaration.kind === 'ExternDeclaration') index++;
		}
		return index;
	}
	#moduleDeclarations: readonly A.Declaration[] = [];
	private currentModuleDeclarations(): readonly A.Declaration[] { return this.#moduleDeclarations; }

	private emitTest(declaration: A.TestDeclaration): void {
		this.#writer.line(`test(${JSON.stringify(declaration.name)}, ${declaration.async ? 'async ' : ''}() => {`);
		const previousAsync = this.#currentAsync; this.#currentAsync = declaration.async;
		this.#writer.indent(() => {
			this.#writer.line('const $ctx = rootTaskContext();');
			this.emitCallableBody(declaration.body);
		});
		this.#currentAsync = previousAsync;
		this.#writer.line('});');
	}

	private emitCallableBody(block: A.BlockStatement): void {
		if (!registersDefer(block)) return this.emitBlock(block);
		const stack = `$defers${this.#temporary++}`;
		const primary = `$primary${this.#temporary++}`;
		this.#writer.line(`const ${stack} = [];`);
		this.#writer.line(`let ${primary};`);
		this.#writer.line('try {');
		this.#writer.indent(() => this.emitBlock(block, stack));
		this.#writer.line('} catch ($error) {');
		this.#writer.indent(() => { this.#writer.line(`${primary} = $error;`); this.#writer.line('throw $error;'); });
		this.#writer.line('} finally {');
		this.#writer.indent(() => this.#writer.line(this.cleanupStatement(stack, primary, this.#currentAsync)));
		this.#writer.line('}');
	}

	private cleanupStatement(stack: string, primary: string, async: boolean): string {
		// Empty cleanup stacks must not create a suspension point.
		return async ? `if (${stack}.length !== 0) await runDefersAsync(${stack}, ${primary});` : `runDefers(${stack}, ${primary});`;
	}

	private emitBlock(block: A.BlockStatement, deferStack?: string): void {
		for (const statement of block.statements) this.emitStatement(statement, deferStack);
	}

	private emitStatement(statement: A.Statement, deferStack?: string): void {
		this.#writer.mark(statement.span);
		switch (statement.kind) {
			case 'LetStatement': this.#writer.line(`${statement.mutable ? 'let' : 'const'} ${this.nameOf(statement.symbolId, statement.name)} = ${this.expression(statement.value)};`); break;
			case 'ReturnStatement': this.#writer.line(this.returnStatement(statement)); break;
			case 'IfStatement': this.emitIf(statement, deferStack); break;
			case 'ForStatement': {
				this.#writer.line(`for (const ${this.nameOf(statement.symbolId, statement.name)} of ${this.expression(statement.iterable)}) {`);
				this.#writer.indent(() => this.emitBlock(statement.body, deferStack)); this.#writer.line('}'); break;
			}
			case 'WhileStatement': this.#writer.line(this.whileHeader(statement.condition, this.#contextName)); this.#writer.indent(() => this.emitBlock(statement.body, deferStack)); this.#writer.line('}'); break;
			case 'AssignmentStatement':
				if (statement.invalidTarget !== undefined) throw new Error('Invalid assignment target reached JavaScript emission');
				this.#writer.line(`${this.nameOf(statement.targetSymbolId, statement.name)} = ${this.expression(statement.value)};`);
				break;
			case 'MemberAssignmentStatement':
				if (statement.foreignWrite !== true) throw new Error('Unproven writable facet reached JavaScript emission');
				this.#writer.line(`${this.expression(statement.target)}[${javascriptStringLiteral(statement.field)}] = ${this.expression(statement.value)};`);
				break;
			case 'IndexAssignmentStatement':
				if (statement.foreignWrite !== true) throw new Error('Unproven writable facet reached JavaScript emission');
				this.#writer.line(`${this.expression(statement.target)}[${this.expression(statement.index)}] = ${this.expression(statement.value)};`);
				break;
			case 'DeferStatement': {
				if (deferStack === undefined) throw new Error('defer emitted outside a callable cleanup scope');
				this.#writer.line(`${deferStack}.push(${this.#currentAsync ? 'async ' : ''}() => ${this.expression(statement.expression)});`);
				break;
			}
			case 'BreakStatement': this.#writer.line('break;'); break;
			case 'ContinueStatement': this.#writer.line('continue;'); break;
			case 'DiscardStatement': this.#writer.line(`void ${this.expression(statement.expression)};`); break;
			case 'ExpressionStatement': this.#writer.line(`${this.expression(statement.expression)};`); break;
		}
	}

	private emitIf(statement: A.IfStatement, deferStack?: string): void {
		this.#writer.line(`if (${this.expression(statement.condition)}) {`); this.#writer.indent(() => this.emitBlock(statement.thenBlock, deferStack));
		if (statement.elseBranch === undefined) this.#writer.line('}');
		else if (statement.elseBranch.kind === 'BlockStatement') { this.#writer.line('} else {'); this.#writer.indent(() => this.emitBlock(statement.elseBranch as A.BlockStatement, deferStack)); this.#writer.line('}'); }
		else { this.#writer.line('} else {'); this.#writer.indent(() => this.emitIf(statement.elseBranch as A.IfStatement, deferStack)); this.#writer.line('}'); }
	}

	private returnStatement(statement: A.ReturnStatement, contextName = this.#contextName): string {
		const value = statement.value === undefined ? unitExpression : this.expression(statement.value, contextName);
		return `return ${value};`;
	}

	private expression(expression: A.Expression, contextName = this.#contextName): string {
		const raw = this.expressionRaw(expression, contextName);
		switch (expression.foreignBridge) {
			case 'string': return `checkForeignString(${raw})`;
			case 'bool': return `checkForeignBool(${raw})`;
			case 'float': return `checkForeignFloat(${raw})`;
			case 'bigint': return `checkForeignBigInt(${raw})`;
			case 'unit': return `(${raw}, ${unitExpression})`;
			case 'unknown': return `$viruneValidateSafeFfiValue(${raw}, ${this.safeFfiBoundary(`{ kind: 'unknown' }`)})`;
			default: return raw;
		}
	}

	private expressionRaw(expression: A.Expression, contextName = this.#contextName): string {
		switch (expression.kind) {
			case 'LiteralExpression': return this.literal(expression);
			case 'IdentifierExpression': return this.identifier(expression);
			case 'WildcardExpression': return 'undefined';
			case 'CallExpression': return this.call(expression, contextName);
			case 'FieldExpression': return this.field(expression, contextName);
			case 'IndexExpression':
				if (expression.foreignIndex !== true) return panicEmitter('IndexExpression reached emission without a checked index facet');
				return `${this.expression(expression.target, contextName)}[${this.expression(expression.index, contextName)}]`;
			case 'BinaryExpression': return this.binary(expression, contextName);
			case 'UnaryExpression': return expression.operator === '-' && expression.inferredTypeId === this.#semantic.arena.int ? `intNegate(${this.expression(expression.operand, contextName)})` : `(${expression.operator}${this.expression(expression.operand, contextName)})`;
			case 'PipelineExpression': return panicEmitter('PipelineExpression should be lowered before emission');
			case 'TryExpression': return `propagate(${this.expression(expression.operand, contextName)})`;
			case 'AwaitExpression': return `(await ${this.expression(expression.operand, contextName)})`;
			case 'RecordExpression': { const type = expression.inferredTypeId === undefined ? undefined : this.#semantic.arena.get(expression.inferredTypeId); const typeId = type?.kind === 'named' ? type.definitionId : expression.name; return `makeRecord({ ${expression.entries.map(entry => `${safeName(entry.name)}: ${this.expression(entry.value, contextName)}`).join(', ')} }, ${javascriptStringLiteral(typeId)})`; }
			case 'RecordUpdateExpression': return `updateRecord(${this.expression(expression.base, contextName)}, { ${expression.entries.map(entry => `${safeName(entry.name)}: ${this.expression(entry.value, contextName)}`).join(', ')} })`;
			case 'ContextualAggregateExpression': return this.contextualAggregate(expression, contextName);
			case 'ListExpression': return `[${expression.items.map(item => this.expression(item, contextName)).join(', ')}]`;
			case 'TupleExpression': return `[${expression.items.map(item => this.expression(item, contextName)).join(', ')}]`;
			case 'ConditionalExpression': return `(${this.expression(expression.condition, contextName)} ? ${this.expression(expression.thenExpression, contextName)} : ${this.expression(expression.elseExpression, contextName)})`;
			case 'MatchExpression': return this.match(expression, contextName);
			case 'LambdaExpression': return this.lambdaExpression(expression, contextName);
			case 'ParallelExpression': return this.parallelExpression(expression, contextName);
			case 'ViewExpression': return this.viewBlockExpression(expression.body, contextName);
		}
	}

	private viewBlockExpression(block: A.ViewBlock, contextName: string): string {
		if (block.children.length === 1) return this.viewChildExpression(block.children[0]!, contextName);
		return `<>${block.children.map(child => this.viewChild(child, contextName)).join('')}</>`;
	}

	private viewBlockContents(block: A.ViewBlock, contextName: string): string {
		return block.children.map(child => this.viewChild(child, contextName)).join('');
	}

	private viewChild(child: A.ViewChild, contextName: string): string {
		switch (child.kind) {
			case 'ViewTextChild': return `{${javascriptStringLiteral(child.value)}}`;
			case 'ViewExpressionChild': return `{${this.expression(child.expression, contextName)}}`;
			case 'ViewChildrenSlot': return `{${this.nativeChildrenSlotExpression()}}`;
			case 'ViewElement': return this.viewElement(child, contextName);
			case 'ViewConditional': return `{${this.viewConditionalExpression(child, contextName)}}`;
			case 'ViewRepetition': return `{${this.viewRepetitionExpression(child)}}`;
		}
	}

	private viewChildExpression(child: A.ViewChild, contextName: string): string {
		switch (child.kind) {
			case 'ViewTextChild': return javascriptStringLiteral(child.value);
			case 'ViewExpressionChild': return this.expression(child.expression, contextName);
			case 'ViewChildrenSlot': return this.nativeChildrenSlotExpression();
			case 'ViewElement': return this.viewElement(child, contextName);
			case 'ViewConditional': return `(${this.viewConditionalExpression(child, contextName)})`;
			case 'ViewRepetition': return this.viewRepetitionExpression(child);
		}
	}

	private nativeChildrenSlotExpression(): string {
		return `(() => { const $slot = $props[${javascriptStringLiteral(nativeChildrenProperty)}]; return $slot === undefined ? <></> : $slot(); })()`;
	}

	private viewElement(element: A.ViewElement, contextName: string): string {
		const root = element.tag[0];
		const symbol = root === undefined ? undefined : this.#semantic.globalScope.lookup(root);
		const native = element.tag.length === 1 && symbol?.kind === 'component';
		const tag = symbol !== undefined && (symbol.kind === 'import' || native)
			? [this.nameOf(symbol.id, symbol.name), ...element.tag.slice(1)].join('.')
			: element.tag.join('.');
		const properties = element.properties.map((property, propertyIndex) => `${property.name}={${native ? this.nativeComponentPropertyValue(property.value, contextName) : this.frontendViewPropertyValue(element.id, propertyIndex, property, contextName)}}`);
		if (native && element.children !== undefined) properties.push(`${nativeChildrenProperty}={() => ${this.viewBlockExpression(element.children, contextName)}}`);
		const attributes = properties.length === 0 ? '' : ` ${properties.join(' ')}`;
		if (element.children === undefined || native) return `<${tag}${attributes} />`;
		return `<${tag}${attributes}>${this.viewBlockContents(element.children, contextName)}</${tag}>`;
	}

	private frontendViewPropertyValue(elementId: number, propertyIndex: number, property: A.ViewProperty, contextName: string): string {
		const projection = this.#semantic.frontendCallableProjections.find(item => item.viewElementNodeId === elementId && item.propertyIndex === propertyIndex && item.property === property.name);
		if (projection?.viewCallback !== undefined) {
			if (property.value.kind !== 'LambdaExpression' || !property.value.expressionBody || property.value.body.kind !== 'ViewExpression') return panicEmitter('View callback projection reached emission without a direct View lambda');
			const raw = this.lambdaExpression(property.value, contextName, true);
			return this.frontendViewCallbackProjection(raw, projection.viewCallback);
		}
		const descriptor = projection?.descriptor;
		const projectedSyncExternal = property.value.kind === 'LambdaExpression' && descriptor?.async === false;
		const raw = projectedSyncExternal ? this.lambdaExpression(property.value, contextName, true) : this.expression(property.value, contextName);
		return descriptor === undefined ? raw : this.callableProjection(raw, descriptor);
	}

	private nativeComponentPropertyValue(expression: A.Expression, contextName: string): string {
		const value = this.expression(expression, contextName);
		const typeId = expression.inferredTypeId;
		if (typeId === undefined) return value;
		const type = this.#semantic.arena.get(typeId);
		if (type.kind !== 'named' || type.declarationKind !== 'record') return value;
		return `encodeFfiValue(${value}, ${this.safeFfiBoundary(this.typeDescriptorFromTypeId(typeId))})`;
	}

	private viewConditionalExpression(conditional: A.ViewConditional, contextName: string): string {
		const thenBranch = this.viewBlockExpression(conditional.thenBlock, contextName);
		const elseBranch = conditional.elseBranch === undefined
			? '<></>'
			: conditional.elseBranch.kind === 'ViewBlock'
				? this.viewBlockExpression(conditional.elseBranch, contextName)
				: `(${this.viewConditionalExpression(conditional.elseBranch, contextName)})`;
		return `${this.expression(conditional.condition, contextName)} ? ${thenBranch} : ${elseBranch}`;
	}

	private checkedViewRepetitionEvidence(repetition: A.ViewRepetition): A.ViewRepetitionEvidence {
		const evidence = repetition.checkedEvidence;
		if (evidence === undefined || (repetition.indexName === undefined) !== (evidence.indexSymbolId === undefined)) return panicEmitter('View repetition reached emission without matching checked repetition evidence');
		return evidence;
	}

	private viewRepetitionExpression(repetition: A.ViewRepetition): string {
		this.checkedViewRepetitionEvidence(repetition);
		if (this.#repetitionHost === undefined) return panicEmitter('View repetition reached emission without a project Repetition Host binding');
		return this.hostViewRepetitionExpression(repetition);
	}

	private hostViewRepetitionExpression(repetition: A.ViewRepetition): string {
		const evidence = this.checkedViewRepetitionEvidence(repetition);
		const identity = repetition.identity;
		if (this.#repetitionHost === undefined) return panicEmitter('Host View repetition reached emission without Host binding');
		const identityType = identity.inferredTypeId === undefined ? undefined : this.#semantic.arena.get(identity.inferredTypeId);
		if (identityType?.kind !== 'primitive' || (identityType.name !== 'String' && identityType.name !== 'Int')) return panicEmitter('Host View repetition identity reached emission without checked String or Int evidence');

		const sourceName = `$viewSource${this.#temporary++}`;
		const lengthName = `$viewLength${this.#temporary++}`;
		const sourceIndexName = `$viewIndex${this.#temporary++}`;
		const itemName = this.nameOf(evidence.itemSymbolId, repetition.itemName);
		const indexName = repetition.indexName === undefined ? undefined : this.nameOf(evidence.indexSymbolId, repetition.indexName);
		const identitySeenName = `$viewIdentitySeen${this.#temporary++}`;
		const identityName = `$viewIdentity${this.#temporary++}`;
		const entriesName = `$viewEntries${this.#temporary++}`;
		const snapshotContextName = `$viewSnapshotCtx${this.#temporary++}`;
		const readValueName = `$viewReadValue${this.#temporary++}`;
		const readIndexName = `$viewReadIndex${this.#temporary++}`;
		const groupIdentityName = `$viewGroupIdentity${this.#temporary++}`;
		const bodyContextName = `$viewBodyCtx${this.#temporary++}`;
		const tag = identityType.name === 'String' ? 's:' : 'i:';

		const lines = [
			`$viruneRepetitionHostModule[${javascriptStringLiteral(this.#repetitionHost.exportName)}](`,
			'\t() => {',
			`\t\tconst ${snapshotContextName} = rootTaskContext();`,
			`\t\tconst ${sourceName} = ${this.expression(repetition.source, snapshotContextName)};`,
			`\t\tconst ${lengthName} = ${sourceName}.length;`,
			`\t\tconst ${identitySeenName} = new Set();`,
			`\t\tconst ${entriesName} = [];`,
			`\t\tfor (let ${sourceIndexName} = 0; ${sourceIndexName} < ${lengthName}; ${sourceIndexName}++) {`,
		];
		if (evidence.sourceKind === 'external-array') lines.push(`\t\t\tif (!Object.prototype.hasOwnProperty.call(${sourceName}, ${sourceIndexName})) continue;`);
		lines.push(`\t\t\tconst ${itemName} = ${sourceName}[${sourceIndexName}];`);
		if (indexName !== undefined) lines.push(`\t\t\tconst ${indexName} = ${sourceIndexName};`);
		lines.push(`\t\t\tconst ${identityName} = ${javascriptStringLiteral(tag)} + (${this.expression(identity, snapshotContextName)});`);
		lines.push(`\t\t\tif (${identitySeenName}.has(${identityName})) throw new Error('Duplicate View repetition identity');`);
		lines.push(`\t\t\t${identitySeenName}.add(${identityName});`);
		lines.push(`\t\t\t${entriesName}.push({ id: ${identityName}, index: ${sourceIndexName}, value: ${itemName} });`);
		lines.push('\t\t}', `\t\treturn ${entriesName};`, '\t},');

		const previousItem = this.#repetitionReads.get(evidence.itemSymbolId);
		const hadItem = this.#repetitionReads.has(evidence.itemSymbolId);
		this.#repetitionReads.set(evidence.itemSymbolId, `${readValueName}()`);
		let previousIndex: string | undefined;
		let hadIndex = false;
		if (evidence.indexSymbolId !== undefined) {
			previousIndex = this.#repetitionReads.get(evidence.indexSymbolId);
			hadIndex = this.#repetitionReads.has(evidence.indexSymbolId);
			this.#repetitionReads.set(evidence.indexSymbolId, `${readIndexName}()`);
		}
		const body = this.viewBlockExpression(repetition.body, bodyContextName);
		if (hadItem) this.#repetitionReads.set(evidence.itemSymbolId, previousItem!);
		else this.#repetitionReads.delete(evidence.itemSymbolId);
		if (evidence.indexSymbolId !== undefined) {
			if (hadIndex) this.#repetitionReads.set(evidence.indexSymbolId, previousIndex!);
			else this.#repetitionReads.delete(evidence.indexSymbolId);
		}

		lines.push(
			`\t(${readValueName}, ${readIndexName}, ${groupIdentityName}) => {`,
			`\t\tconst ${bodyContextName} = rootTaskContext();`,
			`\t\treturn ${body};`,
			'\t},',
			')',
		);
		return lines.join('\n');
	}

	private contextualAggregate(expression: A.ContextualAggregateExpression, contextName: string): string {
		if (expression.foreignObject !== true) return panicEmitter('ContextualAggregateExpression reached emission without a checked aggregate facet');
		const entries = expression.entries.map((entry, index) => {
			const projection = this.#semantic.interop.objectCallableProjections?.find(item => item.objectNodeId === expression.id && item.entryIndex === index && item.property === entry.name);
			const projectedSyncExternal = entry.value.kind === 'LambdaExpression' && projection?.descriptor.version === 'virune-callable-shim/v2' && projection.descriptor.async === false;
			const raw = projectedSyncExternal ? this.lambdaExpression(entry.value, contextName, true) : this.expression(entry.value, contextName);
			const value = projection === undefined ? raw : this.callableProjection(raw, projection.descriptor);
			return `[${javascriptStringLiteral(entry.name)}]: ${value}`;
		});
		return `({ ${entries.join(', ')} })`;
	}

	private lambdaExpression(expression: A.LambdaExpression, outerContextName: string, forceProjectedSyncExternal = false): string {
		const parameters = expression.parameters.map(parameter => this.nameOf(parameter.symbolId, parameter.name));
		const projectedSyncExternal = !expression.async && (forceProjectedSyncExternal || this.#semantic.interop.callableProjections?.some(item => item.nodeId === expression.id && item.descriptor.async === false) === true);
		const ownsContext = expression.async || projectedSyncExternal || this.hasTaskContext(expression.inferredTypeId);
		const contextName = ownsContext ? `$lambdaCtx${this.#temporary++}` : outerContextName;
		if (ownsContext) parameters.push(`${contextName} = ${expression.async || projectedSyncExternal ? 'rootTaskContext()' : outerContextName}`);
		const lines: string[] = [`${expression.async ? 'async ' : ''}(${parameters.join(', ')}) => {`, '\ttry {'];
		if (expression.expressionBody) lines.push(...this.inlineScope(2, () => [`\t\treturn ${this.expression(expression.body as A.Expression, contextName)};`]));
		else lines.push(...this.inlineCallableBody(expression.body as A.BlockStatement, contextName, expression.async, 2));
		lines.push('\t} catch ($error) {', '\t\tif (isPropagation($error)) return $error.value;', '\t\tthrow $error;', '\t}', '}');
		const value = `(${lines.join('\n')})`;
		if (expression.async || !ownsContext || projectedSyncExternal) return value;
		this.#marksTasks = true;
		return `$viruneMarkTask(${value})`;
	}

	private inlineCallableBody(block: A.BlockStatement, contextName: string, async: boolean, indent: number): string[] {
		if (!registersDefer(block)) return this.inlineBlock(block, contextName, async, indent);
		const prefix = '\t'.repeat(indent);
		const stack = `$lambdaDefers${this.#temporary++}`;
		const primary = `$lambdaPrimary${this.#temporary++}`;
		const lines = [`${prefix}const ${stack} = [];`, `${prefix}let ${primary};`, `${prefix}try {`];
		lines.push(...this.inlineBlock(block, contextName, async, indent + 1, stack));
		lines.push(`${prefix}} catch ($error) {`, `${prefix}\t${primary} = $error;`, `${prefix}\tthrow $error;`, `${prefix}} finally {`, `${prefix}\t${this.cleanupStatement(stack, primary, async)}`, `${prefix}}`);
		return lines;
	}

	private inlineBlock(block: A.BlockStatement, contextName: string, async: boolean, indent: number, deferStack?: string): string[] {
		return this.inlineScope(indent, () => block.statements.flatMap(statement => this.inlineStatement(statement, contextName, async, indent, deferStack)));
	}

	private inlineStatement(statement: A.Statement, contextName: string, async: boolean, indent: number, deferStack?: string): string[] {
		const prefix = '\t'.repeat(indent);
		switch (statement.kind) {
			case 'LetStatement': return [`${prefix}${statement.mutable ? 'let' : 'const'} ${this.nameOf(statement.symbolId, statement.name)} = ${this.expression(statement.value, contextName)};`];
			case 'ReturnStatement': return [prefix + this.returnStatement(statement, contextName)];
			case 'AssignmentStatement':
				if (statement.invalidTarget !== undefined) throw new Error('Invalid assignment target reached JavaScript emission');
				return [`${prefix}${this.nameOf(statement.targetSymbolId, statement.name)} = ${this.expression(statement.value, contextName)};`];
			case 'MemberAssignmentStatement':
				if (statement.foreignWrite !== true) throw new Error('Unproven writable facet reached JavaScript emission');
				return [`${prefix}${this.expression(statement.target, contextName)}[${javascriptStringLiteral(statement.field)}] = ${this.expression(statement.value, contextName)};`];
			case 'IndexAssignmentStatement':
				if (statement.foreignWrite !== true) throw new Error('Unproven writable facet reached JavaScript emission');
				return [`${prefix}${this.expression(statement.target, contextName)}[${this.expression(statement.index, contextName)}] = ${this.expression(statement.value, contextName)};`];
			case 'BreakStatement': return [`${prefix}break;`];
			case 'ContinueStatement': return [`${prefix}continue;`];
			case 'DiscardStatement': return [`${prefix}void ${this.expression(statement.expression, contextName)};`];
			case 'ExpressionStatement': return [`${prefix}${this.expression(statement.expression, contextName)};`];
			case 'DeferStatement': {
				if (deferStack === undefined) throw new Error('defer emitted without an inline defer stack');
				return [`${prefix}${deferStack}.push(${async ? 'async ' : ''}() => ${this.expression(statement.expression, contextName)});`];
			}
			case 'WhileStatement': return [prefix + this.whileHeader(statement.condition, contextName), ...this.inlineBlock(statement.body, contextName, async, indent + 1, deferStack), `${prefix}}`];
			case 'ForStatement': return [`${prefix}for (const ${this.nameOf(statement.symbolId, statement.name)} of ${this.expression(statement.iterable, contextName)}) {`, ...this.inlineBlock(statement.body, contextName, async, indent + 1, deferStack), `${prefix}}`];
			case 'IfStatement': return this.inlineIf(statement, contextName, async, indent, deferStack);
		}
	}

	private inlineIf(statement: A.IfStatement, contextName: string, async: boolean, indent: number, deferStack?: string): string[] {
		const prefix = '\t'.repeat(indent);
		const lines = [`${prefix}if (${this.expression(statement.condition, contextName)}) {`, ...this.inlineBlock(statement.thenBlock, contextName, async, indent + 1, deferStack)];
		if (statement.elseBranch === undefined) return [...lines, `${prefix}}`];
		if (statement.elseBranch.kind === 'BlockStatement') return [...lines, `${prefix}} else {`, ...this.inlineBlock(statement.elseBranch, contextName, async, indent + 1, deferStack), `${prefix}}`];
		return [...lines, `${prefix}} else {`, ...this.inlineIf(statement.elseBranch, contextName, async, indent + 1, deferStack), `${prefix}}`];
	}

	private literal(expression: A.LiteralExpression): string {
		if (expression.literalKind === 'String') return this.interpolatedString(expression.value as string);
		if (expression.literalKind === 'BigInt') return `${String(expression.value)}n`;
		return String(expression.value);
	}

	private interpolatedString(value: string): string {
		const placeholder = /(?<!\{)\{([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\}(?!\})/gu;
		if (!placeholder.test(value)) return javascriptStringLiteral(value.replaceAll('{{', '{').replaceAll('}}', '}'));
		placeholder.lastIndex = 0;
		let result = '`'; let cursor = 0;
		for (const match of value.matchAll(placeholder)) {
			result += escapeTemplate(value.slice(cursor, match.index).replaceAll('{{', '{').replaceAll('}}', '}'));
			const path = match[1]!.replace(/^[^.]+/u, root => {
				const local = this.#interpolatedBindings.get(root);
				if (local !== undefined) return local;
				const symbol = this.#semantic.globalScope.lookup(root);
				return symbol === undefined ? localBinding(root) : this.nameOf(symbol.id, root);
			});
			result += `\${${path}}`; cursor = (match.index ?? 0) + match[0].length;
		}
		result += `${escapeTemplate(value.slice(cursor).replaceAll('{{', '{').replaceAll('}}', '}'))}\``;
		return result;
	}

	private identifier(expression: A.IdentifierExpression): string {
		if (expression.symbolId !== undefined) {
			const repetitionRead = this.#repetitionReads.get(expression.symbolId);
			if (repetitionRead !== undefined) return repetitionRead;
			const componentRead = this.#componentParameterReads.get(expression.symbolId);
			if (componentRead !== undefined) return componentRead;
		}
		if (expression.name === 'Unit') return unitExpression;
		if (expression.name === 'expect') return '$viruneExpect';
		if (['Some', 'None', 'Ok', 'Err', 'panic'].includes(expression.name)) return expression.name;
		return this.nameOf(expression.symbolId, expression.name);
	}

	private call(expression: A.CallExpression, contextName: string): string {
		const foreignInvocation = expression.foreignCall === true || expression.foreignConstruct === true;
		const args = expression.arguments.map((argument, index) => {
			const raw = this.expression(argument, contextName);
			const type = argument.inferredTypeId === undefined ? undefined : this.#semantic.arena.get(argument.inferredTypeId);
			const guarded = foreignInvocation && type?.kind === 'primitive' && type.name === 'Unknown'
				? `$viruneEncodeSafeFfiValue(${raw}, ${this.safeFfiBoundary(`{ kind: 'unknown' }`)})`
				: raw;
			const projection = this.#semantic.interop.callableProjections?.find(item => item.callNodeId === expression.id && item.argumentIndex === index);
			if (projection !== undefined) return this.callableProjection(guarded, projection.descriptor);
			if (!foreignInvocation && type?.kind === 'function' && !type.async && this.hasTaskContext(argument.inferredTypeId)) {
				return this.futureFactoryArgument(expression.callee, index, guarded, contextName);
			}
			return guarded;
		});
		if (expression.callee.kind === 'FieldExpression' && expression.callee.target.kind === 'IdentifierExpression' && expression.callee.target.name === 'Json') {
			if (expression.callee.field === 'parse') return `parseJson(${args[0] ?? '""'})`;
			if (expression.callee.field === 'decode') {
				const result = expression.inferredTypeId === undefined ? undefined : this.#semantic.arena.get(expression.inferredTypeId);
				const target = result?.kind === 'result' ? result.value : this.#semantic.arena.unknown;
				return `decodeJsonValue(${args[0] ?? 'undefined'}, ${this.jsonTypeDescriptor(target)})`;
			}
			if (expression.callee.field === 'encode') {
				const target = expression.arguments[0]?.inferredTypeId ?? this.#semantic.arena.unknown;
				return `encodeJsonValue(${args[0] ?? 'undefined'}, ${this.jsonTypeDescriptor(target)})`;
			}
		}
		const callee = this.expression(expression.callee, contextName);
		if (expression.foreignConstruct === true) return `new (${callee})(${args.join(', ')})`;
		if (expression.foreignCall !== true) {
			if (this.acceptsTaskContext(expression.callee)) args.push(contextName);
			else if (this.mayInvokeTask(expression.callee)) {
				this.#invokesTasks = true;
				return `$viruneInvokeTask(${[callee, contextName, ...args].join(', ')})`;
			}
		}
		if (callee === '$viruneExpect') return `(${args[0] ?? 'false'} ? ${unitExpression} : panic('Expectation failed'))`;
		return `${callee}(${args.join(', ')})`;
	}

	private frontendViewCallbackProjection(callable: string, evidence: { readonly parameterCount: number; readonly effects: readonly string[] }): string {
		const rawParameters = Array.from({ length: evidence.parameterCount }, (_, index) => `$raw${index}`);
		const invocation = `$fn(${[...rawParameters, 'rootTaskContext()'].join(', ')})`;
		const wrapper = `(${rawParameters.join(', ')}) => { try { return ${invocation}; } catch ($error) { throw $viruneExternalizeInteropError($error); } }`;
		const descriptorKey = JSON.stringify({ version: 'virune-frontend-view-callback/v1', parameterCount: evidence.parameterCount, effects: evidence.effects });
		return `$viruneProjectCallable(${callable}, ${javascriptStringLiteral(descriptorKey)}, $fn => (${wrapper}))`;
	}

	private callableProjection(callable: string, descriptor: NativeCallableBoundaryDescriptor): string {
		const rawParameters = descriptor.parameters.map((_, index) => `$raw${index}`);
		let body: string;
		if (descriptor.version === 'virune-callable-shim/v1') {
			const validated = descriptor.parameters.map((parameter, index) => `validateFfiValue(${rawParameters[index]}, ${this.callableFfiDescriptor(parameter)}, ${javascriptStringLiteral(`$[${index}]`)})`);
			const invocation = `$fn(${[...validated, 'rootTaskContext()'].join(', ')})`;
			const result = descriptor.async ? `await ${invocation}` : invocation;
			body = `return encodeFfiValue(${result}, ${this.callableFfiDescriptor(descriptor.result)});`;
		} else if (descriptor.version === 'virune-callable-shim/v3') {
			const validated = descriptor.parameters.map((parameter, index) => `validateFfiValue(${rawParameters[index]}, ${this.callableFfiDescriptor(parameter)}, ${javascriptStringLiteral(`$[${index}]`)})`);
			const invocation = `$fn(${[...validated, 'rootTaskContext()'].join(', ')})`;
			body = `const $result = ${invocation}; return ${this.callableProjection('$result', descriptor.result)};`;
		} else {
			const invocation = `$fn(${[...rawParameters, 'rootTaskContext()'].join(', ')})`;
			const result = descriptor.async ? `await ${invocation}` : invocation;
			body = descriptor.result === 'Never'
				? `${result}; throw new Error("Virune Never callback returned unexpectedly");`
				: `return ${result};`;
		}
		const wrapper = `${descriptor.async ? 'async ' : ''}(${rawParameters.join(', ')}) => { try { ${body} } catch ($error) { throw $viruneExternalizeInteropError($error); } }`;
		const descriptorKey = JSON.stringify(descriptor);
		return `$viruneProjectCallable(${callable}, ${javascriptStringLiteral(descriptorKey)}, $fn => (${wrapper}))`;
	}

	private callableFfiDescriptor(primitive: NativeCallablePrimitiveKind): string {
		switch (primitive) {
			case 'Bool': return `{ kind: 'bool' }`;
			case 'Int': return `{ kind: 'int' }`;
			case 'Float': return `{ kind: 'float' }`;
			case 'BigInt': return `{ kind: 'bigint' }`;
			case 'String': return `{ kind: 'string' }`;
			case 'Unit': return `{ kind: 'undefined' }`;
		}
	}

	private field(expression: A.FieldExpression, contextName: string): string {
		if (expression.target.kind === 'IdentifierExpression') {
			const key = `${expression.target.name}.${expression.field}`;
			const mapped: Record<string, string> = {
				'Console.print': 'console.log', 'Int.toFloat': '(0).constructor', 'Float.toInt': 'floatToInt',
				'Duration.milliseconds': 'durationMilliseconds', 'Duration.seconds': 'durationSeconds', 'Duration.minutes': 'durationMinutes', 'Duration.hours': 'durationHours', 'Duration.toMilliseconds': 'durationToMilliseconds',
				'List.length': 'listLength', 'List.isEmpty': 'listIsEmpty', 'List.isNotEmpty': 'listIsNotEmpty', 'List.first': 'listFirst', 'List.last': 'listLast', 'List.get': 'listGet',
				'List.append': 'listAppend', 'List.prepend': 'listPrepend', 'List.concat': 'listConcat', 'List.take': 'listTake', 'List.drop': 'listDrop', 'List.reverse': 'listReverse',
				'List.map': 'listMap', 'List.flatMap': 'listFlatMap', 'List.filter': 'listFilter', 'List.find': 'listFind', 'List.any': 'listAny', 'List.all': 'listAll', 'List.fold': 'listFold', 'List.zip': 'listZip', 'List.enumerate': 'listEnumerate', 'List.unique': 'listUnique', 'List.uniqueBy': 'listUniqueBy',
				'Map.empty': 'mapEmpty', 'Map.get': 'mapGet', 'Map.set': 'mapSet', 'Map.has': 'mapHas', 'Map.remove': 'mapRemove', 'Map.size': 'mapSize', 'Map.keys': 'mapKeys', 'Map.values': 'mapValues', 'Map.entries': 'mapEntries', 'Map.merge': 'mapMerge', 'Map.mapValues': 'mapMapValues',
				'Set.empty': 'setEmpty', 'Set.from': 'setFrom', 'Set.add': 'setAdd', 'Set.has': 'setHas', 'Set.remove': 'setRemove', 'Set.size': 'setSize', 'Set.toList': 'setToList', 'Set.union': 'setUnion', 'Set.intersection': 'setIntersection', 'Set.difference': 'setDifference',
				'Queue.empty': 'queueEmpty', 'Queue.enqueue': 'queueEnqueue', 'Queue.dequeue': 'queueDequeue', 'Stack.empty': 'stackEmpty', 'Stack.push': 'stackPush', 'Stack.pop': 'stackPop',
				'String.codePoints': 'stringCodePoints', 'String.graphemes': 'stringGraphemes', 'String.graphemeLength': 'stringGraphemeLength', 'String.normalizeNfc': 'stringNormalizeNfc', 'String.normalizeNfd': 'stringNormalizeNfd', 'String.normalizeNfkc': 'stringNormalizeNfkc', 'String.normalizeNfkd': 'stringNormalizeNfkd', 'String.length': 'stringLength', 'String.trim': 'stringTrim', 'String.trimStart': 'stringTrimStart', 'String.trimEnd': 'stringTrimEnd', 'String.contains': 'stringContains', 'String.startsWith': 'stringStartsWith', 'String.endsWith': 'stringEndsWith', 'String.toLowerCase': 'stringToLowerCase', 'String.toUpperCase': 'stringToUpperCase', 'String.split': 'stringSplit', 'String.slice': 'stringSlice', 'String.join': 'stringJoin', 'String.replace': 'stringReplace', 'String.at': 'stringAt', 'String.isEmpty': 'stringIsEmpty', 'String.isNotEmpty': 'stringIsNotEmpty',
				'ByteOrder.BigEndian': javascriptStringLiteral('BigEndian'), 'ByteOrder.LittleEndian': javascriptStringLiteral('LittleEndian'), 'HttpBody.Empty': "makeVariant('Empty', [], 'std:HttpBody')", 'HttpBody.Text': "(value => makeVariant('Text', [value], 'std:HttpBody'))", 'HttpBody.Bytes': "(value => makeVariant('Bytes', [value], 'std:HttpBody'))", 'Bytes.empty': 'bytesEmpty', 'Bytes.length': 'bytesLength', 'Bytes.fromUtf8': 'bytesFromUtf8', 'Bytes.toUtf8': 'bytesToUtf8', 'Bytes.fromHex': 'bytesFromHex', 'Bytes.toHex': 'bytesToHex', 'Bytes.fromBase64': 'bytesFromBase64', 'Bytes.toBase64': 'bytesToBase64', 'Bytes.concat': 'bytesConcat', 'Bytes.slice': 'bytesSlice', 'Bytes.get': 'bytesGet', 'Bytes.set': 'bytesSet', 'Bytes.readInt32': 'bytesReadInt32', 'Bytes.writeInt32': 'bytesWriteInt32', 'MutableBytes.create': 'mutableBytesCreate', 'MutableBytes.fromBytes': 'mutableBytesFromBytes', 'MutableBytes.toBytes': 'mutableBytesToBytes', 'MutableBytes.length': 'mutableBytesLength', 'MutableBytes.get': 'mutableBytesGet', 'MutableBytes.set': 'mutableBytesSet', 'MutableBytes.fill': 'mutableBytesFill', 'Byte.fromInt': 'byteCreate', 'Int8.fromInt': 'int8Create', 'Int8.toInt': 'int8ToInt', 'UInt8.fromInt': 'uint8Create', 'UInt8.toInt': 'uint8ToInt', 'Int16.fromInt': 'int16Create', 'Int16.toInt': 'int16ToInt', 'UInt16.fromInt': 'uint16Create', 'UInt16.toInt': 'uint16ToInt', 'Int32.fromInt': 'int32Create', 'Int32.toInt': 'int32ToInt', 'UInt32.fromInt': 'uint32Create', 'UInt32.toInt': 'uint32ToInt', 'Int64.fromBigInt': 'int64Create', 'Int64.toBigInt': 'int64ToBigInt', 'UInt64.fromBigInt': 'uint64Create', 'UInt64.toBigInt': 'uint64ToBigInt',
				'Debug.format': 'debugValue',
				'Option.map': 'optionMap', 'Option.andThen': 'optionAndThen', 'Option.filter': 'optionFilter', 'Option.unwrapOr': 'optionUnwrapOr', 'Option.toResult': 'optionToResult', 'Option.collect': 'optionCollect',
				'Result.map': 'resultMap', 'Result.mapError': 'resultMapError', 'Result.andThen': 'resultAndThen', 'Result.orElse': 'resultOrElse', 'Result.unwrapOr': 'resultUnwrapOr', 'Result.toOption': 'resultToOption', 'Result.collect': 'resultCollect', 'Result.collectErrors': 'resultCollectErrors',
				'Validation.valid': 'valid', 'Validation.invalid': 'invalid', 'Validation.map': 'validationMap', 'Validation.andThen': 'validationAndThen', 'Validation.collect': 'validationCollect',
				'Task.sleep': 'taskSleepBuiltin', 'Task.timeout': 'taskTimeoutBuiltin', 'Task.race': 'taskRaceBuiltin', 'Task.firstOk': 'taskFirstOkBuiltin', 'Task.retry': 'taskRetryBuiltin', 'Task.mapParallel': 'taskMapParallelBuiltin', 'Task.supervise': 'taskSuperviseBuiltin',
				'Stream.fromList': 'streamFromList', 'Stream.map': 'streamMap', 'Stream.filter': 'streamFilter', 'Stream.collect': 'streamCollect', 'Stream.take': 'streamTake',
				'File.readText': '$fileReadText', 'File.writeText': '$fileWriteText', 'File.readBytes': '$fileReadBytes', 'File.writeBytes': '$fileWriteBytes', 'File.open': '$fileOpen', 'File.read': '$fileRead', 'File.readHandleBytes': '$fileReadHandleBytes', 'File.write': '$fileWrite', 'File.writeHandleBytes': '$fileWriteHandleBytes', 'File.close': '$fileClose',
				'Path.join': '$pathJoin', 'Path.resolve': '$pathResolve', 'Path.dirname': '$pathDirname', 'Path.basename': '$pathBasename', 'Path.extname': '$pathExtname', 'Path.normalize': '$pathNormalize', 'Path.relative': '$pathRelative', 'Path.isAbsolute': '$pathIsAbsolute',
				'Process.args': '$processArgs', 'Process.cwd': '$processCwd', 'Process.exitCode': '$processExitCode', 'Process.environment': '$processEnvironment', 'Process.platform': '$processPlatform', 'Process.architecture': '$processArchitecture',
				'Http.get': '$httpGet', 'Http.request': '$httpRequest', 'Fetch.get': '$fetchGet', 'Fetch.request': '$fetchRequest', 'Timer.sleep': '$timerSleep', 'Timer.now': '$timerNow',
				'Storage.get': '$storageGet', 'Storage.set': '$storageSet', 'Storage.remove': '$storageRemove', 'Storage.clear': '$storageClear',
				'Dom.getText': '$domGetText', 'Dom.setText': '$domSetText', 'Dom.setAttribute': '$domSetAttribute', 'Dom.addClass': '$domAddClass',
				'Crypto.randomUuid': '$cryptoRandomUuid', 'Url.encodeComponent': '$urlEncodeComponent', 'Url.decodeComponent': '$urlDecodeComponent', 'Url.isValid': '$urlIsValid', 'Json.parse': 'parseJson',
			};
			if (mapped[key] !== undefined) return mapped[key];
			const symbol = expression.target.symbolId === undefined ? undefined : this.#semantic.symbols.get(expression.target.symbolId);
			const type = symbol === undefined ? undefined : this.#semantic.arena.get(symbol.typeId);
			if (symbol?.kind === 'type' && type?.kind === 'named' && type.declarationKind === 'newtype' && expression.field === 'create') return '(value => value)';
		}
		return `${this.expression(expression.target, contextName)}.${safeName(expression.field)}`;
	}

	private binary(expression: A.BinaryExpression, contextName: string): string {
		const left = this.expression(expression.left, contextName); const right = this.expression(expression.right, contextName);
		if (['==', '!='].includes(expression.operator)) return expression.operator === '==' ? `viruneEquals(${left}, ${right})` : `!viruneEquals(${left}, ${right})`;
		if (expression.inferredTypeId === this.#semantic.arena.int) {
			const helpers: Record<string, string> = { '+': 'intAdd', '-': 'intSubtract', '*': 'intMultiply', '/': 'intDivide', '%': 'intRemainder' };
			if (helpers[expression.operator] !== undefined) return `${helpers[expression.operator]}(${left}, ${right})`;
		}
		return `(${left} ${expression.operator} ${right})`;
	}

	// A synchronous wrapper must not enclose a nested await. Cache the decisions
	// so a chain of nested matches is scanned only once.
	readonly #matchAwaits = new WeakMap<A.MatchExpression, boolean>();

	private containsAwait(expression: A.Expression): boolean {
		switch (expression.kind) {
			case 'AwaitExpression': return true;
			case 'MatchExpression': {
				const cached = this.#matchAwaits.get(expression);
				if (cached !== undefined) return cached;
				const suspends = this.containsAwait(expression.target) || expression.arms.some(arm =>
					(arm.guard !== undefined && this.containsAwait(arm.guard)) || this.containsAwait(arm.expression));
				this.#matchAwaits.set(expression, suspends);
				return suspends;
			}
			case 'CallExpression': return this.containsAwait(expression.callee) || expression.arguments.some(arg => this.containsAwait(arg));
			case 'FieldExpression': return this.containsAwait(expression.target);
			case 'IndexExpression': return this.containsAwait(expression.target) || this.containsAwait(expression.index);
			case 'BinaryExpression': case 'PipelineExpression': return this.containsAwait(expression.left) || this.containsAwait(expression.right);
			case 'UnaryExpression': case 'TryExpression': return this.containsAwait(expression.operand);
			case 'ConditionalExpression': return this.containsAwait(expression.condition) || this.containsAwait(expression.thenExpression) || this.containsAwait(expression.elseExpression);
			case 'ListExpression': case 'TupleExpression': return expression.items.some(item => this.containsAwait(item));
			case 'RecordExpression': case 'RecordUpdateExpression': case 'ContextualAggregateExpression':
				return (expression.kind === 'RecordUpdateExpression' && this.containsAwait(expression.base))
					|| expression.entries.some(entry => this.containsAwait(entry.value));
			// Lambdas and child tasks own their awaits. Views are direct component returns.
			case 'LambdaExpression': case 'ParallelExpression': case 'ViewExpression':
			case 'LiteralExpression': case 'IdentifierExpression': case 'WildcardExpression': return false;
		}
	}

	// An await belongs to the surrounding async function. Even an async wrapper
	// that returns immediately would yield when the selected arm never awaited.
	// Declare its temporaries beside the statement or inside the inline lambda.
	#matchLocals: string[] | undefined;
	// Interpolations carry names, whereas ordinary reads use the arm's symbol IDs.
	readonly #interpolatedBindings = new Map<string, string>();

	private withMatchLocals<T>(emit: () => T): { locals: string[]; result: T } {
		const outer = this.#matchLocals;
		const locals: string[] = [];
		this.#matchLocals = locals;
		try { return { locals, result: emit() }; }
		finally { this.#matchLocals = outer; }
	}

	private inlineScope(indent: number, emit: () => string[]): string[] {
		const { locals, result } = this.withMatchLocals(emit);
		if (locals.length > 0) result.unshift(`${'\t'.repeat(indent)}let ${locals.join(', ')};`);
		return result;
	}

	private whileHeader(condition: A.Expression, contextName: string): string {
		const { locals, result } = this.withMatchLocals(() => this.expression(condition, contextName));
		// A closure may capture a pattern binding from a previous iteration.
		return locals.length === 0 ? `while (${result}) {` : `for (let ${locals.join(', ')}; ${result};) {`;
	}

	private inlineMatch(expression: A.MatchExpression, contextName: string, temp: string): string {
		const locals = [temp];
		const lines = [`(${temp} = ${this.expression(expression.target, contextName)},`];
		for (const arm of expression.arms) {
			const names: string[] = [];
			const pattern = this.pattern(arm.pattern, temp, (binding, value) => {
				const local = `${temp}_${locals.length}`;
				locals.push(local);
				names.push(binding.name);
				if (binding.symbolId !== undefined) this.#symbolNames.set(binding.symbolId, local);
				this.#interpolatedBindings.set(binding.name, local);
				return `${local} = ${value}`;
			});
			let test = pattern.condition;
			if (arm.guard !== undefined || pattern.bindings.length > 0) {
				const guard = arm.guard === undefined ? 'true' : this.expression(arm.guard, contextName);
				test = `(${test}) && (${[...pattern.bindings, guard].join(', ')})`;
			}
			const body = this.expression(arm.expression, contextName);
			for (const name of names) this.#interpolatedBindings.delete(name);
			lines.push(`\t${test} ? ${body} :`);
		}
		lines.push(`\tpanic('Non-exhaustive match reached at runtime'))`);
		if (this.#matchLocals === undefined) this.#writer.write(`let ${locals.join(', ')}; `);
		else this.#matchLocals.push(...locals);
		return lines.join('\n');
	}

	private match(expression: A.MatchExpression, contextName: string): string {
		const temp = `$match${this.#temporary++}`;
		if (this.containsAwait(expression)) return this.inlineMatch(expression, contextName, temp);
		const lines = ['(() => {', `\tconst ${temp} = ${this.expression(expression.target, contextName)};`];
		for (const arm of expression.arms) {
			const pattern = this.pattern(arm.pattern, temp, (binding, value) => `const ${this.nameOf(binding.symbolId, binding.name)} = ${value};`);
			lines.push(`\tif (${pattern.condition}) {`);
			for (const binding of pattern.bindings) lines.push(`\t\t${binding}`);
			const guard = arm.guard === undefined ? '' : `if (${this.expression(arm.guard, contextName)}) `;
			const body = this.expression(arm.expression, contextName);
			lines.push(`\t\t${guard}return ${body};`);
			lines.push('\t}');
		}
		lines.push(`\treturn panic('Non-exhaustive match reached at runtime');`, '})()');
		return lines.join('\n');
	}

	private pattern(
		pattern: A.Pattern, target: string,
		bind: (binding: A.BindingPattern, value: string) => string,
	): { condition: string; bindings: string[] } {
		switch (pattern.kind) {
			case 'WildcardPattern': return { condition: 'true', bindings: [] };
			case 'BindingPattern': return { condition: 'true', bindings: [bind(pattern, target)] };
			case 'LiteralPattern': {
				// Emit only primitive syntax after discriminating the checked value.
				const value = pattern.value;
				const literal = typeof value === 'string' ? javascriptStringLiteral(value)
					: typeof value === 'boolean' ? (value ? 'true' : 'false')
					: Number.isFinite(value) ? Number(value).toString() : 'null';
				return { condition: `viruneEquals(${target}, ${literal})`, bindings: [] };
			}
			case 'VariantPattern': {
				const conditions = [`${target}.$tag === ${javascriptStringLiteral(pattern.name)}`]; const bindings: string[] = [];
				pattern.values.forEach((value, index) => { const child = this.pattern(value, `${target}.$values[${index}]`, bind); conditions.push(child.condition); bindings.push(...child.bindings); });
				return { condition: conditions.join(' && '), bindings };
			}
			case 'RecordPattern': {
				const conditions: string[] = []; const bindings: string[] = [];
				for (const field of pattern.fields) { const child = this.pattern(field.pattern, `${target}.${safeName(field.name)}`, bind); conditions.push(child.condition); bindings.push(...child.bindings); }
				return { condition: conditions.length === 0 ? 'true' : conditions.join(' && '), bindings };
			}
			// Array, Number and globalThis can all be source bindings. Resolve
			// the constructors from literals, never from a matched value.
			case 'RangePattern': return { condition: `(0).constructor.isSafeInteger(${target}) && ${target} >= ${pattern.start} && ${target} <= ${pattern.end}`, bindings: [] };
			case 'ListPattern': {
				const conditions = [`[].constructor.isArray(${target})`, `${target}.length ${pattern.rest === undefined ? '===' : '>='} ${pattern.items.length}`];
				const bindings: string[] = [];
				pattern.items.forEach((item, index) => { const child = this.pattern(item, `${target}[${index}]`, bind); conditions.push(child.condition); bindings.push(...child.bindings); });
				if (pattern.rest?.kind === 'BindingPattern') bindings.push(bind(pattern.rest, `${target}.slice(${pattern.items.length})`));
				return { condition: conditions.join(' && '), bindings };
			}
			case 'TuplePattern': {
				const conditions = [`[].constructor.isArray(${target})`, `${target}.length === ${pattern.items.length}`];
				const bindings: string[] = [];
				pattern.items.forEach((item, index) => { const child = this.pattern(item, `${target}[${index}]`, bind); conditions.push(child.condition); bindings.push(...child.bindings); });
				return { condition: conditions.join(' && '), bindings };
			}
			case 'OrPattern': {
				const alternatives = pattern.alternatives.map(item => this.pattern(item, target, bind));
				// An enclosing pattern joins its tag, length and child tests with &&.
				const condition = `(${alternatives.map(item => item.condition).join(' || ')})`;
				return { condition, bindings: alternatives.flatMap(item => item.bindings) };
			}
		}
	}

	private parallelExpression(expression: A.ParallelExpression, contextName: string): string {
		const helper = expression.tryMode ? 'parallelTry' : 'parallel';
		const entries = expression.entries.map(entry => `${safeName(entry.name)}: async ($child) => ${this.expression(entry.value, '$child')}`).join(', ');
		return `${helper}(${contextName}, { ${entries} })`;
	}

	// An erased callback can come from a Virune declaration or JavaScript.
	// Only compiler-created synchronous callables receive a hidden context.
	private emitTaskHelpers(): void {
		if (this.#marksTasks || this.#bindsTasks) {
			this.#writer.line('function $viruneMarkTask($fn, $target = $fn) {');
			this.#writer.line("\treturn ({}).constructor.defineProperty($fn, '$virune.task-context/v1', { value: $target });");
			this.#writer.line('}');
		}
		if (this.#invokesTasks || this.#bindsTasks) {
			this.#writer.line('function $viruneTaskTarget($fn) {');
			this.#writer.line("\treturn ({}).constructor.getOwnPropertyDescriptor($fn, '$virune.task-context/v1')?.value;");
			this.#writer.line('}');
		}
		if (this.#invokesTasks) {
			this.#writer.line('function $viruneInvokeTask($fn, $ctx, ...$args) {');
			this.#writer.line('\tconst $target = $viruneTaskTarget($fn);');
			this.#writer.line("\treturn typeof $target === 'function' ? $target(...$args, $ctx) : $fn(...$args);");
			this.#writer.line('}');
		}
		if (this.#bindsTasks) {
			this.#writer.line('function $viruneBindTask($fn, $ctx) {');
			this.#writer.line('\tconst $target = $viruneTaskTarget($fn);');
			this.#writer.line("\tif (typeof $target !== 'function') return $fn;");
			this.#writer.line('\treturn $viruneMarkTask((...$args) => $target(...$args.slice(0, $target.length), $ctx), $target);');
			this.#writer.line('}');
		}
	}

	private futureFactoryArgument(callee: A.Expression, index: number, value: string, contextName: string): string {
		if (callee.inferredTypeId === undefined || this.acceptsTaskContext(callee)) return value;
		const type = this.#semantic.arena.get(callee.inferredTypeId);
		const parameter = type.kind === 'function' ? type.parameters[index] : undefined;
		if (parameter === undefined || this.#semantic.arena.get(parameter).kind !== 'function') return value;
		this.#bindsTasks = true;
		return `$viruneBindTask(${value}, ${contextName})`;
	}

	private carriesFuture(typeId: TypeId): boolean {
		const cached = this.#futureResults.get(typeId);
		if (cached !== undefined) return cached;
		// Records and enums may refer back to each other. Collect reverse
		// edges so a carrier can reach every parent, even across a cycle.
		const parents = new Map<TypeId, TypeId[]>([[typeId, []]]);
		const carriers = new Set<TypeId>();
		for (const id of parents.keys()) {
			const known = this.#futureResults.get(id);
			if (known !== undefined) {
				if (known) carriers.add(id);
				continue;
			}
			const add = (child: TypeId) => {
				const users = parents.get(child);
				if (users === undefined) parents.set(child, [id]);
				else users.push(id);
			};
			const type = this.#semantic.arena.get(id);
			switch (type.kind) {
				case 'future': case 'typeVariable': carriers.add(id); break;
				// A factory may start a Future before returning a closure that exposes it.
				case 'function':
					if (type.async) carriers.add(id);
					else add(type.result);
					break;
				case 'list': case 'set': add(type.element); break;
				case 'map': add(type.key); add(type.value); break;
				case 'tuple': for (const item of type.items) add(item); break;
				case 'option': add(type.value); break;
				case 'result': add(type.value); add(type.error); break;
				case 'named':
					for (const arg of type.arguments) add(arg);
					if (type.underlying !== undefined) add(type.underlying);
					for (const field of type.fields?.values() ?? []) add(field);
					for (const payload of type.variants?.values() ?? []) {
						for (const item of payload) add(item);
					}
					break;
			}
		}
		// Both Map and Set iterators visit newly added entries exactly once.
		for (const id of carriers) {
			for (const parent of parents.get(id) ?? []) carriers.add(parent);
		}
		for (const id of parents.keys()) this.#futureResults.set(id, carriers.has(id));
		return carriers.has(typeId);
	}

	// A synchronous function may start cancellable operations even when
	// it stores their Futures in a collection or explicitly discards them.
	private hasTaskContext(typeId: TypeId | undefined): boolean {
		if (typeId === undefined) return false;
		const type = this.#semantic.arena.get(typeId);
		if (type.kind !== 'function') return false;
		return type.async || this.carriesFuture(type.result)
			|| type.effects.some(effect => effect === '*' || effect === 'Task' || effect === 'Timer' || effect === 'File' || effect === 'Network');
	}

	private mayInvokeTask(callee: A.Expression): boolean {
		const target = callee.kind === 'FieldExpression' ? callee.target : callee;
		if (target.kind === 'IdentifierExpression' && target.symbolId !== undefined) {
			const symbol = this.#semantic.symbols.get(target.symbolId);
			if (symbol?.kind === 'builtin' || symbol?.kind === 'type' || symbol?.kind === 'variant') return false;
		}
		return this.hasTaskContext(callee.inferredTypeId);
	}

	private acceptsTaskContext(callee: A.Expression): boolean {
		if (callee.inferredTypeId !== undefined) {
			const inferred = this.#semantic.arena.get(callee.inferredTypeId);
			if (inferred.kind === 'function' && inferred.async) return true;
		}
		if (callee.kind === 'LambdaExpression') return callee.async;
		if (callee.kind !== 'IdentifierExpression' || callee.symbolId === undefined) return false;
		const symbol = this.#semantic.symbols.get(callee.symbolId);
		if (symbol === undefined || symbol.typeOnly) return false;
		return symbol.kind === 'function' || symbol.kind === 'import';
	}

	private typeDescriptorFromTypeId(typeId: TypeId, seen = new Set<TypeId>()): string {
		if (seen.has(typeId)) return `{ kind: 'unknown' }`;
		seen.add(typeId);
		return this.describeTypeDescriptor(typeId, id => this.typeDescriptorFromTypeId(id, new Set(seen)));
	}

	// Preserve the ordinary literal spelling for shallow JSON descriptors. Deep
	// type graphs use the same descriptor objects, built in an expression-local
	// postorder sequence rather than deeply nested JavaScript object literals.
	// This is a code-generation choice, not a limit on accepted JSON types.
	private jsonTypeDescriptor(typeId: TypeId): string {
		const maxInlineDepth = 64;
		if (!this.needsFlatDescriptor(typeId, maxInlineDepth)) return this.typeDescriptorFromTypeId(typeId);
		const reusable = this.reusableJsonDescriptors(typeId);
		const emitted = new Map<TypeId, string>();
		interface Frame { readonly id: TypeId; readonly binding: string; readonly exit?: string }
		const declarations: string[] = [];
		const active = new Set<TypeId>();
		let next = 1;
		const pending: Frame[] = [{ id: typeId, binding: '$viruneJsonDescriptor0' }];
		while (pending.length > 0) {
			const frame = pending.pop()!;
			if (frame.exit !== undefined) {
				declarations.push(`const ${frame.binding} = ${frame.exit};`);
				active.delete(frame.id);
				if (reusable.has(frame.id)) emitted.set(frame.id, frame.binding);
				continue;
			}
			const existing = emitted.get(frame.id);
			if (existing !== undefined) {
				declarations.push(`const ${frame.binding} = ${existing};`);
				continue;
			}
			if (active.has(frame.id)) {
				declarations.push(`const ${frame.binding} = { kind: 'unknown' };`);
				continue;
			}
			active.add(frame.id);
			const children: Frame[] = [];
			const descriptor = this.describeTypeDescriptor(frame.id, id => {
				const existing = emitted.get(id);
				if (existing !== undefined) return existing;
				const binding = `$viruneJsonDescriptor${next++}`;
				children.push({ id, binding });
				return binding;
			});
			pending.push({ ...frame, exit: descriptor });
			for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]!);
		}
		return `(() => { ${declarations.join(' ')} return $viruneJsonDescriptor0; })()`;
	}

	private needsFlatDescriptor(typeId: TypeId, maxDepth: number): boolean {
		const active = new Set<TypeId>();
		const pending = [{ id: typeId, depth: 0, exit: false }];
		// Bound the inline *emission strategy*, not the accepted type graph.
		// A shallow diamond-shaped graph can otherwise expand exponentially.
		const maxInlineNodes = 512;
		let inlineNodes = 0;
		while (pending.length > 0) {
			const { id, depth, exit } = pending.pop()!;
			if (exit) { active.delete(id); continue; }
			if (++inlineNodes > maxInlineNodes || depth > maxDepth) return true;
			if (active.has(id)) continue;
			active.add(id);
			pending.push({ id, depth, exit: true });
			for (const child of this.descriptorChildren(id)) pending.push({ id: child, depth: depth + 1, exit: false });
		}
		return false;
	}

	private descriptorChildren(id: TypeId): readonly TypeId[] {
		const type = this.#semantic.arena.get(id);
		switch (type.kind) {
			case 'list': case 'set': return [type.element];
			case 'tuple': return type.items;
			case 'map': return [type.key, type.value];
			case 'option': return [type.value];
			case 'result': return [type.value, type.error];
			case 'named':
				if (type.definitionId === 'std:Bytes') return [];
				if ((type.declarationKind === 'alias' || type.declarationKind === 'newtype') && type.underlying !== undefined) return [type.underlying];
				if (type.declarationKind === 'record' && type.fields !== undefined) return [...type.fields.values()];
				if (type.declarationKind === 'enum' && type.variants !== undefined) return [...type.variants.values()].flat();
				return [];
			default: return [];
		}
	}

	// A descriptor reachable through a type cycle may depend on its active
	// ancestor path. A descriptor containing a default may carry an object
	// that the old literal created afresh per occurrence. Reuse neither.
	private reusableJsonDescriptors(root: TypeId): ReadonlySet<TypeId> {
		interface Frame { readonly id: TypeId; readonly children?: readonly TypeId[] }
		const pending: Frame[] = [{ id: root }];
		const active = new Set<TypeId>();
		const finished = new Set<TypeId>();
		const reusable = new Set<TypeId>();
		while (pending.length > 0) {
			const frame = pending.pop()!;
			if (frame.children !== undefined) {
				active.delete(frame.id);
				finished.add(frame.id);
				const type = this.#semantic.arena.get(frame.id);
				const hasDefault = type.kind === 'named' && type.declarationKind === 'record'
					&& this.descriptorRecordDeclaration(type.name)?.fields.some(field => field.attributes.some(attribute => attribute.name === 'jsonDefault'));
				if (!hasDefault && frame.children.every(id => reusable.has(id))) reusable.add(frame.id);
				continue;
			}
			if (finished.has(frame.id) || active.has(frame.id)) continue;
			active.add(frame.id);
			const children = this.descriptorChildren(frame.id);
			pending.push({ id: frame.id, children });
			for (let index = children.length - 1; index >= 0; index--) pending.push({ id: children[index]! });
		}
		return reusable;
	}

	private descriptorRecordDeclaration(name: string): A.RecordDeclaration | undefined {
		return this.#moduleDeclarations.find(item => item.kind === 'RecordDeclaration' && item.name === name) as A.RecordDeclaration | undefined;
	}

	private describeTypeDescriptor(typeId: TypeId, child: (id: TypeId) => string): string {
		const type = this.#semantic.arena.get(typeId);
		switch (type.kind) {
			case 'primitive':
				switch (type.name) {
					case 'String': return `{ kind: 'string' }`; case 'Bool': return `{ kind: 'bool' }`; case 'Int': return `{ kind: 'int' }`;
					case 'Float': return `{ kind: 'float' }`; case 'BigInt': return `{ kind: 'bigint' }`; case 'Unit': return `{ kind: 'unit' }`;
					default: return `{ kind: 'unknown' }`;
				}
			case 'list': return `{ kind: 'list', item: ${child(type.element)} }`;
			case 'tuple': return `{ kind: 'tuple', items: [${type.items.map(item => child(item)).join(', ')}] }`;
			case 'map': return `{ kind: 'map', key: ${child(type.key)}, value: ${child(type.value)} }`;
			case 'set': return `{ kind: 'set', item: ${child(type.element)} }`;
			case 'option': return `{ kind: 'option', value: ${child(type.value)} }`;
			case 'result': return `{ kind: 'result', value: ${child(type.value)}, error: ${child(type.error)} }`;
			case 'named': {
				if (type.definitionId === 'std:Bytes') return `{ kind: 'bytes' }`;
				if ((type.declarationKind === 'newtype' || type.declarationKind === 'alias') && type.underlying !== undefined) return child(type.underlying);
				if (type.declarationKind === 'record' && type.fields !== undefined) {
					const declaration = this.descriptorRecordDeclaration(type.name);
					const strict = declaration?.attributes.some(attribute => attribute.name === 'json' && attribute.arguments.some(argument => argument.kind === 'IdentifierExpression' && argument.name === 'strict')) === true;
					return `{ kind: 'record', name: ${javascriptStringLiteral(type.name)}, typeId: ${javascriptStringLiteral(type.definitionId)}, fields: { ${[...type.fields].map(([name, field]) => `[${javascriptStringLiteral(name)}]: ${this.recordFieldDescriptor(name, child(field), declaration)}`).join(', ')} }${strict ? ', strict: true' : ''} }`;
				}
				if (type.declarationKind === 'enum' && type.variants !== undefined) return `{ kind: 'enum', name: ${javascriptStringLiteral(type.name)}, typeId: ${javascriptStringLiteral(type.definitionId)}, variants: { ${[...type.variants].map(([name, values]) => `[${javascriptStringLiteral(name)}]: [${values.map(value => child(value)).join(', ')}]`).join(', ')} } }`;
				return `{ kind: 'unknown' }`;
			}
			default: return `{ kind: 'unknown' }`;
		}
	}

	private recordFieldDescriptor(name: string, typeDescriptor: string, declaration: A.RecordDeclaration | undefined): string {
		const field = declaration?.fields.find(item => item.name === name);
		const jsonName = field?.attributes.find(attribute => attribute.name === 'jsonName')?.arguments[0];
		const jsonDefault = field?.attributes.find(attribute => attribute.name === 'jsonDefault')?.arguments[0];
		const jsOptional = field?.attributes.some(attribute => attribute.name === 'jsOptional') === true;
		if (jsonName === undefined && jsonDefault === undefined && !jsOptional) return typeDescriptor;
		const properties = [`type: ${typeDescriptor}`];
		if (jsonName?.kind === 'LiteralExpression' && jsonName.literalKind === 'String') properties.push(`jsonName: ${javascriptStringLiteral(jsonName.value as string)}`);
		if (jsonDefault !== undefined) properties.push(`hasDefault: true`, `defaultValue: ${this.expression(jsonDefault)}`);
		if (jsOptional) properties.push(`missingAsNone: true`, `omitWhenNone: true`);
		return `{ ${properties.join(', ')} }`;
	}

	private typeDescriptor(type: A.TypeReferenceNode | undefined): string {
		if (type === undefined) return `{ kind: 'unknown' }`;
		if (type.resolvedTypeId !== undefined) return this.typeDescriptorFromTypeId(type.resolvedTypeId);
		const base = (() => {
			switch (type.name) {
				case 'String': return `{ kind: 'string' }`; case 'Bool': return `{ kind: 'bool' }`; case 'Int': return `{ kind: 'int' }`;
				case 'Float': return `{ kind: 'float' }`; case 'BigInt': return `{ kind: 'bigint' }`; case 'Unit': return `{ kind: 'unit' }`;
				case 'Unknown': return `{ kind: 'unknown' }`;
				case 'Bytes': return `{ kind: 'bytes' }`;
				case 'List': return `{ kind: 'list', item: ${this.typeDescriptor(type.arguments[0])} }`;
				case 'Map': return `{ kind: 'map', key: ${this.typeDescriptor(type.arguments[0])}, value: ${this.typeDescriptor(type.arguments[1])} }`;
				case 'Set': return `{ kind: 'set', item: ${this.typeDescriptor(type.arguments[0])} }`;
				case 'Option': return `{ kind: 'option', value: ${this.typeDescriptor(type.arguments[0])} }`;
				case 'Result': return `{ kind: 'result', value: ${this.typeDescriptor(type.arguments[0])}, error: ${this.typeDescriptor(type.arguments[1])} }`;
			}
			const declaration = this.#moduleDeclarations.find(item => 'name' in item && item.name === type.name);
			if (declaration?.kind === 'RecordDeclaration') return `{ kind: 'record', name: ${javascriptStringLiteral(type.name)}, typeId: ${javascriptStringLiteral(this.declarationTypeId(declaration.symbolId, declaration.definitionId ?? `${this.#source.id}#${declaration.name}`))}, fields: { ${declaration.fields.map(field => `[${javascriptStringLiteral(field.name)}]: ${this.recordFieldDescriptor(field.name, this.typeDescriptor(field.type), declaration)}`).join(', ')} } }`;
			if (declaration?.kind === 'EnumDeclaration') return `{ kind: 'enum', name: ${javascriptStringLiteral(type.name)}, typeId: ${javascriptStringLiteral(this.declarationTypeId(declaration.symbolId, declaration.definitionId ?? `${this.#source.id}#${declaration.name}`))}, variants: { ${declaration.variants.map(variant => `[${javascriptStringLiteral(variant.name)}]: [${variant.values.map(value => this.typeDescriptor(value)).join(', ')}]`).join(', ')} } }`;
			if (declaration?.kind === 'NewtypeDeclaration') return this.typeDescriptor(declaration.underlying);
			if (declaration?.kind === 'TypeAliasDeclaration') return this.typeDescriptor(declaration.target);
			return `{ kind: 'unknown' }`;
		})();
		return type.optional ? `{ kind: 'option', value: ${base} }` : base;
	}

	private safeFfiBoundary(typeDescriptor: string): string {
		return `{ version: 'virune-safe-ffi/v1', type: ${typeDescriptor} }`;
	}

	private declarationTypeId(symbolId: SymbolId | undefined, fallback: string): string {
		if (symbolId === undefined) return fallback;
		const symbol = this.#semantic.symbols.get(symbolId);
		const type = symbol === undefined ? undefined : this.#semantic.arena.get(symbol.typeId);
		return type?.kind === 'named' ? type.definitionId : fallback;
	}

	private nameOf(symbolId: SymbolId | undefined, fallback: string): string { return symbolId === undefined ? safeName(fallback) : this.#symbolNames.get(symbolId) ?? safeName(fallback); }
	private moduleExported(declaration: A.DeclarationVisibility): boolean { return declaration.public || declaration.internal === true; }
	private exportPrefix(attributes: readonly A.AttributeNode[]): string { return attributes.some(item => item.name === 'jsExport') ? 'export ' : ''; }
}


// Only statement blocks inherit the enclosing cleanup stack. Expressions
// can contain lambdas, each with its own registrations and exit paths.
function registersDefer(node: A.BlockStatement | A.Statement): boolean {
	switch (node.kind) {
		case 'DeferStatement': return true;
		case 'BlockStatement': return node.statements.some(registersDefer);
		case 'ForStatement':
		case 'WhileStatement': return registersDefer(node.body);
		case 'IfStatement': return registersDefer(node.thenBlock) || (node.elseBranch !== undefined && registersDefer(node.elseBranch));
		default: return false;
	}
}

// Enum namespaces and nullary variants are JavaScript const bindings.
// Initialize them before the first module value, keeping the relative
// order of both the enum definitions and the user initializers.
function declarationEmissionOrder(declarations: readonly A.Declaration[]): readonly A.Declaration[] {
	const firstValue = declarations.findIndex(item => item.kind === 'TopLevelLetDeclaration');
	if (firstValue < 0) return declarations;
	const laterEnums = declarations.filter((item, index) => index > firstValue && item.kind === 'EnumDeclaration');
	if (laterEnums.length === 0) return declarations;
	return [
		...declarations.slice(0, firstValue),
		...laterEnums,
		...declarations.slice(firstValue).filter(item => item.kind !== 'EnumDeclaration'),
	];
}

export function emitJavaScript(hir: HirModule, source: SourceFile, outputFile: string, options: EmitOptions = {}): EmitResult {
	return new JavaScriptEmitter(hir, source, outputFile, options).emit(hir.module);
}
