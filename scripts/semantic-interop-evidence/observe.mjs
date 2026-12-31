// Local research only. No input paths, resolution hooks, supplied subjects or project options.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compileSource } from '@virune/compiler/experimental';
import { TypeScriptInteropProvider } from '@virune/js-interop';
import { compiledJsTreeSha256 } from '../semantic-compiled-identity.mjs';
import { compare, project } from './evidence.mjs';
import { root, withFixture } from './fixtures.mjs';
import { calibration, historical, reserved } from './subjects.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const paths = ['observe.mjs', 'evidence.mjs', 'fixtures.mjs', '../semantic-compiled-identity.mjs', '../../package-lock.json'];
const model = {
	experiment: 'module-load-locators',
	node: process.version,
	compiler: compiledJsTreeSha256(root, 'packages/compiler/dist/src'),
	interop: compiledJsTreeSha256(root, 'packages/js-interop/dist/src'),
	sources: paths.map(path => [path, sha256(readFileSync(new URL(path, import.meta.url)))]),
};

function observe(subject, reverse) {
	const { location, platform, tree } = subject;
	return withFixture(subject, reverse, (projectRoot, path) => {
		const source = { id: 1, path, text: tree[location] };
		const provider = new TypeScriptInteropProvider({ projectRoot });
		const metadata = {
			location, platform, provider: provider.version, sourceSha256: sha256(source.text),
			materials: Object.keys(tree).sort().map(key => [key, sha256(tree[key])]),
		};
		try {
			const result = compileSource(source, { emit: false, platform, jsInteropProvider: provider });
			return { ...metadata, checked: project(result, platform) };
		} catch {
			return { ...metadata, checked: { status: 'incomplete', reason: 'observer-failed' } };
		} finally {
			provider.dispose();
		}
	});
}

const cases = [...calibration, ...historical, ...reserved];
const [selection = 'all', order = 'forward', ...extra] = process.argv.slice(2);
const selected = selection === 'all' ? cases : cases.filter(item => item.id === selection);
if (!selected.length || extra.length || !['forward', 'reverse'].includes(order)) {
	throw new Error('Usage: node observe.mjs [all|CASE] [forward|reverse]');
}
const reverse = order === 'reverse';
for (const { id, base, head } of reverse ? selected.reverse() : selected) {
	const [first, last] = (reverse ? [head, base] : [base, head]).map(subject => observe(subject, reverse));
	const before = reverse ? last : first;
	const after = reverse ? first : last;
	const record = {
		id, model, scope: 'partial',
		includes: ['single-checked-module', 'import-js-module-load'],
		excludes: ['extern-runtime', 'other-operations', 'dependency-behavior', 'transitive-input-closure', 'execution'],
		base: before, head: after, delta: compare(before, after),
	};
	console.log(JSON.stringify(record));
}
