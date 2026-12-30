import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import test from 'node:test';
import { checkExperimentalEntryInputs as check, compareExperimentalEntryInputs as compare } from './semantic-project-inputs.mjs';

const entry = 'src/main.virune';
const manifest = 'node_modules/parts/package.json';
const first = 'node_modules/parts/a.virune';
const second = 'node_modules/parts/b.virune';
const record = 'pub record Token { n: Int }\n';
const code = 'import { Token as Left } from "parts/left"\nimport { Token as Right } from "parts/right"\n'
	+ 'pub fn inspect(value: Left) -> Int => 0\npub fn keep(value: Right) -> Int => 0\n';
const pack = (a, b) => JSON.stringify({ exports: { './left': { virune: './' + a }, './right': { virune: './' + b } } });
const files = (map = pack('a.virune', 'b.virune')) => new Map([
	[entry, Buffer.from(code)], [manifest, Buffer.from(map)], [first, Buffer.from(record)], [second, Buffer.from(record)],
]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function checkedOwner(project) {
	const { semantic } = project.modules.find(m => relative(project.root, m.source.path).split(sep).join('/') === entry);
	const { arena, globalScope } = semantic;
	const signature = arena.get(globalScope.lookup('inspect').typeId);
	return arena.get(signature.parameters[0]).definitionId;
}

test('a package export swap changes a checked owner despite identical source membership, bytes and spelling', async () => {
	const base = files();
	const head = files(pack('b.virune', 'a.virune'));
	const result = await compare(base, head);
	assert.deepEqual(result.changes, [manifest]);
	const sources = x => x.materials.filter(row => row.kind === 'source');
	assert.deepEqual(sources(result.base), sources(result.head));
	assert.equal(sources(result.head).length, 3);
	assert.notEqual(result.base.projectInputSha256, result.head.projectInputSha256);
	assert.equal(checkedOwner((await check(base)).project), 'project:' + first + '#Token');
	assert.equal(checkedOwner((await check(head)).project), 'project:' + second + '#Token');
});

test('consulted metadata stays visible even with a stable owner and repeated reads', async () => {
	const base = files();
	const head = files(' ' + base.get(manifest).toString());
	const result = await compare(base, head);
	assert.deepEqual(result.changes, [manifest]);
	assert.deepEqual(result.head.materials.filter(x => x.kind === 'resolution'), [
		{ path: manifest, kind: 'resolution', sha256: sha256(head.get(manifest)) },
	]);
	assert.equal(checkedOwner((await check(base)).project), checkedOwner((await check(head)).project));
});

test('replay only consulted bytes, preserving missing configuration and ignoring unopened files', async () => {
	const original = files().set('README.md', Buffer.from('ignored')).set('unread.js', Buffer.from([0xfe]));
	const { inventory } = await check(original);
	assert.deepEqual(inventory.materials.at(-1), { path: 'virune.json', kind: 'project', sha256: null });
	const replay = inventory.materials.filter(x => x.sha256 !== null).map(x => [x.path, original.get(x.path)]);
	assert.deepEqual((await check(replay.reverse())).inventory, inventory);
	const defaults = new Map(replay).set('virune.json', Buffer.from('{}'));
	const explicit = await compare(original, defaults);
	assert.deepEqual(explicit.changes, ['virune.json']);
	assert.deepEqual(explicit.base.profile, explicit.head.profile);
	const { profile, materials } = inventory;
	assert.equal(inventory.projectInputSha256, sha256(JSON.stringify({ profile, materials })));
});

test('an unchanged file can leave the read set without being deleted', async () => {
	const base = files();
	const head = files(pack('a.virune', 'a.virune'));
	assert.deepEqual(base.get(second), head.get(second));
	const result = await compare(base, head);
	assert.deepEqual(result.changes, [second, manifest]);
	assert.ok(!result.head.materials.some(row => row.path === second));
});

test('capture all supplied bytes before an asynchronous build can observe caller mutations', async () => {
	const inputs = files();
	const observed = check(inputs);
	inputs.get(manifest).fill(0);
	inputs.clear();
	assert.deepEqual((await observed).inventory, (await check(files())).inventory);
});

test('missing, malformed and outside inputs fail without an inventory', async () => {
	const missing = files();
	missing.delete(manifest);
	const badConfig = json => files().set('virune.json', Buffer.from(json));
	await assert.rejects(compare(files(), missing), /Unavailable project input/);
	await assert.rejects(check(files(pack('../../../other.virune', 'b.virune'))), /relative input path/);
	await assert.rejects(check(files().set(first, Buffer.from([0x80]))), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
	await assert.rejects(check(files().set(manifest, Buffer.from('{'))), /invalid project/);
	await assert.rejects(check(badConfig('{"platform":["node"]}')), /Unsupported entry/);
	await assert.rejects(check(badConfig('{"entry":"../main.virune"}')), /relative input path/);
});

test('logical inputs have unique, portable file and directory names and finite budgets', async () => {
	for (const name of ['', '..', 'a/../b', '/x', 'C:/x', 'x\\y', 'x//y', 'a.', 'NUL', 'e\u0301', '\uD800']) {
		await assert.rejects(check(files().set(name, Buffer.of())), /relative input path/);
	}
	for (const name of ['SRC/other', 'node_modules/PARTS/x', 'src', entry + '/child', 'VIRUNE.JSON']) {
		await assert.rejects(check(files().set(name, Buffer.of())), /Ambiguous/);
	}
	await assert.rejects(check([...files(), [entry, Buffer.of()]]), /Duplicate/);
	await assert.rejects(check(files().set('huge', Buffer.alloc(16 * 1024 * 1024))), /bounded/);
	const many = Array.from({ length: 1025 }, (_, i) => ['input' + i, Buffer.of()]);
	await assert.rejects(check(many), /bounded/);
	await assert.rejects(check(files().set('d/'.repeat(65) + 'file', Buffer.of())), /relative input path/);
});

test('repeated resolution cannot silently exhaust the read budget', async () => {
	const inputs = files(' '.repeat(8 * 1024 * 1024) + pack('a.virune', 'b.virune'));
	await assert.rejects(check(inputs), /read budget exceeded/);
});
