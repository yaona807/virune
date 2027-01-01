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
const failure = (path: string, expected: string, value: unknown): Result<never, readonly JsonError[]> => Err([{ path, expected, actual: actualType(value), message: `Expected ${expected} at ${path}, received ${actualType(value)}` }]);

export const decodeUnknown: Decoder<unknown> = value => Ok(value);
export const decodeString: Decoder<string> = (value, path = '$') => typeof value === 'string' ? Ok(value) : failure(path, 'String', value);
export const decodeBool: Decoder<boolean> = (value, path = '$') => typeof value === 'boolean' ? Ok(value) : failure(path, 'Bool', value);
export const decodeInt: Decoder<number> = (value, path = '$') => typeof value === 'number' && Number.isSafeInteger(value) ? Ok(value) : failure(path, 'Int', value);
export const decodeFloat: Decoder<number> = (value, path = '$') => typeof value === 'number' ? Ok(value) : failure(path, 'Float', value);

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

function encodeLeaf(kind: FfiTypeDescriptor['kind'], value: unknown, path: string): DescriptorResult | undefined {
	switch (kind) {
		case 'unknown': return Ok(value);
		case 'string': case 'bool': case 'int': case 'float': return Ok(value);
		case 'bigint': return Err([{ path, expected: 'JSON-compatible value', actual: 'bigint', message: `BigInt cannot be encoded as JSON at ${path}` }]);
		case 'unit': return Ok(null);
		case 'undefined': return Err([{ path, expected: 'JSON-compatible value', actual: 'undefined', message: `undefined cannot be encoded as JSON at ${path}` }]);
		case 'null': return value === null ? Ok(null) : failure(path, 'null', value);
		case 'bytes': return value instanceof Uint8Array ? Ok(bytesToBase64(value)) : failure(path, 'Bytes', value);
		default: return undefined;
	}
}

function encodeDescriptor(value: unknown, descriptor: FfiTypeDescriptor, path: string, depth = 0): Result<unknown, readonly JsonError[]> {
	if (depth >= inlineDescriptorDepth) return traverseDescriptorDeep(value, descriptor, path, encodeDescriptorDeep);
	const kind = descriptor.kind;
	const leaf = encodeLeaf(kind, value, path);
	if (leaf !== undefined) return leaf;
	switch (kind) {
		case 'option': {
			if (value !== null && typeof value === 'object' && (value as { $tag?: unknown }).$tag === 'None') return Ok(null);
			if (value !== null && typeof value === 'object' && (value as { $tag?: unknown }).$tag === 'Some') return encodeDescriptor((value as { $values: readonly unknown[] }).$values[0], descriptor.value, path, depth + 1);
			return Err([{ path, expected: 'Option', actual: actualType(value), message: `Invalid Option value at ${path}` }]);
		}
		case 'tuple': {
			if (!Array.isArray(value) || value.length !== descriptor.items.length) return failure(path, `tuple of length ${descriptor.items.length}`, value);
			const output: unknown[] = []; const errors: JsonError[] = [];
			descriptor.items.forEach((item, index) => { const encoded = encodeDescriptor(value[index], item, `${path}[${index}]`, depth + 1); if (encoded.$tag === 'Ok') output.push(encoded.$values[0]); else errors.push(...encoded.$values[0]); });
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'list': {
			if (!Array.isArray(value)) return failure(path, 'List', value);
			return encodeSequence(value, descriptor.item, path, depth);
		}
		case 'set': {
			if (!isSetIterable(value)) return failure(path, 'Set', value);
			return encodeSequence([...value], descriptor.item, path, depth);
		}
		case 'map': {
			if (!isMapIterable(value) || descriptor.key.kind !== 'string') return Err([{ path, expected: 'Map<String, T>', actual: actualType(value), message: `Only Map<String, T> can be encoded as JSON at ${path}` }]);
			const output: Record<string, unknown> = {}; const errors: JsonError[] = [];
			for (const [key, item] of value) { if (typeof key !== 'string') { errors.push({ path, expected: 'String key', actual: typeof key, message: `Map key must be String at ${path}` }); continue; } const encoded = encodeDescriptor(item, descriptor.value, `${path}.${key}`, depth + 1); if (encoded.$tag === 'Ok') setJsonMember(output, key, encoded.$values[0]); else errors.push(...encoded.$values[0]); }
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'record': {
			if (value === null || typeof value !== 'object') return failure(path, descriptor.name, value);
			const output: Record<string, unknown> = {}; const errors: JsonError[] = [];
			for (const [name, rawField] of Object.entries(descriptor.fields)) {
				const mapped = 'type' in rawField;
				const type = mapped ? rawField.type : rawField;
				const jsonName = (mapped ? rawField.jsonName : undefined) ?? name;
				const encoded = encodeDescriptor(getJsonMember(value as Record<string, unknown>, name), type, `${path}.${jsonName}`, depth + 1);
				if (encoded.$tag === 'Ok') setJsonMember(output, jsonName, encoded.$values[0]); else errors.push(...encoded.$values[0]);
			}
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'result': return encodeTagged(value, path, { Ok: [descriptor.value], Err: [descriptor.error] }, depth);
		case 'enum': return encodeTagged(value, path, descriptor.variants, depth);
		default: throw new Error('Unexpected leaf descriptor');
	}
}

function encodeSequence(values: readonly unknown[], descriptor: FfiTypeDescriptor, path: string, depth: number): Result<unknown, readonly JsonError[]> {
	const output: unknown[] = []; const errors: JsonError[] = [];
	values.forEach((item, index) => { const encoded = encodeDescriptor(item, descriptor, `${path}[${index}]`, depth + 1); if (encoded.$tag === 'Ok') output.push(encoded.$values[0]); else errors.push(...encoded.$values[0]); });
	return errors.length > 0 ? Err(errors) : Ok(output);
}

function encodeTagged(value: unknown, path: string, variants: Readonly<Record<string, readonly FfiTypeDescriptor[]>>, depth: number): Result<unknown, readonly JsonError[]> {
	if (value === null || typeof value !== 'object') return failure(path, 'enum', value);
	const source = value as Record<string, unknown>; const tag = getJsonMember(source, '$tag');
	if (typeof tag !== 'string') return failure(path, 'enum', value);
	const payload = getJsonMember(source, '$values');
	if (!Array.isArray(payload)) return failure(path, 'enum', value);
	const descriptors = taggedDescriptors(variants, tag, payload);
	if (descriptors === undefined) return Err([{ path, expected: `one of ${Object.keys(variants).join(', ')}`, actual: tag, message: `Unknown or invalid enum variant ${tag} at ${path}` }]);
	const values: unknown[] = []; const errors: JsonError[] = [];
	for (let index = 0; index < descriptors.length; index++) { const encoded = encodeDescriptor(payload[index], descriptors[index]!, `${path}.values[${index}]`, depth + 1); if (encoded.$tag === 'Ok') values.push(encoded.$values[0]); else errors.push(...encoded.$values[0]); }
	return errors.length > 0 ? Err(errors) : Ok({ tag, values });
}

export function encodeJsonValue(value: unknown, descriptor: FfiTypeDescriptor): Result<string, readonly JsonError[]> {
	const encoded = encodeDescriptor(value, descriptor, '$');
	if (encoded.$tag === 'Err') return encoded;
	try { return Ok(JSON.stringify(encoded.$values[0])); }
	catch (error) { return Err([{ path: '$', expected: 'JSON-serializable value', actual: actualType(value), message: error instanceof Error ? error.message : String(error) }]); }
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

function* encodeDescriptorDeep(value: unknown, descriptor: FfiTypeDescriptor, path: string): DescriptorTraversal {
	const kind = descriptor.kind;
	const leaf = encodeLeaf(kind, value, path);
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
				Reflect.apply(each, items, [(item: FfiTypeDescriptor, index: number) => { const encoded = encodeDescriptor(value[index], item, `${path}[${index}]`, inlineDescriptorDepth); if (encoded.$tag === 'Ok') output.push(encoded.$values[0]); else errors.push(...encoded.$values[0]); }]);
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
			return yield* encodeSequenceDeep(value, descriptor.item, path);
		}
		case 'set': {
			if (!isSetIterable(value)) return failure(path, 'Set', value);
			return yield* encodeSequenceDeep([...value], descriptor.item, path);
		}
		case 'map': {
			if (!isMapIterable(value) || descriptor.key.kind !== 'string') return Err([{ path, expected: 'Map<String, T>', actual: actualType(value), message: `Only Map<String, T> can be encoded as JSON at ${path}` }]);
			const output: Record<string, unknown> = {}; const errors: JsonError[] = [];
			for (const [key, item] of value) { if (typeof key !== 'string') { errors.push({ path, expected: 'String key', actual: typeof key, message: `Map key must be String at ${path}` }); continue; } const encoded = yield { value: item, descriptor: descriptor.value, path: `${path}.${key}` }; if (encoded.$tag === 'Ok') setJsonMember(output, key, encoded.$values[0]); else errors.push(...encoded.$values[0]); }
			return errors.length > 0 ? Err(errors) : Ok(output);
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
			return errors.length > 0 ? Err(errors) : Ok(output);
		}
		case 'result': return yield* encodeTaggedDeep(value, path, { Ok: [descriptor.value], Err: [descriptor.error] });
		case 'enum': return yield* encodeTaggedDeep(value, path, descriptor.variants);
		default: throw new Error('Unexpected leaf descriptor');
	}
}

function* encodeSequenceDeep(values: readonly unknown[], descriptor: FfiTypeDescriptor, path: string): DescriptorTraversal {
	const output: unknown[] = []; const errors: JsonError[] = [];
	const each = values.forEach;
	if (each !== standardArrayForEach) {
		Reflect.apply(each, values, [(item: unknown, index: number) => { const encoded = encodeDescriptor(item, descriptor, `${path}[${index}]`, inlineDescriptorDepth); if (encoded.$tag === 'Ok') output.push(encoded.$values[0]); else errors.push(...encoded.$values[0]); }]);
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

function* encodeTaggedDeep(value: unknown, path: string, variants: Readonly<Record<string, readonly FfiTypeDescriptor[]>>): DescriptorTraversal {
	if (value === null || typeof value !== 'object') return failure(path, 'enum', value);
	const source = value as Record<string, unknown>; const tag = getJsonMember(source, '$tag');
	if (typeof tag !== 'string') return failure(path, 'enum', value);
	const payload = getJsonMember(source, '$values');
	if (!Array.isArray(payload)) return failure(path, 'enum', value);
	const descriptors = taggedDescriptors(variants, tag, payload);
	if (descriptors === undefined) return Err([{ path, expected: `one of ${Object.keys(variants).join(', ')}`, actual: tag, message: `Unknown or invalid enum variant ${tag} at ${path}` }]);
	const values: unknown[] = []; const errors: JsonError[] = [];
	for (let index = 0; index < descriptors.length; index++) { const encoded = yield { value: payload[index], descriptor: descriptors[index]!, path: `${path}.values[${index}]` }; if (encoded.$tag === 'Ok') values.push(encoded.$values[0]); else errors.push(...encoded.$values[0]); }
	return errors.length > 0 ? Err(errors) : Ok({ tag, values });
}
