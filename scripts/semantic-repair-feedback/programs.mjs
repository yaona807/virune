// The trusted fixed envelope, optional existing helpers and two authored passes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const sha = value => createHash('sha256').update(value).digest('hex');
const input = readFileSync(new URL('./tasks.json', import.meta.url));
export const tasksSha256 = sha(input);
const source = JSON.parse(input);
assert.equal(source.schemaVersion, 1);
export const tasks = source.tasks;
assert.equal(new Set(tasks.map(t => t.id)).size, tasks.length);

const adapter = 'extern js "./adapter.js" {\n'
	+ '    fn request() -> Result<Int, JsError> uses JavaScript = "request"\n'
	+ '    fn stock() -> Result<Int, JsError> uses JavaScript = "stock"\n'
	+ '    fn book(amount: Int) -> Result<Int, JsError> uses JavaScript = "book"\n'
	+ '    fn notify(amount: Int) -> Result<Int, JsError> uses Network = "notify"\n'
	+ '    fn preview(amount: Int) -> Result<Int, JsError> uses JavaScript = "preview"\n'
	+ '}\n';

export const legacy = [
	'let x = match request() {', '    Ok(n) => n', '    Err(_) => 0 - 99', '}',
	'if x == 0 - 99 {', '    return 0 - 1', '}',
	'let y = match stock() {', '    Ok(n) => n', '    Err(_) => 0 - 99', '}',
	'if y == 0 - 99 {', '    return 0 - 2', '}',
	'discard notify(x)', 'return x',
].join('\n');

function helper({ family, batch, hold }) {
	const formulas = {
		limit: 'if x < y then x else y',
		bundle: 'if x < y then x / ' + batch + ' * ' + batch + ' else y / ' + batch + ' * ' + batch,
		transfer: 'if x <= y then x else x - y',
		bonus: 'if x >= ' + batch + ' then x + ' + hold + ' else x',
		split: 'if x <= y then x else y + (x - y) / ' + batch,
	};
	return Object.hasOwn(formulas, family)
		? '\nfn amount(x: Int, y: Int) -> Int => ' + formulas[family] + '\n' : '';
}

export function program(task, body) {
	assert(tasks.includes(task) && typeof body === 'string' && body.trim());
	return adapter + helper(task) + '\npub fn read() -> Int uses JavaScript, Network {\n'
		+ body.split('\n').map(line => '    ' + line).join('\n') + '\n}\n';
}
