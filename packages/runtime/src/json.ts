import { Err, Ok, makeVariant, type Result } from './core.js';
import { ViruneMap, ViruneSet } from './collections.js';
import { bytesFromBase64, bytesToBase64 } from './bytes.js';

export interface JsonError {
	readonly path: string;
	readonly expected: string;
	readonly actual: string;
	readonly message: string;
}

export type Decoder<T> = (value: unknown, path?: string) => Result<T, readonly JsonError[]>;

const actualType = (value: unknown): string => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
function expectedError(path: string, expected: string, value: unknown): JsonError {
	const actual = actualType(value);
	return { path, expected, actual, message: `Expected ${expected} at ${path}, received ${actual}` };
}
const failure = (path: string, expected: string, value: unknown): Result<never, readonly JsonError[]> => Err([expectedError(path, expected, value)]);

export const decodeUnknown: Decoder<unknown> = value => Ok(value);
export const decodeString: Decoder<string> = (value, path = '$') => typeof value === 'string' ? Ok(value) : failure(path, 'String', value);
export const decodeBool: Decoder<boolean> = (value, path = '$') => typeof value === 'boolean' ? Ok(value) : failure(path, 'Bool', value);
export const decodeInt: Decoder<number> = (value, path = '$') => typeof value === 'number' && Number.isSafeInteger(value) ? Ok(value) : failure(path, 'Int', value);
export const decodeFloat: Decoder<number> = (value, path = '$') => {
	if (typeof value !== 'number') return failure(path, 'Float', value);
	// JSON.parse can overflow an exponent, and JSON.stringify silently
	// replaces non-finite numbers with null. Preserve the field path here.
	if (!Number.isFinite(value)) {
		return Err([{ path, expected: 'finite Float', actual: 'number', message: `Non-finite Float ${value} at ${path} cannot be represented in JSON` }]);
	}
	return Ok(value);
};

export function decodeList<T>(item: Decoder<T>): Decoder<readonly T[]> {
	return (value, path = '$') => {
		if (!Array.isArray(value)) return failure(path, 'List', value);
		const output: T[] = [];
		const errors: JsonError[] = [];
		value.forEach((element, index) => {
			const result = item(element, `${path}[${index}]`);
			if (result.$tag === 'Ok') output.push(result.$values[0]); else errors.push(...result.$values[0]);
		});
		return errors.length > 0 ? Err(errors) : Ok(output);
	};
}

export function decodeOption<T>(item: Decoder<T>): Decoder<import('./core.js').Option<T>> {
	return (value, path = '$') => {
		if (value === null || value === undefined) return Ok(importNone());
		const result = item(value, path);
		return result.$tag === 'Ok' ? Ok(importSome(result.$values[0])) : result;
	};
}

function importNone(): import('./core.js').Option<never> { return { $tag: 'None', $values: [] }; }
function importSome<T>(value: T): import('./core.js').Option<T> { return { $tag: 'Some', $values: [value] }; }

export function decodeRecord<T extends Record<string, unknown>>(
	fields: Readonly<Record<keyof T & string, Decoder<unknown>>>,
	options: { readonly strict?: boolean } = {},
): Decoder<T> {
	return (value, path = '$') => {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure(path, 'record', value);
		const source = value as Record<string, unknown>;
		const output: Record<string, unknown> = Object.create(null);
		const errors: JsonError[] = [];
		for (const [name, decoder] of Object.entries(fields)) {
			const result = decoder(getJsonMember(source, name), `${path}.${name}`);
			if (result.$tag === 'Ok') output[name] = result.$values[0]; else errors.push(...result.$values[0]);
		}
		if (options.strict) {
			for (const name of Object.keys(source)) {
				if (!Object.hasOwn(fields, name)) errors.push({ path: `${path}.${name}`, expected: 'no additional field', actual: actualType(source[name]), message: `Unexpected field ${name} at ${path}` });
			}
		}
		return errors.length > 0 ? Err(errors) : Ok(output as T);
	};
}

export function parseJson(text: string): Result<unknown, readonly JsonError[]> {
	try { return Ok(JSON.parse(text)); }
	catch (error) { return Err([{ path: '$', expected: 'valid JSON', actual: 'invalid JSON', message: error instanceof Error ? error.message : String(error) }]); }
}

import type { FfiTypeDescriptor } from './ffi.js';


function isMapIterable(value: unknown): value is Iterable<readonly [unknown, unknown]> {
	return value !== null && typeof value === 'object' && Symbol.iterator in value && (value instanceof Map || (value as { readonly $viruneCollection?: unknown }).$viruneCollection === 'Map');
}

function isSetIterable(value: unknown): value is Iterable<unknown> {
	return value !== null && typeof value === 'object' && Symbol.iterator in value && (value instanceof Set || (value as { readonly $viruneCollection?: unknown }).$viruneCollection === 'Set');
}

// Keep the established direct path for ordinary JSON; only an actually deep
// value walk uses the explicit descriptor stack. This is not a data-size limit.
const inlineDescriptorDepth = 64;
const standardArrayForEach = Array.prototype.forEach;

// Native Array#forEach snapshots ToLength, including for Array proxies whose
// length property is observable. Unary + is ToNumber (unlike Number(BigInt)).
function arrayIterationLength(values: readonly unknown[]): number {
	const length = +values.length;
	return Number.isNaN(length) || length <= 0 ? 0 : Math.min(Math.floor(length), Number.MAX_SAFE_INTEGER);
}

function decodeLeaf(kind: FfiTypeDescriptor['kind'], value: unknown, path: string): DescriptorResult | undefined {
	switch (kind) {
		case 'unknown': return Ok(value);
		case 'string': return decodeString(value, path);
		case 'bool': return decodeBool(value, path);
		case 'int': return decodeInt(value, path);
		case 'float': return decodeFloat(value, path);
		case 'bigint': return failure(path, 'JSON-compatible value (BigInt is unsupported)', value);
		case 'unit': return value === null ? Ok(undefined) : failure(path, 'null', value);
		case 'undefined': return failure(path, 'JSON value (undefined is unsupported)', value);
		case 'null': return value === null ? Ok(null) : failure(path, 'null', value);
		case 'bytes': {
			if (typeof value !== 'string') return failure(path, 'base64 String', value);
			const decoded = bytesFromBase64(value);
			return decoded.$tag === 'Ok' ? Ok(decoded.$values[0]) : Err([{ path, expected: 'valid base64 String', actual: 'string', message: decoded.$values[0].message }]);
		}
		default: return undefined;
	}
}

function decodeDescriptor(value: unknown, descriptor: FfiTypeDescriptor, path: string, depth = 0): Result<unknown, readonly JsonError[]> {
	if (depth >= inlineDescriptorDepth) return traverseDescriptorDeep(value, descriptor, path, decodeDescriptorDeep);
	const kind = descriptor.kind;
	const leaf = decodeLeaf(kind, value, path);
	if (leaf !== undefined) return leaf;
	switch (kind) {
		case 'option': {
			if (value === null) return Ok(importNone());
			const decoded = decodeDescriptor(value, descriptor.value, path, depth + 1);
			return decoded.$tag === 'Ok' ? Ok(importSome(decoded.$values[0])) : decoded;
		}
		case 'tuple': {
			if (!Array.isArray(value) || value.length !== descriptor.items.length) return failure(path, `tuple of length ${descriptor.items.length}`, value);
			const output: unknown[] = []; const errors: JsonError[] = [];
			descriptor.items.forEach((item, index) => { const decoded = decodeDescriptor(value[index], item, `${path}[${index}]`, depth + 1); if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]); });
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'list': {			if (!Array.isArray(value)) return failure(path, 'List', value);
			const output: unknown[] = []; const errors: JsonError[] = [];
			value.forEach((item, index) => { const decoded = decodeDescriptor(item, descriptor.item, `${path}[${index}]`, depth + 1); if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]); });
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'set': {
			const decoded = decodeDescriptor(value, { kind: 'list', item: descriptor.item }, path, depth + 1);
			return decoded.$tag === 'Ok' ? Ok(new ViruneSet(decoded.$values[0] as readonly unknown[])) : decoded;
		}
		case 'map': {
			if (descriptor.key.kind !== 'string') return Err([{ path, expected: 'Map with String keys', actual: 'unsupported key type', message: `Only Map<String, T> can be decoded from JSON at ${path}` }]);
			if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure(path, 'object', value);
			const entries: Array<readonly [string, unknown]> = []; const errors: JsonError[] = [];
			for (const [key, item] of Object.entries(value)) { const decoded = decodeDescriptor(item, descriptor.value, `${path}.${key}`, depth + 1); if (decoded.$tag === 'Ok') entries.push([key, decoded.$values[0]]); else errors.push(...decoded.$values[0]); }
			return errors.length > 0 ? Err(errors) : Ok(new ViruneMap(entries));
		}
		case 'record': {
			if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure(path, descriptor.name, value);
			const source = value as Record<string, unknown>; const output: Record<string, unknown> = Object.create(null); const errors: JsonError[] = [];
			const acceptedNames = descriptor.strict === true ? new Set<string>() : undefined;
			for (const [name, rawField] of Object.entries(descriptor.fields)) {
				const mapped = 'type' in rawField;
				const type = mapped ? rawField.type : rawField;
				const jsonName = (mapped ? rawField.jsonName : undefined) ?? name;
				acceptedNames?.add(jsonName);
				if (mapped && rawField.hasDefault === true && !Object.hasOwn(source, jsonName)) { output[name] = rawField.defaultValue; continue; }
				const decoded = decodeDescriptor(getJsonMember(source, jsonName), type, `${path}.${jsonName}`, depth + 1);
				if (decoded.$tag === 'Ok') output[name] = decoded.$values[0]; else errors.push(...decoded.$values[0]);
			}
			if (acceptedNames !== undefined) for (const name of Object.keys(source)) if (!acceptedNames.has(name)) errors.push({ path: `${path}.${name}`, expected: 'no additional field', actual: actualType(source[name]), message: `Unexpected field ${name} at ${path}` });
			if (errors.length > 0) return Err(errors);
			// The decoder owns this record; attach its nominal metadata without copying its fields.
			Object.defineProperty(output, '$type', { value: descriptor.typeId ?? descriptor.name, enumerable: false });
			return Ok(output);
		}
		case 'result': return decodeTagged(value, path, { Ok: [descriptor.value], Err: [descriptor.error] }, depth);
		case 'enum': return decodeTagged(value, path, descriptor.variants, depth, descriptor.typeId ?? descriptor.name);
		default: throw new Error('Unexpected leaf descriptor');
	}
}

function decodeTagged(value: unknown, path: string, variants: Readonly<Record<string, readonly FfiTypeDescriptor[]>>, depth: number, typeId?: string): Result<unknown, readonly JsonError[]> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure(path, 'tagged enum object', value);
	const source = value as Record<string, unknown>; const tag = getJsonMember(source, 'tag'); const values = getJsonMember(source, 'values');
	if (typeof tag !== 'string' || !Array.isArray(values)) return failure(path, '{ tag: String, values: List }', value);
	const descriptors = taggedDescriptors(variants, tag, values);
	if (descriptors === undefined) return Err([{ path, expected: `one of ${Object.keys(variants).join(', ')}`, actual: tag, message: `Unknown or invalid enum variant ${tag} at ${path}` }]);
	const output: unknown[] = []; const errors: JsonError[] = [];
	for (let index = 0; index < descriptors.length; index++) { const decoded = decodeDescriptor(values[index], descriptors[index]!, `${path}.values[${index}]`, depth + 1); if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]); }
	return errors.length > 0 ? Err(errors) : Ok(makeVariant(tag, output, typeId));
}

export function decodeJsonValue(value: unknown, descriptor: FfiTypeDescriptor): Result<unknown, readonly JsonError[]> {
	return decodeDescriptor(value, descriptor, '$');
}

// Tagged values have a declared variant and a fixed, dense positional payload.
function taggedDescriptors(variants: Readonly<Record<string, readonly FfiTypeDescriptor[]>>, tag: string, values: readonly unknown[]): readonly FfiTypeDescriptor[] | undefined {
	const descriptors = Object.hasOwn(variants, tag) ? variants[tag] : undefined;
	if (!Array.isArray(descriptors) || descriptors.length !== values.length) return undefined;
	for (let index = 0; index < descriptors.length; index++) {
		if (!Object.hasOwn(descriptors, index) || !Object.hasOwn(values, index)) return undefined;
	}
	return descriptors;
}

function getJsonMember(source: Record<string, unknown>, key: string): unknown {
	return Object.hasOwn(source, key) ? source[key] : undefined;
}

// JSON member names are data. Assignment to __proto__ on an ordinary
// object invokes an inherited setter instead of creating a member.
function setJsonMember(output: Record<string, unknown>, key: string, value: unknown): void {
	if (key === '__proto__') {
		Object.defineProperty(output, key, { value, enumerable: true, writable: true, configurable: true });
	} else {
		output[key] = value;
	}
}

// Accumulate sibling errors in the order of the descriptor walk. Keep
// path components until a diagnostic actually needs the formatted path.
type EncodingPathPart = string | number | { readonly bracket: string };

// The ordinary Array#forEach index is a number. A raw custom callback may
// supply another index; preserve the old immediate coercion and bracket form.
function arrayPathPart(index: number): EncodingPathPart {
	return typeof index === 'number' ? index : { bracket: `${index}` };
}

interface EncodingState {
	readonly path: EncodingPathPart[];
	readonly errors: JsonError[];
	needsNumberReplacer: boolean;
	typedObjects?: object[];
}

function encodingPath(state: EncodingState): string {
	let path = '$';
	for (const part of state.path) path += typeof part === 'number' ? `[${part}]` : typeof part === 'string' ? `.${part}` : `[${part.bracket}]`;
	return path;
}

function encodeChild(state: EncodingState, value: unknown, descriptor: FfiTypeDescriptor, part: EncodingPathPart, depth: number): unknown {
	state.path.push(part);
	try { return encodeDescriptor(state, value, descriptor, depth + 1); }
	finally { state.path.pop(); }
}

function encodingFailure(state: EncodingState, expected: string, value: unknown): undefined {
	state.errors.push(expectedError(encodingPath(state), expected, value));
	return undefined;
}

function encodeNumberAt(value: unknown, kind: 'int' | 'float', path: string, errors: JsonError[]): unknown {
	if (Object.is(value, -0)) {
		// JSON.stringify(-0) gives "0". Virune can use both as distinct keys.
		if ('rawJSON' in JSON && typeof JSON.rawJSON === 'function') return JSON.rawJSON('-0');
		errors.push({ path, expected: 'signed zero', actual: 'number', message: `This host cannot preserve -0 in JSON at ${path}` });
	} else {
		const decoded = kind === 'int' ? decodeInt(value, path) : decodeFloat(value, path);
		if (decoded.$tag === 'Ok') return decoded.$values[0];
		errors.push(...decoded.$values[0]);
	}
	return undefined;
}

function encodeNumber(state: EncodingState, value: unknown, kind: 'int' | 'float'): unknown {
	if (!Object.is(value, -0) && (kind === 'int' ? Number.isSafeInteger(value) : Number.isFinite(value))) return value;
	return encodeNumberAt(value, kind, encodingPath(state), state.errors);
}

function trackUnknownNumber(state: EncodingState, value: unknown): unknown {
	// Observe opaque values only at JSON.stringify traversal; do not pre-walk them.
	if (typeof value === 'number') {
		if (!Number.isFinite(value) || Object.is(value, -0)) state.needsNumberReplacer = true;
	} else if (value !== null && (typeof value === 'object' || typeof value === 'function')) state.needsNumberReplacer = true;
	return value;
}

// A later Unknown can require the replacer even after a large typed
// subtree was built. Keep the output identities in either field order,
// but only build the lookup table if serialization needs it.
function rememberJsonObject<T extends object>(state: EncodingState, value: T): T {
	(state.typedObjects ??= []).push(value);
	return value;
}

function encodeDescriptor(state: EncodingState, value: unknown, descriptor: FfiTypeDescriptor, depth = 0): unknown {
	if (depth >= inlineDescriptorDepth) {
		const encoded = encodeDeepSubtree(state, value, descriptor, encodingPath(state));
		if (encoded.$tag === 'Ok') return encoded.$values[0];
		state.errors.push(...encoded.$values[0]);
		return undefined;
	}
	const kind = descriptor.kind;
	switch (kind) {
		case 'unknown': return trackUnknownNumber(state, value);
		case 'string': case 'bool': return value;
		case 'int': case 'float': return encodeNumber(state, value, kind);
		case 'bigint': {
			const path = encodingPath(state);
			state.errors.push({ path, expected: 'JSON-compatible value', actual: 'bigint', message: `BigInt cannot be encoded as JSON at ${path}` });
			return undefined;
		}
		case 'unit': return null;
		case 'undefined': {
			const path = encodingPath(state);
			state.errors.push({ path, expected: 'JSON-compatible value', actual: 'undefined', message: `undefined cannot be encoded as JSON at ${path}` });
			return undefined;
		}
		case 'null': return value === null ? null : encodingFailure(state, 'null', value);
		case 'bytes': return value instanceof Uint8Array ? bytesToBase64(value) : encodingFailure(state, 'Bytes', value);
		case 'option': {
			if (value !== null && typeof value === 'object' && (value as { $tag?: unknown }).$tag === 'None') return null;
			if (value !== null && typeof value === 'object' && (value as { $tag?: unknown }).$tag === 'Some') return encodeDescriptor(state, (value as { $values: readonly unknown[] }).$values[0], descriptor.value, depth + 1);
			const path = encodingPath(state);
			state.errors.push({ path, expected: 'Option', actual: actualType(value), message: `Invalid Option value at ${path}` });
			return undefined;
		}
		case 'tuple': {
			if (!Array.isArray(value) || value.length !== descriptor.items.length) return encodingFailure(state, `tuple of length ${descriptor.items.length}`, value);
			const output: unknown[] = [];
			descriptor.items.forEach((item, index) => {
				const before = state.errors.length;
				const encoded = encodeChild(state, value[index], item, arrayPathPart(index), depth);
				if (state.errors.length === before) output.push(encoded);
			});
			return output;
		}
		case 'list': {
			if (!Array.isArray(value)) return encodingFailure(state, 'List', value);
			return encodeSequence(state, value, descriptor.item, depth);
		}
		case 'set': {
			if (!isSetIterable(value)) return encodingFailure(state, 'Set', value);
			return encodeSequence(state, [...value], descriptor.item, depth);
		}
		case 'map': {
			if (!isMapIterable(value) || descriptor.key.kind !== 'string') {
				const path = encodingPath(state);
				state.errors.push({ path, expected: 'Map<String, T>', actual: actualType(value), message: `Only Map<String, T> can be encoded as JSON at ${path}` });
				return undefined;
			}
			const output: Record<string, unknown> = {};
			for (const [key, item] of value) {
				if (typeof key !== 'string') {
					const path = encodingPath(state);
					state.errors.push({ path, expected: 'String key', actual: typeof key, message: `Map key must be String at ${path}` });
					continue;
				}
				const before = state.errors.length;
				const encoded = encodeChild(state, item, descriptor.value, key, depth);
				if (state.errors.length === before) setJsonMember(output, key, encoded);
			}
			return rememberJsonObject(state, output);
		}
		case 'record': {
			if (value === null || typeof value !== 'object') return encodingFailure(state, descriptor.name, value);
			const output: Record<string, unknown> = {};
			for (const [name, rawField] of Object.entries(descriptor.fields)) {
				const mapped = 'type' in rawField;
				const type = mapped ? rawField.type : rawField;
				const jsonName = (mapped ? rawField.jsonName : undefined) ?? name;
				const field = getJsonMember(value as Record<string, unknown>, name);
				const before = state.errors.length;
				const encoded = encodeChild(state, field, type, typeof jsonName === 'string' ? jsonName : `${jsonName}`, depth);
				if (state.errors.length === before) setJsonMember(output, jsonName, encoded);
			}
			return rememberJsonObject(state, output);
		}
		case 'result': return encodeTagged(state, value, { Ok: [descriptor.value], Err: [descriptor.error] }, depth);
		case 'enum': return encodeTagged(state, value, descriptor.variants, depth);
	}
}

function encodeSequence(state: EncodingState, values: readonly unknown[], descriptor: FfiTypeDescriptor, depth: number): unknown[] {
	const output: unknown[] = [];
	values.forEach((item, index) => {
		const before = state.errors.length;
		const encoded = encodeChild(state, item, descriptor, arrayPathPart(index), depth);
		if (state.errors.length === before) output.push(encoded);
	});
	return output;
}

function encodeTagged(state: EncodingState, value: unknown, variants: Readonly<Record<string, readonly FfiTypeDescriptor[]>>, depth: number): unknown {
	if (value === null || typeof value !== 'object') return encodingFailure(state, 'enum', value);
	const source = value as Record<string, unknown>; const tag = getJsonMember(source, '$tag');
	if (typeof tag !== 'string') return encodingFailure(state, 'enum', value);
	const payload = getJsonMember(source, '$values');
	if (!Array.isArray(payload)) return encodingFailure(state, 'enum', value);
	const descriptors = taggedDescriptors(variants, tag, payload);
	if (descriptors === undefined) {
		const path = encodingPath(state);
		state.errors.push({ path, expected: `one of ${Object.keys(variants).join(', ')}`, actual: tag, message: `Unknown or invalid enum variant ${tag} at ${path}` });
		return undefined;
	}
	const values: unknown[] = [];
	state.path.push('values');
	try {
		for (let index = 0; index < descriptors.length; index++) {
			const before = state.errors.length;
			const encoded = encodeChild(state, payload[index], descriptors[index]!, index, depth);
			if (state.errors.length === before) values.push(encoded);
		}
	}
	finally { state.path.pop(); }
	return rememberJsonObject(state, { tag, values });
}

// JSON.stringify unboxes Number objects after the replacer runs. Test the
// internal slot with the intrinsic: prototype/tag probes can invoke Proxy
// traps and change what JSON.stringify would have visited.
const numberValueOf = Number.prototype.valueOf;
// A NumberData internal slot is an immutable property of object identity.
// Cache only that brand, never a value or a user conversion result.
const numberObjectBrands = new WeakMap<object, boolean>();
function isNumberObject(value: object): boolean {
	if (Array.isArray(value)) return false;
	const cached = numberObjectBrands.get(value);
	if (cached !== undefined) return cached;
	let numberObject = false;
	try { Reflect.apply(numberValueOf, value, []); numberObject = true; } catch { /* Other objects lack NumberData. */ }
	numberObjectBrands.set(value, numberObject);
	return numberObject;
}

// Unknown may supply getters or toJSON. Check what JSON.stringify visits
// and keep only the active ancestors, even for repeated references.
function checkUnknownNumbers(errors: JsonError[], typedObjects?: readonly object[]) {
	// Objects allocated by the typed walk cannot be boxed numbers.
	const knownJsonObjects = typedObjects && new WeakSet<object>();
	// Do not invoke an iterator installed by a user getter during encoding.
	if (typedObjects !== undefined && knownJsonObjects !== undefined) {
		for (let index = 0; index < typedObjects.length; index++) knownJsonObjects.add(typedObjects[index]!);
	}
	const holders: object[] = [];
	const keys: string[] = [];
	return function (this: object, key: string, item: unknown): unknown {
		if (item === null || (typeof item !== 'object' && typeof item !== 'number')) return item;
		// Use the same ToNumber conversion as JSON.stringify exactly once.
		const value = typeof item === 'object' && !knownJsonObjects?.has(item) && isNumberObject(item) ? +item : item;
		if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
		while (holders.length && holders[holders.length - 1] !== this) {
			holders.pop();
			keys.pop();
		}
		if (typeof value === 'object') {
			holders.push(value);
			keys.push(key);
			return value;
		}
		let path = '$';
		for (let i = 0; i < holders.length; i++) {
			const part = keys[i + 1] ?? key;
			path += Array.isArray(holders[i]) ? `[${part}]` : `.${part}`;
		}
		return encodeNumberAt(value, 'float', path, errors);
	};
}

export function encodeJsonValue(value: unknown, descriptor: FfiTypeDescriptor): Result<string, readonly JsonError[]> {
	const state: EncodingState = { path: [], errors: [], needsNumberReplacer: false };
	const encoded = encodeDescriptor(state, value, descriptor);
	if (state.errors.length > 0) return Err(state.errors);
	try {
		const text = JSON.stringify(encoded, state.needsNumberReplacer ? checkUnknownNumbers(state.errors, state.typedObjects) : undefined);
		if (state.errors.length > 0) return Err(state.errors);
		return text === undefined ? failure('$', 'JSON-serializable value', value) : Ok(text);
	} catch (error) { return Err([{ path: '$', expected: 'JSON-serializable value', actual: actualType(value), message: error instanceof Error ? error.message : String(error) }]); }
}

type DescriptorResult = Result<unknown, readonly JsonError[]>;
interface DescriptorRequest { readonly value: unknown; readonly descriptor: FfiTypeDescriptor; readonly path: string }
type DescriptorTraversal = Generator<DescriptorRequest, DescriptorResult, DescriptorResult>;

// A suspended visitor is a single descriptor frame. Drive child requests on
// an explicit stack to keep supported nested types independent of JS recursion.
function traverseDescriptorDeep(value: unknown, descriptor: FfiTypeDescriptor, path: string, visit: (value: unknown, descriptor: FfiTypeDescriptor, path: string) => DescriptorTraversal): DescriptorResult {
	interface Frame { readonly request: DescriptorRequest; readonly traversal: DescriptorTraversal; readonly previous: Frame | undefined }
	const active = new Map<FfiTypeDescriptor, Frame>();
	const stack: Frame[] = [];
	const enter = (request: DescriptorRequest): DescriptorResult | undefined => {
		const previous = active.get(request.descriptor);
		for (let ancestor = previous; ancestor !== undefined; ancestor = ancestor.previous) {
			if (Object.is(ancestor.request.value, request.value)) return failure(request.path, 'acyclic JSON traversal', request.value);
		}
		const frame: Frame = { request, traversal: visit(request.value, request.descriptor, request.path), previous };
		active.set(request.descriptor, frame);
		stack.push(frame);
		return undefined;
	};
	let result = enter({ value, descriptor, path });
	if (result !== undefined) return result;
	try {
		while (stack.length > 0) {
			const frame = stack[stack.length - 1]!;
			const step: IteratorResult<DescriptorRequest, DescriptorResult> = result === undefined ? frame.traversal.next() : frame.traversal.next(result);
			if (step.done) {
				stack.pop();
				if (frame.previous === undefined) active.delete(frame.request.descriptor);
				else active.set(frame.request.descriptor, frame.previous);
				result = step.value;
				if (stack.length === 0) return step.value;
			} else {
				// A public runtime caller can supply both a recursive descriptor and
				// cyclic data. Do not replace a recursion error with an infinite walk.
				result = enter(step.value);
			}
		}
		throw new Error('Descriptor traversal has no root');
	} finally {
		// Preserve iterator cleanup when a property getter or visitor throws.
		for (let index = stack.length - 1; index >= 0; index--) {
			try { stack[index]!.traversal.return(Err([])); } catch { /* Preserve the original error. */ }
		}
	}
}

function* decodeDescriptorDeep(value: unknown, descriptor: FfiTypeDescriptor, path: string): DescriptorTraversal {
	const kind = descriptor.kind;
	const leaf = decodeLeaf(kind, value, path);
	if (leaf !== undefined) return leaf;
	switch (kind) {
		case 'option': {
			if (value === null) return Ok(importNone());
			const decoded = yield { value, descriptor: descriptor.value, path };
			return decoded.$tag === 'Ok' ? Ok(importSome(decoded.$values[0])) : decoded;
		}
		case 'tuple': {
			if (!Array.isArray(value) || value.length !== descriptor.items.length) return failure(path, `tuple of length ${descriptor.items.length}`, value);
			const output: unknown[] = []; const errors: JsonError[] = [];
			const items = descriptor.items;
			const each = items.forEach;
			if (each !== standardArrayForEach) {
				Reflect.apply(each, items, [(item: FfiTypeDescriptor, index: number) => { const decoded = decodeDescriptor(value[index], item, `${path}[${index}]`, inlineDescriptorDepth); if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]); }]);
				return errors.length > 0 ? Err(errors) : Ok(output);
			}
			const length = arrayIterationLength(items);
			for (let index = 0; index < length; index++) {
				if (!(index in items)) continue;
				const item = items[index]!;
				const decoded = yield { value: value[index], descriptor: item, path: `${path}[${index}]` };
				if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]);
			}
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'list': {			if (!Array.isArray(value)) return failure(path, 'List', value);
			const output: unknown[] = []; const errors: JsonError[] = [];
			const each = value.forEach;
			if (each !== standardArrayForEach) {
				Reflect.apply(each, value, [(item: unknown, index: number) => { const decoded = decodeDescriptor(item, descriptor.item, `${path}[${index}]`, inlineDescriptorDepth); if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]); }]);
				return errors.length > 0 ? Err(errors) : Ok(output);
			}
			const length = arrayIterationLength(value);
			for (let index = 0; index < length; index++) {
				if (!(index in value)) continue;
				const decoded = yield { value: value[index], descriptor: descriptor.item, path: `${path}[${index}]` };
				if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]);
			}
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'set': {
			const decoded = yield { value, descriptor: { kind: 'list', item: descriptor.item }, path };
			return decoded.$tag === 'Ok' ? Ok(new ViruneSet(decoded.$values[0] as readonly unknown[])) : decoded;
		}
		case 'map': {
			if (descriptor.key.kind !== 'string') return Err([{ path, expected: 'Map with String keys', actual: 'unsupported key type', message: `Only Map<String, T> can be decoded from JSON at ${path}` }]);
			if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure(path, 'object', value);
			const entries: Array<readonly [string, unknown]> = []; const errors: JsonError[] = [];
			for (const [key, item] of Object.entries(value)) { const decoded = yield { value: item, descriptor: descriptor.value, path: `${path}.${key}` }; if (decoded.$tag === 'Ok') entries.push([key, decoded.$values[0]]); else errors.push(...decoded.$values[0]); }
			return errors.length > 0 ? Err(errors) : Ok(new ViruneMap(entries));
		}
		case 'record': {
			if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure(path, descriptor.name, value);
			const source = value as Record<string, unknown>; const output: Record<string, unknown> = Object.create(null); const errors: JsonError[] = [];
			const acceptedNames = descriptor.strict === true ? new Set<string>() : undefined;
			for (const [name, rawField] of Object.entries(descriptor.fields)) {
				const mapped = 'type' in rawField;
				const type = mapped ? rawField.type : rawField;
				const jsonName = (mapped ? rawField.jsonName : undefined) ?? name;
				acceptedNames?.add(jsonName);
				if (mapped && rawField.hasDefault === true && !Object.hasOwn(source, jsonName)) { output[name] = rawField.defaultValue; continue; }
				const decoded = yield { value: getJsonMember(source, jsonName), descriptor: type, path: `${path}.${jsonName}` };
				if (decoded.$tag === 'Ok') output[name] = decoded.$values[0]; else errors.push(...decoded.$values[0]);
			}
			if (acceptedNames !== undefined) for (const name of Object.keys(source)) if (!acceptedNames.has(name)) errors.push({ path: `${path}.${name}`, expected: 'no additional field', actual: actualType(source[name]), message: `Unexpected field ${name} at ${path}` });
			if (errors.length > 0) return Err(errors);
			// The decoder owns this record; attach its nominal metadata without copying its fields.
			Object.defineProperty(output, '$type', { value: descriptor.typeId ?? descriptor.name, enumerable: false });
			return Ok(output);
		}
		case 'result': return yield* decodeTaggedDeep(value, path, { Ok: [descriptor.value], Err: [descriptor.error] });
		case 'enum': return yield* decodeTaggedDeep(value, path, descriptor.variants, descriptor.typeId ?? descriptor.name);
		default: throw new Error('Unexpected leaf descriptor');
	}
}

function* decodeTaggedDeep(value: unknown, path: string, variants: Readonly<Record<string, readonly FfiTypeDescriptor[]>>, typeId?: string): DescriptorTraversal {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure(path, 'tagged enum object', value);
	const source = value as Record<string, unknown>; const tag = getJsonMember(source, 'tag'); const values = getJsonMember(source, 'values');
	if (typeof tag !== 'string' || !Array.isArray(values)) return failure(path, '{ tag: String, values: List }', value);
	const descriptors = taggedDescriptors(variants, tag, values);
	if (descriptors === undefined) return Err([{ path, expected: `one of ${Object.keys(variants).join(', ')}`, actual: tag, message: `Unknown or invalid enum variant ${tag} at ${path}` }]);
	const output: unknown[] = []; const errors: JsonError[] = [];
	for (let index = 0; index < descriptors.length; index++) { const decoded = yield { value: values[index], descriptor: descriptors[index]!, path: `${path}.values[${index}]` }; if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]); }
	return errors.length > 0 ? Err(errors) : Ok(makeVariant(tag, output, typeId));
}

function encodeDeepSubtree(state: EncodingState, value: unknown, descriptor: FfiTypeDescriptor, path: string): DescriptorResult {
	return traverseDescriptorDeep(value, descriptor, path, (child, type, at) => encodeDescriptorDeep(state, child, type, at));
}

function encodeDeepLeaf(state: EncodingState, kind: FfiTypeDescriptor['kind'], value: unknown, path: string): DescriptorResult | undefined {
	switch (kind) {
		case 'unknown': return Ok(trackUnknownNumber(state, value));
		case 'string': case 'bool': return Ok(value);
		case 'int': case 'float': {
			if (!Object.is(value, -0) && (kind === 'int' ? Number.isSafeInteger(value) : Number.isFinite(value))) return Ok(value);
			const errors: JsonError[] = [];
			const encoded = encodeNumberAt(value, kind, path, errors);
			return errors.length > 0 ? Err(errors) : Ok(encoded);
		}
		case 'bigint': return Err([{ path, expected: 'JSON-compatible value', actual: 'bigint', message: `BigInt cannot be encoded as JSON at ${path}` }]);
		case 'unit': return Ok(null);
		case 'undefined': return Err([{ path, expected: 'JSON-compatible value', actual: 'undefined', message: `undefined cannot be encoded as JSON at ${path}` }]);
		case 'null': return value === null ? Ok(null) : failure(path, 'null', value);
		case 'bytes': return value instanceof Uint8Array ? Ok(bytesToBase64(value)) : failure(path, 'Bytes', value);
		default: return undefined;
	}
}

function* encodeDescriptorDeep(state: EncodingState, value: unknown, descriptor: FfiTypeDescriptor, path: string): DescriptorTraversal {
	const kind = descriptor.kind;
	const leaf = encodeDeepLeaf(state, kind, value, path);
	if (leaf !== undefined) return leaf;
	switch (kind) {
		case 'option': {
			if (value !== null && typeof value === 'object' && (value as { $tag?: unknown }).$tag === 'None') return Ok(null);
			if (value !== null && typeof value === 'object' && (value as { $tag?: unknown }).$tag === 'Some') return yield { value: (value as { $values: readonly unknown[] }).$values[0], descriptor: descriptor.value, path };
			return Err([{ path, expected: 'Option', actual: actualType(value), message: `Invalid Option value at ${path}` }]);
		}
		case 'tuple': {
			if (!Array.isArray(value) || value.length !== descriptor.items.length) return failure(path, `tuple of length ${descriptor.items.length}`, value);
			const output: unknown[] = []; const errors: JsonError[] = [];
			const items = descriptor.items;
			const each = items.forEach;
			if (each !== standardArrayForEach) {
				Reflect.apply(each, items, [(item: FfiTypeDescriptor, index: number) => { const encoded = encodeDeepSubtree(state, value[index], item, `${path}[${index}]`); if (encoded.$tag === 'Ok') output.push(encoded.$values[0]); else errors.push(...encoded.$values[0]); }]);
				return errors.length > 0 ? Err(errors) : Ok(output);
			}
			const length = arrayIterationLength(items);
			for (let index = 0; index < length; index++) {
				if (!(index in items)) continue;
				const item = items[index]!;
				const encoded = yield { value: value[index], descriptor: item, path: `${path}[${index}]` };
				if (encoded.$tag === 'Ok') output.push(encoded.$values[0]); else errors.push(...encoded.$values[0]);
			}
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'list': {
			if (!Array.isArray(value)) return failure(path, 'List', value);
			return yield* encodeSequenceDeep(state, value, descriptor.item, path);
		}
		case 'set': {
			if (!isSetIterable(value)) return failure(path, 'Set', value);
			return yield* encodeSequenceDeep(state, [...value], descriptor.item, path);
		}
		case 'map': {
			if (!isMapIterable(value) || descriptor.key.kind !== 'string') return Err([{ path, expected: 'Map<String, T>', actual: actualType(value), message: `Only Map<String, T> can be encoded as JSON at ${path}` }]);
			const output: Record<string, unknown> = {}; const errors: JsonError[] = [];
			for (const [key, item] of value) { if (typeof key !== 'string') { errors.push({ path, expected: 'String key', actual: typeof key, message: `Map key must be String at ${path}` }); continue; } const encoded = yield { value: item, descriptor: descriptor.value, path: `${path}.${key}` }; if (encoded.$tag === 'Ok') setJsonMember(output, key, encoded.$values[0]); else errors.push(...encoded.$values[0]); }
			return errors.length > 0 ? Err(errors) : Ok(rememberJsonObject(state, output));
		}
		case 'record': {
			if (value === null || typeof value !== 'object') return failure(path, descriptor.name, value);
			const output: Record<string, unknown> = {}; const errors: JsonError[] = [];
			for (const [name, rawField] of Object.entries(descriptor.fields)) {
				const mapped = 'type' in rawField;
				const type = mapped ? rawField.type : rawField;
				const jsonName = (mapped ? rawField.jsonName : undefined) ?? name;
				const encoded = yield { value: getJsonMember(value as Record<string, unknown>, name), descriptor: type, path: `${path}.${jsonName}` };
				if (encoded.$tag === 'Ok') setJsonMember(output, jsonName, encoded.$values[0]); else errors.push(...encoded.$values[0]);
			}
			return errors.length > 0 ? Err(errors) : Ok(rememberJsonObject(state, output));
		}
		case 'result': return yield* encodeTaggedDeep(state, value, path, { Ok: [descriptor.value], Err: [descriptor.error] });
		case 'enum': return yield* encodeTaggedDeep(state, value, path, descriptor.variants);
		default: throw new Error('Unexpected leaf descriptor');
	}
}

function* encodeSequenceDeep(state: EncodingState, values: readonly unknown[], descriptor: FfiTypeDescriptor, path: string): DescriptorTraversal {
	const output: unknown[] = []; const errors: JsonError[] = [];
	const each = values.forEach;
	if (each !== standardArrayForEach) {
		Reflect.apply(each, values, [(item: unknown, index: number) => { const encoded = encodeDeepSubtree(state, item, descriptor, `${path}[${index}]`); if (encoded.$tag === 'Ok') output.push(encoded.$values[0]); else errors.push(...encoded.$values[0]); }]);
		return errors.length > 0 ? Err(errors) : Ok(output);
	}
	const length = arrayIterationLength(values);
	for (let index = 0; index < length; index++) {
		if (!(index in values)) continue;
		const encoded = yield { value: values[index], descriptor, path: `${path}[${index}]` };
		if (encoded.$tag === 'Ok') output.push(encoded.$values[0]); else errors.push(...encoded.$values[0]);
	}
	return errors.length > 0 ? Err(errors) : Ok(output);
}

function* encodeTaggedDeep(state: EncodingState, value: unknown, path: string, variants: Readonly<Record<string, readonly FfiTypeDescriptor[]>>): DescriptorTraversal {
	if (value === null || typeof value !== 'object') return failure(path, 'enum', value);
	const source = value as Record<string, unknown>; const tag = getJsonMember(source, '$tag');
	if (typeof tag !== 'string') return failure(path, 'enum', value);
	const payload = getJsonMember(source, '$values');
	if (!Array.isArray(payload)) return failure(path, 'enum', value);
	const descriptors = taggedDescriptors(variants, tag, payload);
	if (descriptors === undefined) return Err([{ path, expected: `one of ${Object.keys(variants).join(', ')}`, actual: tag, message: `Unknown or invalid enum variant ${tag} at ${path}` }]);
	const values: unknown[] = []; const errors: JsonError[] = [];
	for (let index = 0; index < descriptors.length; index++) { const encoded = yield { value: payload[index], descriptor: descriptors[index]!, path: `${path}.values[${index}]` }; if (encoded.$tag === 'Ok') values.push(encoded.$values[0]); else errors.push(...encoded.$values[0]); }
	return errors.length > 0 ? Err(errors) : Ok(rememberJsonObject(state, { tag, values }));
}
