import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildProject } from '../src/project/project.js';

const temporaryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.test-tmp');
type Result = { $tag: 'Ok' | 'Err'; $values: readonly [unknown] };

test('safe externs validate the resolved Result payload through local and imported aliases', async () => {
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'ffi-result-'));
	try {
		await mkdir(join(root, 'src'));
		await writeFile(join(root, 'virune.json'), JSON.stringify({ platform: 'node', sourceMap: false }));
		await writeFile(join(root, 'src/types.virune'), 'pub type Reply = Result<Int, JsError>\n');
		await writeFile(join(root, 'src/main.virune'), `import type { Reply as Imported } from "./types.virune"
type Forward = Middle
type Middle = Local
type Local = Result<Int, JsError>
type Chain = Local
type Batch = Result<List<Int>, JsError>
type Raw = Result<Unknown, JsError>

extern js "./provider.js" {
	fn direct() -> Result<Int, JsError> = "wrong"
	fn local() -> Local = "wrong"
	fn forward() -> Forward = "wrong"
	fn imported() -> Imported = "wrong"
	fn batch() -> Batch = "mixed"
	async fn later() -> Chain = "wrongAsync"
	async fn failure() -> Local = "reject"
	fn validValue() -> Local = "good"
	fn raw() -> Raw = "wrong"
}

pub fn checkDirect() -> Result<Int, JsError> => direct()
pub fn checkLocal() -> Result<Int, JsError> => local()
pub fn checkForward() -> Result<Int, JsError> => forward()
pub fn checkImported() -> Result<Int, JsError> => imported()
pub fn checkBatch() -> Result<List<Int>, JsError> => batch()
pub async fn checkAsync() -> Result<Int, JsError> => await later()
pub async fn checkRejection() -> Result<Int, JsError> => await failure()
pub fn checkValid() -> Result<Int, JsError> => validValue()
pub fn checkUnknown() -> Result<Unknown, JsError> => raw()
`);
		const result = await buildProject(root, true);
		assert.deepEqual(result.diagnostics.filter(item => item.severity === 'error'), []);
		await writeFile(join(root, 'dist/provider.js'), `export function wrong() { return "42" }
export function mixed() { return [1, "42"] }
export async function wrongAsync() { return wrong() }
export async function reject() { throw new Error("offline") }
export function good() { return 42 }
`);
		const api = await import(pathToFileURL(join(root, 'dist/main.js')).href) as Record<string, () => Result | Promise<Result>>;
		for (const name of ['checkDirect', 'checkLocal', 'checkForward', 'checkImported', 'checkBatch', 'checkAsync', 'checkRejection']) {
			const value = await api[name]!();
			assert.equal(value.$tag, 'Err', name);
			const error = value.$values[0] as { name: string };
			assert.equal(error.name, name === 'checkRejection' ? 'PromiseRejectionError' : 'ForeignContractError', name);
		}
		assert.deepEqual(await api.checkValid!(), { $tag: 'Ok', $values: [42] });
		assert.deepEqual(await api.checkUnknown!(), { $tag: 'Ok', $values: ['42'] });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
