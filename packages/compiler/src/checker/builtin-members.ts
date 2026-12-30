import type { TypeId } from '../source.js';
import type { TypeArena } from '../types/types.js';

export function builtinMember(arena: TypeArena, namedTypes: ReadonlyMap<string, TypeId>, namespace: string, member: string): TypeId | undefined {
	// Ordinary record fields also reach this lookup. Build just the requested
	// signature, keeping generic variables local to this use and arena.
	switch (namespace) {
		case 'Console':
			return member === 'print' ? arena.function([arena.string], arena.unit, [], false, ['Console']) : undefined;
		case 'Int':
			return member === 'toFloat' ? arena.function([arena.int], arena.float) : undefined;
		case 'Float':
			return member === 'toInt' ? arena.function([arena.float], arena.result(arena.int, arena.unknown)) : undefined;
		case 'Duration': {
			const duration = namedTypes.get('Duration') ?? arena.error;
			switch (member) {
				case 'milliseconds':
				case 'seconds':
				case 'minutes':
				case 'hours': return arena.function([arena.int], duration);
				case 'toMilliseconds': return arena.function([duration], arena.int);
				default: return undefined;
			}
		}
		case 'List': {
			const t = arena.variable('T');
			const u = arena.variable('U');
			switch (member) {
				case 'length': return arena.function([arena.list(t)], arena.int, ['T']);
				case 'isEmpty':
				case 'isNotEmpty': return arena.function([arena.list(t)], arena.bool, ['T']);
				case 'first':
				case 'last': return arena.function([arena.list(t)], arena.option(t), ['T']);
				case 'get': return arena.function([arena.list(t), arena.int], arena.option(t), ['T']);
				case 'append':
				case 'prepend': return arena.function([arena.list(t), t], arena.list(t), ['T']);
				case 'concat': return arena.function([arena.list(t), arena.list(t)], arena.list(t), ['T']);
				case 'take':
				case 'drop': return arena.function([arena.list(t), arena.int], arena.list(t), ['T']);
				case 'reverse': return arena.function([arena.list(t)], arena.list(t), ['T']);
				case 'map': return arena.function([arena.list(t), arena.function([t], u)], arena.list(u), ['T', 'U']);
				case 'flatMap': return arena.function([arena.list(t), arena.function([t], arena.list(u))], arena.list(u), ['T', 'U']);
				case 'filter': return arena.function([arena.list(t), arena.function([t], arena.bool)], arena.list(t), ['T']);
				case 'find': return arena.function([arena.list(t), arena.function([t], arena.bool)], arena.option(t), ['T']);
				case 'any':
				case 'all': return arena.function([arena.list(t), arena.function([t], arena.bool)], arena.bool, ['T']);
				case 'fold': return arena.function([arena.list(t), u, arena.function([u, t], u)], u, ['T', 'U']);
				case 'zip': return arena.function([arena.list(t), arena.list(u)], arena.list(arena.tuple([t, u])), ['T', 'U']);
				case 'enumerate': return arena.function([arena.list(t)], arena.list(arena.tuple([arena.int, t])), ['T']);
				case 'unique': return arena.function([arena.list(t)], arena.list(t), ['T']);
				case 'uniqueBy': return arena.function([arena.list(t), arena.function([t], u)], arena.list(t), ['T', 'U']);
				default: return undefined;
			}
		}
		case 'Map': {
			const t = arena.variable('T');
			const u = arena.variable('U');
			const f = arena.variable('F');
			switch (member) {
				case 'empty': return arena.function([], arena.map(t, u), ['T', 'U']);
				case 'get': return arena.function([arena.map(t, u), t], arena.option(u), ['T', 'U']);
				case 'set': return arena.function([arena.map(t, u), t, u], arena.map(t, u), ['T', 'U']);
				case 'has': return arena.function([arena.map(t, u), t], arena.bool, ['T', 'U']);
				case 'remove': return arena.function([arena.map(t, u), t], arena.map(t, u), ['T', 'U']);
				case 'size': return arena.function([arena.map(t, u)], arena.int, ['T', 'U']);
				case 'keys': return arena.function([arena.map(t, u)], arena.list(t), ['T', 'U']);
				case 'values': return arena.function([arena.map(t, u)], arena.list(u), ['T', 'U']);
				case 'entries': return arena.function([arena.map(t, u)], arena.list(arena.tuple([t, u])), ['T', 'U']);
				case 'merge': return arena.function([arena.map(t, u), arena.map(t, u)], arena.map(t, u), ['T', 'U']);
				case 'mapValues': return arena.function([arena.map(t, u), arena.function([u, t], f)], arena.map(t, f), ['T', 'U', 'F']);
				default: return undefined;
			}
		}
		case 'Set': {
			const t = arena.variable('T');
			switch (member) {
				case 'empty': return arena.function([], arena.set(t), ['T']);
				case 'from': return arena.function([arena.list(t)], arena.set(t), ['T']);
				case 'add': return arena.function([arena.set(t), t], arena.set(t), ['T']);
				case 'has': return arena.function([arena.set(t), t], arena.bool, ['T']);
				case 'remove': return arena.function([arena.set(t), t], arena.set(t), ['T']);
				case 'size': return arena.function([arena.set(t)], arena.int, ['T']);
				case 'toList': return arena.function([arena.set(t)], arena.list(t), ['T']);
				case 'union':
				case 'intersection':
				case 'difference': return arena.function([arena.set(t), arena.set(t)], arena.set(t), ['T']);
				default: return undefined;
			}
		}
		case 'Queue': {
			const t = arena.variable('T');
			switch (member) {
				case 'empty': return arena.function([], arena.list(t), ['T']);
				case 'enqueue': return arena.function([arena.list(t), t], arena.list(t), ['T']);
				case 'dequeue': return arena.function([arena.list(t)], arena.option(arena.tuple([t, arena.list(t)])), ['T']);
				default: return undefined;
			}
		}
		case 'Stack': {
			const t = arena.variable('T');
			switch (member) {
				case 'empty': return arena.function([], arena.list(t), ['T']);
				case 'push': return arena.function([arena.list(t), t], arena.list(t), ['T']);
				case 'pop': return arena.function([arena.list(t)], arena.option(arena.tuple([t, arena.list(t)])), ['T']);
				default: return undefined;
			}
		}
		case 'String':
			switch (member) {
				case 'codePoints':
				case 'graphemes': return arena.function([arena.string], arena.list(arena.string));
				case 'length':
				case 'graphemeLength': return arena.function([arena.string], arena.int);
				case 'trim':
				case 'trimStart':
				case 'trimEnd': return arena.function([arena.string], arena.string);
				case 'contains':
				case 'startsWith':
				case 'endsWith': return arena.function([arena.string, arena.string], arena.bool);
				case 'toLowerCase':
				case 'toUpperCase': return arena.function([arena.string], arena.string);
				case 'split': return arena.function([arena.string, arena.string], arena.list(arena.string));
				case 'join': return arena.function([arena.list(arena.string), arena.string], arena.string);
				case 'replace': return arena.function([arena.string, arena.string, arena.string], arena.string);
				case 'slice': return arena.function([arena.string, arena.int, arena.option(arena.int)], arena.string);
				case 'at': return arena.function([arena.string, arena.int], arena.option(arena.string));
				case 'normalizeNfc':
				case 'normalizeNfd':
				case 'normalizeNfkc':
				case 'normalizeNfkd': return arena.function([arena.string], arena.string);
				case 'isEmpty':
				case 'isNotEmpty': return arena.function([arena.string], arena.bool);
				default: return undefined;
			}
		case 'Bytes': {
			const bytes = namedTypes.get('Bytes') ?? arena.error;
			const byteOrder = namedTypes.get('ByteOrder') ?? arena.error;
			const bytesError = namedTypes.get('BytesError') ?? arena.error;
			switch (member) {
				case 'empty': return arena.function([], bytes);
				case 'length': return arena.function([bytes], arena.int);
				case 'fromUtf8': return arena.function([arena.string], bytes);
				case 'toUtf8': return arena.function([bytes], arena.result(arena.string, bytesError));
				case 'fromHex': return arena.function([arena.string], arena.result(bytes, bytesError));
				case 'toHex': return arena.function([bytes], arena.string);
				case 'fromBase64': return arena.function([arena.string], arena.result(bytes, bytesError));
				case 'toBase64': return arena.function([bytes], arena.string);
				case 'concat': return arena.function([bytes, bytes], bytes);
				case 'slice': return arena.function([bytes, arena.int, arena.int], bytes);
				case 'get': return arena.function([bytes, arena.int], arena.result(namedTypes.get('Byte') ?? arena.error, bytesError));
				case 'set': return arena.function([bytes, arena.int, namedTypes.get('Byte') ?? arena.error], arena.result(bytes, bytesError));
				case 'readInt32': return arena.function([bytes, arena.int, byteOrder], arena.result(namedTypes.get('Int32') ?? arena.error, bytesError));
				case 'writeInt32': return arena.function([bytes, arena.int, namedTypes.get('Int32') ?? arena.error, byteOrder], arena.result(bytes, bytesError));
				default: return undefined;
			}
		}
		case 'MutableBytes': {
			const bytes = namedTypes.get('Bytes') ?? arena.error;
			const mutableBytes = namedTypes.get('MutableBytes') ?? arena.error;
			const bytesError = namedTypes.get('BytesError') ?? arena.error;
			switch (member) {
				case 'create': return arena.function([arena.int], arena.result(mutableBytes, bytesError));
				case 'fromBytes': return arena.function([bytes], mutableBytes);
				case 'toBytes': return arena.function([mutableBytes], bytes);
				case 'length': return arena.function([mutableBytes], arena.int);
				case 'get': return arena.function([mutableBytes, arena.int], arena.result(namedTypes.get('Byte') ?? arena.error, bytesError));
				case 'set': return arena.function([mutableBytes, arena.int, namedTypes.get('Byte') ?? arena.error], arena.result(arena.unit, bytesError));
				case 'fill': return arena.function([mutableBytes, namedTypes.get('Byte') ?? arena.error], arena.result(arena.unit, bytesError));
				default: return undefined;
			}
		}
		case 'ByteOrder': {
			const byteOrder = namedTypes.get('ByteOrder') ?? arena.error;
			switch (member) {
				case 'BigEndian':
				case 'LittleEndian': return byteOrder;
				default: return undefined;
			}
		}
		case 'HttpBody': {
			const bytes = namedTypes.get('Bytes') ?? arena.error;
			const httpBody = namedTypes.get('HttpBody') ?? arena.error;
			switch (member) {
				case 'Empty': return httpBody;
				case 'Text': return arena.function([arena.string], httpBody);
				case 'Bytes': return arena.function([bytes], httpBody);
				default: return undefined;
			}
		}
		case 'Byte':
		case 'Int8':
		case 'UInt8':
		case 'Int16':
		case 'UInt16':
		case 'Int32':
		case 'UInt32': {
			const integerRangeError = namedTypes.get('IntegerRangeError') ?? arena.error;
			switch (member) {
				case 'fromInt': return arena.function([arena.int], arena.result(namedTypes.get(namespace) ?? arena.error, integerRangeError));
				case 'toInt': return arena.function([namedTypes.get(namespace) ?? arena.error], arena.int);
				default: return undefined;
			}
		}
		case 'Int64':
		case 'UInt64': {
			const integerRangeError = namedTypes.get('IntegerRangeError') ?? arena.error;
			switch (member) {
				case 'fromBigInt': return arena.function([arena.bigint], arena.result(namedTypes.get(namespace) ?? arena.error, integerRangeError));
				case 'toBigInt': return arena.function([namedTypes.get(namespace) ?? arena.error], arena.bigint);
				default: return undefined;
			}
		}
		case 'Debug': {
			const t = arena.variable('T');
			return member === 'format' ? arena.function([t], arena.string, ['T']) : undefined;
		}
		case 'Option': {
			const t = arena.variable('T');
			const u = arena.variable('U');
			const e = arena.variable('E');
			switch (member) {
				case 'map': return arena.function([arena.option(t), arena.function([t], u)], arena.option(u), ['T', 'U']);
				case 'andThen': return arena.function([arena.option(t), arena.function([t], arena.option(u))], arena.option(u), ['T', 'U']);
				case 'filter': return arena.function([arena.option(t), arena.function([t], arena.bool)], arena.option(t), ['T']);
				case 'unwrapOr': return arena.function([arena.option(t), t], t, ['T']);
				case 'toResult': return arena.function([arena.option(t), e], arena.result(t, e), ['T', 'E']);
				case 'collect': return arena.function([arena.list(arena.option(t))], arena.option(arena.list(t)), ['T']);
				default: return undefined;
			}
		}
		case 'Result': {
			const t = arena.variable('T');
			const u = arena.variable('U');
			const e = arena.variable('E');
			const f = arena.variable('F');
			switch (member) {
				case 'map': return arena.function([arena.result(t, e), arena.function([t], u)], arena.result(u, e), ['T', 'E', 'U']);
				case 'mapError': return arena.function([arena.result(t, e), arena.function([e], u)], arena.result(t, u), ['T', 'E', 'U']);
				case 'andThen': return arena.function([arena.result(t, e), arena.function([t], arena.result(u, e))], arena.result(u, e), ['T', 'E', 'U']);
				case 'orElse': return arena.function([arena.result(t, e), arena.function([e], arena.result(t, f))], arena.result(t, f), ['T', 'E', 'F']);
				case 'unwrapOr': return arena.function([arena.result(t, e), t], t, ['T', 'E']);
				case 'toOption': return arena.function([arena.result(t, e)], arena.option(t), ['T', 'E']);
				case 'collect': return arena.function([arena.list(arena.result(t, e))], arena.result(arena.list(t), e), ['T', 'E']);
				case 'collectErrors': return arena.function([arena.list(arena.result(t, e))], arena.result(arena.list(t), arena.list(e)), ['T', 'E']);
				default: return undefined;
			}
		}
		case 'Validation': {
			const t = arena.variable('T');
			const u = arena.variable('U');
			const e = arena.variable('E');
			switch (member) {
				case 'valid': return arena.function([t], arena.result(t, arena.list(e)), ['T', 'E']);
				case 'invalid': return arena.function([e], arena.result(t, arena.list(e)), ['T', 'E']);
				case 'map': return arena.function([arena.result(t, arena.list(e)), arena.function([t], u)], arena.result(u, arena.list(e)), ['T', 'E', 'U']);
				case 'andThen': return arena.function([arena.result(t, arena.list(e)), arena.function([t], arena.result(u, arena.list(e)))], arena.result(u, arena.list(e)), ['T', 'E', 'U']);
				case 'collect': return arena.function([arena.list(arena.result(t, arena.list(e)))], arena.result(arena.list(t), arena.list(e)), ['T', 'E']);
				default: return undefined;
			}
		}
		case 'Task': {
			const t = arena.variable('T');
			const u = arena.variable('U');
			const e = arena.variable('E');
			const duration = namedTypes.get('Duration') ?? arena.error;
			const timeoutError = namedTypes.get('TaskTimeoutError') ?? arena.error;
			const supervisorError = namedTypes.get('SupervisorRestartLimitError') ?? arena.error;
			switch (member) {
				case 'sleep': return arena.function([duration], arena.unit, [], true, ['Task']);
				case 'timeout': return arena.function([duration, arena.function([], t, [], true, ['*'])], arena.result(t, timeoutError), ['T'], true, ['Task']);
				case 'race':
				case 'firstOk': return arena.function([arena.list(arena.function([], t, [], true, ['*']))], t, ['T'], true, ['Task']);
				case 'retry': return arena.function([arena.int, duration, arena.function([arena.int], arena.result(t, e), [], true, ['*'])], arena.result(t, e), ['T', 'E'], true, ['Task']);
				case 'mapParallel': return arena.function([arena.list(t), arena.int, arena.function([t, arena.int], u, [], true, ['*'])], arena.list(u), ['T', 'U'], true, ['Task']);
				case 'supervise': return arena.function([arena.int, duration, duration, arena.function([arena.int], t, [], true, ['*'])], arena.result(t, supervisorError), ['T'], true, ['Task']);
				default: return undefined;
			}
		}
		case 'Stream': {
			const t = arena.variable('T');
			const u = arena.variable('U');
			const streamT = arena.add({ kind: 'named', name: 'Stream', definitionId: 'std:Stream', declarationKind: 'alias', arguments: [t] });
			const streamU = arena.add({ kind: 'named', name: 'Stream', definitionId: 'std:Stream', declarationKind: 'alias', arguments: [u] });
			switch (member) {
				case 'fromList': return arena.function([arena.list(t)], streamT, ['T']);
				case 'map': return arena.function([streamT, arena.function([t], u, [], false, ['*'])], streamU, ['T', 'U']);
				case 'filter': return arena.function([streamT, arena.function([t], arena.bool, [], false, ['*'])], streamT, ['T']);
				case 'collect': return arena.function([streamT], arena.list(t), ['T'], true, ['Task']);
				case 'take': return arena.function([streamT, arena.int], streamT, ['T']);
				default: return undefined;
			}
		}
		case 'File': {
			const jsError = namedTypes.get('JsError') ?? arena.error;
			const fileHandle = namedTypes.get('FileHandle') ?? arena.error;
			const bytes = namedTypes.get('Bytes') ?? arena.error;
			switch (member) {
				case 'readText': return arena.function([arena.string], arena.result(arena.string, jsError), [], true, ['File']);
				case 'readBytes': return arena.function([arena.string], arena.result(bytes, jsError), [], true, ['File']);
				case 'writeText': return arena.function([arena.string, arena.string], arena.result(arena.unit, jsError), [], true, ['File']);
				case 'writeBytes': return arena.function([arena.string, bytes], arena.result(arena.unit, jsError), [], true, ['File']);
				case 'open': return arena.function([arena.string, arena.string], arena.result(fileHandle, jsError), [], true, ['File']);
				case 'read': return arena.function([fileHandle], arena.result(arena.string, jsError), [], true, ['File']);
				case 'readHandleBytes': return arena.function([fileHandle], arena.result(bytes, jsError), [], true, ['File']);
				case 'write': return arena.function([fileHandle, arena.string], arena.result(arena.unit, jsError), [], true, ['File']);
				case 'writeHandleBytes': return arena.function([fileHandle, bytes], arena.result(arena.unit, jsError), [], true, ['File']);
				case 'close': return arena.function([fileHandle], arena.result(arena.unit, jsError), [], true, ['File']);
				default: return undefined;
			}
		}
		case 'Path':
			switch (member) {
				case 'join':
				case 'resolve': return arena.function([arena.list(arena.string)], arena.string);
				case 'dirname':
				case 'basename':
				case 'extname':
				case 'normalize': return arena.function([arena.string], arena.string);
				case 'relative': return arena.function([arena.string, arena.string], arena.string);
				case 'isAbsolute': return arena.function([arena.string], arena.bool);
				default: return undefined;
			}
		case 'Process':
			switch (member) {
				case 'args': return arena.function([], arena.list(arena.string), [], false, ['Process']);
				case 'cwd': return arena.function([], arena.string, [], false, ['Process']);
				case 'exitCode': return arena.function([arena.int], arena.unit, [], false, ['Process']);
				case 'environment': return arena.function([arena.string], arena.option(arena.string), [], false, ['Process']);
				case 'platform':
				case 'architecture': return arena.function([], arena.string, [], false, ['Process']);
				default: return undefined;
			}
		case 'Http':
		case 'Fetch': {
			const httpResponse = namedTypes.get('HttpResponse') ?? arena.error;
			const jsError = namedTypes.get('JsError') ?? arena.error;
			const httpBody = namedTypes.get('HttpBody') ?? arena.error;
			switch (member) {
				case 'get': return arena.function([arena.string], arena.result(httpResponse, jsError), [], true, ['Network']);
				case 'request': return arena.function([arena.string, arena.string, arena.map(arena.string, arena.string), httpBody], arena.result(httpResponse, jsError), [], true, ['Network']);
				default: return undefined;
			}
		}
		case 'Timer': {
			const duration = namedTypes.get('Duration') ?? arena.error;
			switch (member) {
				case 'sleep': return arena.function([duration], arena.unit, [], true, ['Timer']);
				case 'now': return arena.function([], arena.int, [], false, ['Clock']);
				default: return undefined;
			}
		}
		case 'Storage':
			switch (member) {
				case 'get': return arena.function([arena.string], arena.option(arena.string), [], false, ['Storage']);
				case 'set': return arena.function([arena.string, arena.string], arena.unit, [], false, ['Storage']);
				case 'remove': return arena.function([arena.string], arena.unit, [], false, ['Storage']);
				case 'clear': return arena.function([], arena.unit, [], false, ['Storage']);
				default: return undefined;
			}
		case 'Dom': {
			const jsError = namedTypes.get('JsError') ?? arena.error;
			switch (member) {
				case 'getText': return arena.function([arena.string], arena.result(arena.string, jsError), [], false, ['Dom']);
				case 'setText': return arena.function([arena.string, arena.string], arena.result(arena.unit, jsError), [], false, ['Dom']);
				case 'setAttribute': return arena.function([arena.string, arena.string, arena.string], arena.result(arena.unit, jsError), [], false, ['Dom']);
				case 'addClass': return arena.function([arena.string, arena.string], arena.result(arena.unit, jsError), [], false, ['Dom']);
				default: return undefined;
			}
		}
		case 'Crypto':
			return member === 'randomUuid' ? arena.function([], arena.string, [], false, ['Random']) : undefined;
		case 'Url': {
			const jsError = namedTypes.get('JsError') ?? arena.error;
			switch (member) {
				case 'encodeComponent': return arena.function([arena.string], arena.string);
				case 'decodeComponent': return arena.function([arena.string], arena.result(arena.string, jsError));
				case 'isValid': return arena.function([arena.string], arena.bool);
				default: return undefined;
			}
		}
		case 'Json': {
			const t = arena.variable('T');
			const jsonError = namedTypes.get('JsonError') ?? arena.error;
			const jsonErrors = arena.list(jsonError);
			switch (member) {
				case 'parse': return arena.function([arena.string], arena.result(arena.unknown, jsonErrors));
				case 'decode': return arena.function([arena.unknown], arena.result(t, jsonErrors), ['T']);
				case 'encode': return arena.function([t], arena.result(arena.string, jsonErrors), ['T']);
				default: return undefined;
			}
		}
		default: return undefined;
	}
}
