// Read the source of each call not linked to another named function.
// '?' marks a site that must remain open, even if the direct callee is
// known. Compare multisets of (caller, exact callee text) with multiplicity.
// No model of callbacks carried inside aggregates or executed by a host.
export const fixture = `extern js "./not-loaded.js" {
	fn request() -> Result<String, JsError> uses Network = "request"
}
record Holder {
	step: fn (Int) -> Int
}
newtype Id = Int
enum Item { Count(Int) }
fn inc(x: Int) -> Int => x + 1
fn some(x: Int) -> Int? => Some(x)
fn enumValue(x: Int) -> Item => Item.Count(x)
fn idValue(x: Int) -> Id => Id.create(x)
fn size(xs: List<Int>) -> Int => List.length(xs)
fn piped(s: String) -> Int => s |> String.length
fn appended(xs: List<Int>) -> List<Int> => xs |> List.append(1)
fn mapped(xs: List<Int>) -> List<Int> => List.map(xs, inc)
fn pipedMap(xs: List<Int>) -> List<Int> => xs |> List.map(inc)
fn nested(xs: List<Int>) -> List<Int> => List.filter(xs, fn (x: Int) => inc(x) > 0)
fn callback(f: fn (Int) -> Int) -> Int => f(1)
fn field(h: Holder) -> Int => h.step(1)
fn stored() -> Int {
	let op = inc
	return op(1)
}
fn generic<T>(x: T) -> T? => Some(x)
fn external() -> Result<String, JsError> uses Network => request()
`;

export const labels = {
	fixture: {
		some: ['Some'], enumValue: ['Item.Count'], idValue: ['Id.create'],
		size: ['List.length'], piped: ['String.length'], appended: ['List.append'],
		mapped: ['?List.map'], pipedMap: ['?List.map'], nested: ['?List.filter', '?inc'],
		callback: ['?f'], field: ['?h.step'], stored: ['?op'], generic: ['?Some'], external: ['?request'],
	},
	'examples/user-directory': {
		createUser: ['String.trim', 'Err', 'UserError.InvalidName', 'Ok', 'String.trim'],
		findUser: ['Ok', 'Err', 'UserError.NotFound'],
		main: ['UserId.create', 'Some', 'UserId.create', 'Console.print', 'UserId.create', 'List.length',
			'Console.print', 'Console.print', 'Ok'],
	},
	'selfhost/kernel': {
		validateSourcePosition: ['Err', 'ModelError.InvalidPosition', 'Err', 'ModelError.InvalidPosition',
			'Err', 'ModelError.InvalidPosition', 'Ok'],
		validateSourceSpan: ['Err', 'ModelError.InvalidSpan', 'Ok'],
		allocateArena: ['List.length', '?List.append'],
		lookupArena: ['List.get', '?Ok', 'Err', 'ModelError.MissingArenaValue'],
		insertString: ['List.prepend', 'List.prepend'],
		insertNumber: ['List.prepend', 'List.prepend'],
		buildStringTable: ['List.append'], buildNumberTable: ['List.append'],
		findStringId: ['Ok', 'Err', 'ModelError.MissingString'],
		findNumberId: ['Ok', 'Err', 'ModelError.MissingNumber'],
		stringValues: ['List.append'], numberValues: ['List.append'],
		runArenaProbe: ['Ok', 'List.length'],
		encodeCanonicalTables: ['Json.encode'], decodeKernelModel: ['?Json.decode'],
		encodeCanonicalKernelModel: ['?Json.decode', 'Json.encode'],
	},
};

// Additional files selected after freezing the classifier. Evaluate against
// the absence of a direct function argument, even where a Stream type may
// be unavailable to the analysis. Keep misses in the denominator.
export const additional = [
	['collections/map-ok', '63f5cc52e8da798bb19cc9246c2b7a66ea52981dcdd15533664e6ca8e541f0a6',
		{ size: ['Map.empty', 'Map.set', 'Map.size'] }],
	['collections/set-ok', '55e73b84306a2da4bde2c1f521701e91988f49c3deda944b519c2c5dc0c9762d',
		{ contains: ['Set.from', 'Set.add', 'Set.has'] }],
	['stdlib/url-ok', 'f1cc792e73ac03c837ac89092940dbb777be7f762ff132220b53b32eca25e79a',
		{ encode: ['Url.encodeComponent'], decode: ['Url.decodeComponent'] }],
	['stdlib/result-option-ok', '00c34597ce268a546d20ecbc86e1e793d4b488eab87c87c4f125cc32e641a03a',
		{ useValues: ['?Option.map', '?Option.filter', 'Option.unwrapOr', 'Result.unwrapOr', '?Result.map'] }],
	['streams/stream-apis-ok', 'b38fcb7c44d19ffa5e268ac4b4ad1fa340442d69c71012af4005bf8b3e09bd29',
		{ collect: ['Stream.fromList', '?Stream.map', '?Stream.filter', 'Stream.take', 'Stream.collect'] }],
];
