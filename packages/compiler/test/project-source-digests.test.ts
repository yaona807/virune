import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildProject, ProjectBuildCache, type ProjectHost } from '../src/project/project.js';

test('cached digests follow the text that was parsed even when a source object changes', async () => {
	const root = resolve('virtual-source-digests');
	const entry = join(root, 'src/main.virune');
	let text = '// λ🌿\r\npub fn main() -> Int => 41\r\n';
	const cache = new ProjectBuildCache();
	const host: ProjectHost = { async readFile(path) {
		if (path === entry) return Buffer.from(text).toString();
		throw Object.assign(new Error(path), { code: 'ENOENT' });
	} };
	const options = { host, write: false };
	const build = () => buildProject(root, { ...options, incrementalCache: cache });
	const initial = await build();
	assert.deepEqual(initial.diagnostics, []);
	assert.equal((await build()).stats.reusedParsedModules, 1);

	// Simulate a client replacing the source text but leaving the old tree.
	text = text.replace('41', '42');
	Object.assign(cache.get(entry)!.parsed.source, { text });
	const edited = await build();
	const fresh = await buildProject(root, options);
	assert.equal(edited.stats.parsedModules, 1);
	assert.equal(edited.stats.checkedModules, 1);
	assert.deepEqual(edited.modules[0]!.output, fresh.modules[0]!.output);
	assert.notEqual(edited.modules[0]!.output!.code, initial.modules[0]!.output!.code);

	const current = cache.get(entry)!;
	cache.set(entry, { ...current, sourceHash: 'incomplete' });
	assert.equal((await build()).stats.parsedModules, 1);
	assert.equal((await build()).stats.reusedEmittedModules, 1);
});

test('cache entries cannot vouch for a different source with identical UTF-8 bytes', async () => {
	const root = resolve('virtual-source-text');
	const entry = join(root, 'src/main.virune');
	const sourceFor = (unit: number) => `pub fn main() -> String => "${String.fromCharCode(unit)}"\n`;
	for (const replace of [false, true]) {
		const cache = new ProjectBuildCache();
		let text = sourceFor(0xfffd);
		const host: ProjectHost = { async readFile(path) {
			if (path === entry) return text;
			throw Object.assign(new Error(path), { code: 'ENOENT' });
		} };
		const options = { host, write: false };
		const warm = () => buildProject(root, { ...options, incrementalCache: cache });
		const initial = await warm();
		assert.deepEqual(initial.diagnostics, []);
		const saved = cache.get(entry)!;
		text = sourceFor(0xd801);
		assert.notEqual(text, saved.parsed.source.text);
		assert.deepEqual(Buffer.from(text), Buffer.from(saved.parsed.source.text));
		if (replace) {
			const source = { ...saved.parsed.source, text };
			cache.set(entry, { ...saved, parsed: { ...saved.parsed, source } });
		} else {
			Object.assign(saved.parsed.source, { text });
		}
		const edited = await warm();
		const fresh = await buildProject(root, options);
		assert.equal(edited.stats.parsedModules, 1);
		assert.deepEqual(edited.diagnostics, fresh.diagnostics);
		assert.deepEqual(edited.modules[0]!.output, fresh.modules[0]!.output);
		assert.notEqual(edited.modules[0]!.output!.code, initial.modules[0]!.output!.code);
		assert.equal((await warm()).stats.reusedEmittedModules, 1);
	}
});
