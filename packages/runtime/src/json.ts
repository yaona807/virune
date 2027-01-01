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

function decodeDescriptor(value: unknown, descriptor: FfiTypeDescriptor, path: string): Result<unknown, readonly JsonError[]> {
	switch (descriptor.kind) {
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
		case 'option': {
			if (value === null) return Ok(importNone());
			const decoded = decodeDescriptor(value, descriptor.value, path);
			return decoded.$tag === 'Ok' ? Ok(importSome(decoded.$values[0])) : decoded;
		}
		case 'tuple': {
			if (!Array.isArray(value) || value.length !== descriptor.items.length) return failure(path, `tuple of length ${descriptor.items.length}`, value);
			const output: unknown[] = []; const errors: JsonError[] = [];
			descriptor.items.forEach((item, index) => { const decoded = decodeDescriptor(value[index], item, `${path}[${index}]`); if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]); });
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'list': {			if (!Array.isArray(value)) return failure(path, 'List', value);
			const output: unknown[] = []; const errors: JsonError[] = [];
			value.forEach((item, index) => { const decoded = decodeDescriptor(item, descriptor.item, `${path}[${index}]`); if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]); });
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'set': {
			const decoded = decodeDescriptor(value, { kind: 'list', item: descriptor.item }, path);
			return decoded.$tag === 'Ok' ? Ok(new ViruneSet(decoded.$values[0] as readonly unknown[])) : decoded;
		}
		case 'map': {
			if (descriptor.key.kind !== 'string') return Err([{ path, expected: 'Map with String keys', actual: 'unsupported key type', message: `Only Map<String, T> can be decoded from JSON at ${path}` }]);
			if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure(path, 'object', value);
			const entries: Array<readonly [string, unknown]> = []; const errors: JsonError[] = [];
			for (const [key, item] of Object.entries(value)) { const decoded = decodeDescriptor(item, descriptor.value, `${path}.${key}`); if (decoded.$tag === 'Ok') entries.push([key, decoded.$values[0]]); else errors.push(...decoded.$values[0]); }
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
				const decoded = decodeDescriptor(getJsonMember(source, jsonName), type, `${path}.${jsonName}`);
				if (decoded.$tag === 'Ok') output[name] = decoded.$values[0]; else errors.push(...decoded.$values[0]);
			}
			if (acceptedNames !== undefined) for (const name of Object.keys(source)) if (!acceptedNames.has(name)) errors.push({ path: `${path}.${name}`, expected: 'no additional field', actual: actualType(source[name]), message: `Unexpected field ${name} at ${path}` });
			if (errors.length > 0) return Err(errors);
			// The decoder owns this record; attach its nominal metadata without copying its fields.
			Object.defineProperty(output, '$type', { value: descriptor.typeId ?? descriptor.name, enumerable: false });
			return Ok(output);
		}
		case 'result': return decodeTagged(value, path, { Ok: [descriptor.value], Err: [descriptor.error] });
		case 'enum': return decodeTagged(value, path, descriptor.variants, descriptor.typeId ?? descriptor.name);
	}
}

function decodeTagged(value: unknown, path: string, variants: Readonly<Record<string, readonly FfiTypeDescriptor[]>>, typeId?: string): Result<unknown, readonly JsonError[]> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return failure(path, 'tagged enum object', value);
	const source = value as Record<string, unknown>; const tag = getJsonMember(source, 'tag'); const values = getJsonMember(source, 'values');
	if (typeof tag !== 'string' || !Array.isArray(values)) return failure(path, '{ tag: String, values: List }', value);
	const descriptors = taggedDescriptors(variants, tag, values);
	if (descriptors === undefined) return Err([{ path, expected: `one of ${Object.keys(variants).join(', ')}`, actual: tag, message: `Unknown or invalid enum variant ${tag} at ${path}` }]);
	const output: unknown[] = []; const errors: JsonError[] = [];
	for (let index = 0; index < descriptors.length; index++) { const decoded = decodeDescriptor(values[index], descriptors[index]!, `${path}.values[${index}]`); if (decoded.$tag === 'Ok') output.push(decoded.$values[0]); else errors.push(...decoded.$values[0]); }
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
interface EncodingState {
	readonly path: (string | number)[];
	readonly errors: JsonError[];
	needsNumberReplacer: boolean;
}

function encodingPath(state: EncodingState): string {
	let path = '$';
	for (const part of state.path) path += typeof part === 'number' ? `[${part}]` : `.${part}`;
	return path;
}

function encodeChild(state: EncodingState, value: unknown, descriptor: FfiTypeDescriptor, part: string | number): unknown {
	state.path.push(part);
	const result = encodeDescriptor(state, value, descriptor);
	state.path.pop();
	return result;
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

function encodeDescriptor(state: EncodingState, value: unknown, descriptor: FfiTypeDescriptor): unknown {
	const kind = descriptor.kind;
	switch (kind) {
		case 'unknown':
			// Validate direct and nested numbers in the same traversal, so
			// an invalid leaf cannot mask its siblings or reorder errors.
			if (typeof value === 'number') {
				if (!Number.isFinite(value) || Object.is(value, -0)) state.needsNumberReplacer = true;
			} else if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
				state.needsNumberReplacer = true;
			}
			return value;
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
			if (value !== null && typeof value === 'object' && (value as { $tag?: unknown }).$tag === 'Some') return encodeDescriptor(state, (value as { $values: readonly unknown[] }).$values[0], descriptor.value);
			const path = encodingPath(state);
			state.errors.push({ path, expected: 'Option', actual: actualType(value), message: `Invalid Option value at ${path}` });
			return undefined;
		}
		case 'tuple': {
			if (!Array.isArray(value) || value.length !== descriptor.items.length) return encodingFailure(state, `tuple of length ${descriptor.items.length}`, value);
			const output: unknown[] = [];
			descriptor.items.forEach((item, index) => output.push(encodeChild(state, value[index], item, index)));
			return output;
		}
		case 'list': {
			if (!Array.isArray(value)) return encodingFailure(state, 'List', value);
			return encodeSequence(state, value, descriptor.item);
		}
		case 'set': {
			if (!isSetIterable(value)) return encodingFailure(state, 'Set', value);
			return encodeSequence(state, [...value], descriptor.item);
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
				setJsonMember(output, key, encodeChild(state, item, descriptor.value, key));
			}
			return output;
		}
		case 'record': {
			if (value === null || typeof value !== 'object') return encodingFailure(state, descriptor.name, value);
			const output: Record<string, unknown> = {};
			for (const [name, rawField] of Object.entries(descriptor.fields)) {
				const mapped = 'type' in rawField;
				const type = mapped ? rawField.type : rawField;
				const jsonName = (mapped ? rawField.jsonName : undefined) ?? name;
				const field = getJsonMember(value as Record<string, unknown>, name);
				setJsonMember(output, jsonName, encodeChild(state, field, type, jsonName));
			}
			return output;
		}
		case 'result': return encodeTagged(state, value, { Ok: [descriptor.value], Err: [descriptor.error] });
		case 'enum': return encodeTagged(state, value, descriptor.variants);
	}
}

function encodeSequence(state: EncodingState, values: readonly unknown[], descriptor: FfiTypeDescriptor): unknown[] {
	const output: unknown[] = [];
	values.forEach((item, index) => output.push(encodeChild(state, item, descriptor, index)));
	return output;
}

function encodeTagged(state: EncodingState, value: unknown, variants: Readonly<Record<string, readonly FfiTypeDescriptor[]>>): unknown {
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
	for (let index = 0; index < descriptors.length; index++) values.push(encodeChild(state, payload[index], descriptors[index]!, index));
	state.path.pop();
	return { tag, values };
}

// JSON.stringify unboxes Number objects after the replacer runs. Check
// the internal number slot without invoking user-defined conversion.
function isNumberObject(value: object): boolean {
	if (Array.isArray(value)) return false;
	try {
		// Avoid throwing for each plain object. A custom tag can be a
		// getter, so use the built-in tag only when no override exists.
		if (!(Symbol.toStringTag in value) && Object.prototype.toString.call(value) !== '[object Number]') return false;
		Number.prototype.valueOf.call(value);
		return true;
	} catch { return false; }
}

// Unknown may supply getters or toJSON. Check what JSON.stringify visits
// and keep only the active ancestors, even for repeated references.
function checkUnknownNumbers(errors: JsonError[]) {
	const holders: object[] = [];
	const keys: string[] = [];
	return function (this: object, key: string, item: unknown): unknown {
		if (item === null || (typeof item !== 'object' && typeof item !== 'number')) return item;
		// Use the same ToNumber conversion as JSON.stringify exactly once.
		const value = typeof item === 'object' && isNumberObject(item) ? +item : item;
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
		const text = JSON.stringify(encoded, state.needsNumberReplacer ? checkUnknownNumbers(state.errors) : undefined);
		if (state.errors.length > 0) return Err(state.errors);
		return text === undefined ? failure('$', 'JSON-serializable value', value) : Ok(text);
	} catch (error) { return Err([{ path: '$', expected: 'JSON-serializable value', actual: actualType(value), message: error instanceof Error ? error.message : String(error) }]); }
}
