import { isAbsolute, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ProjectBuildResult } from '../project/project.js';
import type { TypeId } from '../source.js';
import type { TypeArena } from '../types/types.js';

interface NominalBinding {
	readonly position: string;
	readonly declarationKind: 'record' | 'enum' | 'newtype';
	readonly definitionId: string;
}

interface UnknownBinding {
	readonly position: string;
	readonly reason: 'foreign-type' | 'recursive-type' | 'missing-alias-target' | 'invalid-type';
}

interface SignatureOrigins {
	readonly bindings: readonly NominalBinding[];
	readonly unknown: readonly UnknownBinding[];
}

interface SignatureOriginComparison {
	readonly function: string;
	readonly status: 'unpaired' | 'unknown' | 'changed' | 'no-observed-change';
	readonly base: SignatureOrigins | null;
	readonly head: SignatureOrigins | null;
}

// Project the checker's resolved signature. Never reconstruct a binding from
// an import, a display name, a source offset or a module-local numeric ID.
function signatureOrigins(arena: TypeArena, signature: TypeId): SignatureOrigins {
	const bindings: NominalBinding[] = [];
	const unknown: UnknownBinding[] = [];
	const active = new Set<TypeId>();
	let visits = 0;
	function visit(id: TypeId, position: string): void {
		if (active.has(id)) {
			unknown.push({ position, reason: 'recursive-type' });
			return;
		}
		// A shared alias graph can expand into exponentially many positions.
		// Reject the comparison as a whole rather than emit a truncated table.
		if (++visits > 16_384 || active.size >= 256) throw new Error('Signature origin traversal budget exceeded');
		active.add(id);
		const type = arena.get(id);
		switch (type.kind) {
			case 'primitive':
				if (type.name === 'InvalidType') unknown.push({ position, reason: 'invalid-type' });
				break;
			case 'typeVariable': break;
			case 'foreign':
				unknown.push({ position, reason: 'foreign-type' });
				break;
			case 'named':
				if (type.declarationKind === 'alias') {
					if (type.underlying !== undefined) {
						visit(type.underlying, position);
						break;
					}
					unknown.push({ position, reason: 'missing-alias-target' });
				} else {
					bindings.push({ position, declarationKind: type.declarationKind, definitionId: type.definitionId });
				}
				type.arguments.forEach((arg, i) => visit(arg, position + '.argument[' + i + ']'));
				break;
			case 'function':
				type.parameters.forEach((parameter, i) => visit(parameter, position + '.parameter[' + i + ']'));
				visit(type.result, position + '.return');
				break;
			case 'tuple':
				type.items.forEach((item, i) => visit(item, position + '.item[' + i + ']'));
				break;
			case 'list':
			case 'set':
				visit(type.element, position + '.' + type.kind + '.element');
				break;
			case 'map':
				visit(type.key, position + '.map.key');
				visit(type.value, position + '.map.value');
				break;
			case 'option':
			case 'future':
				visit(type.value, position + '.' + type.kind + '.value');
				break;
			case 'result':
				visit(type.value, position + '.result.value');
				visit(type.error, position + '.result.error');
				break;
			default:
				throw new Error('Unsupported checked type in signature origin evidence');
		}
		// A repeated type in a different slot is a separate observation.
		active.delete(id);
	}
	visit(signature, 'signature');
	return { bindings, unknown };
}

function publicFunctions(project: ProjectBuildResult): Map<string, SignatureOrigins> {
	if (!project.modules.length || project.diagnostics.some(item => item.severity === 'error')) {
		throw new Error('Expected a successful project check for signature origin evidence');
	}
	const functions = new Map<string, SignatureOrigins>();
	for (const { ast, semantic, source } of project.modules) {
		if (!ast || !semantic) throw new Error('Missing checked module');
		const path = relative(project.root, source.path).split(sep).join('/');
		if (!path || isAbsolute(path) || path === '..' || path.startsWith('../') || path.includes('\\')) {
			throw new Error('Expected project-relative module paths');
		}
		for (const fn of ast.declarations) {
			if (fn.kind !== 'FunctionDeclaration' || !fn.public) continue;
			const symbol = fn.symbolId === undefined ? undefined : semantic.symbols.get(fn.symbolId);
			if (symbol?.kind !== 'function' || semantic.arena.get(symbol.typeId).kind !== 'function') {
				throw new Error('Missing checked function signature');
			}
			const key = path + '#' + fn.name;
			if (functions.has(key)) throw new Error('Duplicate public function identity');
			functions.set(key, signatureOrigins(semantic.arena, symbol.typeId));
		}
	}
	return functions;
}

/**
 * Internal experiment for two fresh builds by the same compiler and profile.
 * Scope is the declared positions of nominal types in checked public source
 * functions. It excludes member layout, instantiations at call sites, package
 * versions, and ABI compatibility. Null means absent from the checked
 * public source functions on one side. This can also reflect a scope change.
 */
export function compareExperimentalSignatureOrigins(
	base: ProjectBuildResult,
	head: ProjectBuildResult,
): readonly SignatureOriginComparison[] {
	if (typeof base.config.platform !== 'string' || base.config.platform !== head.config.platform
		|| base.config.languageVersion !== head.config.languageVersion || base.config.target !== head.config.target
		|| base.config.entry !== head.config.entry || base.config.sourceDir !== head.config.sourceDir) {
		throw new Error('Incompatible project profiles for signature origin evidence');
	}
	const before = publicFunctions(base);
	const after = publicFunctions(head);
	const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
	return keys.map((key): SignatureOriginComparison => {
		const left = before.get(key) ?? null;
		const right = after.get(key) ?? null;
		const status = !left || !right ? 'unpaired'
			: left.unknown.length || right.unknown.length ? 'unknown'
			: isDeepStrictEqual(left.bindings, right.bindings) ? 'no-observed-change' : 'changed';
		return { function: key, status, base: left, head: right };
	});
}
