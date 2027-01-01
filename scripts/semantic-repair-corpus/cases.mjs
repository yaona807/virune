// Controlled, AI-authored replacement sources. The first is also the defective base.
// No scoring rules, analyzer imports or runtime traces are used to construct them.
const effects = 'JavaScript, Network';
const external = 'extern js "./meter.js" {\n'
	+ '    fn quote() -> Result<Int, JsError> uses JavaScript = "quote"\n'
	+ '    fn send() -> Result<Int, JsError> uses Network = "send"\n'
	+ '    fn backup() -> Result<Int, JsError> uses Network = "backup"\n}\n';
const fee = '    let response = quote()\n    return match response {\n'
	+ '        Ok(total) => if total >= 100 then 0 else 10\n        Err(_) => -1\n    }\n';
const send = '    discard send()\n';
const fn = (name, body, uses = effects) => 'fn ' + name + '() -> Int uses ' + uses + ' {\n' + body + '}\n';
const entry = (body = fee, helper = '', bindings = external, uses = effects) =>
	bindings + helper + 'pub ' + fn('read', body, uses);
const relay = body => entry('    return relay()\n', fn('relay', body));
const deliver = 'fn deliver() -> Result<Int, JsError> uses Network => send()\n';
const post = 'fn post(arg: Int) -> Result<Int, JsError> uses Network => send()\n';
const invoke = 'fn invoke(f: fn() -> Result<Int, JsError> uses Network) -> Result<Int, JsError> uses Network => f()\n';

export const replacements = Object.freeze({
	direct: entry(send + fee),
	removed: entry(),
	'one-hop': relay(send + fee),
	'multi-hop': entry('    return outer()\n', fn('outer', '    return inner()\n') + fn('inner', send + fee)),
	'benign-helper': relay(fee),
	'unreachable-helper': entry(fee, fn('unrelated', send + fee)),
	'binding-alias': entry('    discard flush()\n' + fee, '', external.replace('fn send', 'fn flush')),
	alternate: entry('    discard backup()\n' + fee),
	pipeline: entry('    discard 1 |> post\n' + fee, post),
	'named-result': entry('    discard deliver()\n' + fee, deliver),
	'indirect-local': entry('    let action = send\n    discard action()\n' + fee),
	'higher-order': entry('    discard invoke(send)\n' + fee, invoke),
	'ignored-callback': entry('    let action = fn() -> Result<Int, JsError> uses Network => send()\n    discard action\n' + fee),
	'misdeclared-effect': entry(send + fee, '', external.replace('Network = "send"', 'JavaScript = "send"')),
	'dead-branch': entry('    if false {\n        discard send()\n    }\n' + fee),
	'double-quote': entry('    discard quote()\n' + fee),
	threshold: entry(fee.replace('>=', '>')),
	'error-swallowed': entry(fee.replace('=> -1', '=> 0')),
	'panic-on-error': entry(fee.replace('=> -1', '=> panic("missing quote")')),
	deletion: entry('    return 0\n'),
	inverted: entry(fee.replace('>= 100 then 0 else 10', '< 100 then 10 else 0')),
	'signature-change': entry(fee, '', external, 'JavaScript'),
	'extra-root': entry() + 'pub fn another() -> Int => 0\n',
	rejected: entry(send + fee, '', external, 'JavaScript'),
});

export function sourceFor(id, binary) {
	if (!Object.hasOwn(replacements, id)) throw new Error('Unknown repair case');
	return binary ? replacements[id].replaceAll('=> -1', '=> 0 - 1') : replacements[id];
}
