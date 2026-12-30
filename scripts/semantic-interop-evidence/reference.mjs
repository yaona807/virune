// Separate resolution baseline. Uses the Virune parser for requests only.
// Never load the referenced module. Existence alone is NOT proof of loadability.
import { statSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseSource } from '@virune/compiler/experimental';
import { withFixture } from './fixtures.mjs';
import { calibration, historical, reserved } from './subjects.mjs';

function locate(request, path, directory) {
	try {
		const url = import.meta.resolve(request, pathToFileURL(path).href);
		if (url.startsWith('node:')) return url;
		const file = fileURLToPath(url);
		const key = relative(directory, file).split(sep).join('/');
		if (!/^(?:node_modules\/evidence-[ab]|src)\//u.test(key)) throw new Error('Outside artificial layout');
		if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
		return key.startsWith('src/') ? 'evidence-host/' + key : key.slice('node_modules/'.length);
	} catch (error) {
		if (['ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes(error.code)) return null;
		throw error;
	}
}

function reference(subject, reverse) {
	if (subject.platform !== 'node') return null;
	return withFixture(subject, reverse, (directory, path) => {
		const parsed = parseSource({ id: 1, path, text: subject.tree[subject.location] });
		if (!parsed.ast || parsed.diagnostics.some(item => item.severity === 'error')) return null;
		return parsed.ast.imports.filter(item => item.sourceKind === 'javascript' && !item.typeOnly)
			.map(item => [item.source, locate(item.source, path, directory)]);
	});
}

if (!process.execArgv.includes('--experimental-import-meta-resolve') || !process.execArgv.includes('--no-addons')) {
	throw new Error('Requires --experimental-import-meta-resolve --no-addons, optionally --conditions=node-addons');
}
const [selection = 'all', order = 'forward', ...extra] = process.argv.slice(2);
const selected = [...calibration, ...historical, ...reserved].filter(item => selection === 'all' || selection === item.id);
if (!selected.length || extra.length || !['forward', 'reverse'].includes(order)) throw new Error('Expected [all|CASE] [forward|reverse]');
const reverse = order === 'reverse';
for (const { id, base, head } of reverse ? selected.reverse() : selected) {
	const conditions = process.execArgv.includes('--conditions=node-addons') ? 'with-node-addons' : 'without-node-addons';
	console.log(JSON.stringify({ id, conditions, base: reference(base, reverse), head: reference(head, reverse) }));
}
