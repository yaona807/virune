// Static observation for the fixed fixtures only. These generated functions
// have at most one conversion per line and literal descriptors. Refuse
// ambiguous lines. Never import or evaluate generated JavaScript.
import assert from 'node:assert/strict';
import { relative, sep } from 'node:path';

function descriptor(literal) {
	// The emitter quotes kind values with single quotes, uses bare object
	// keys and wraps field/variant names in brackets. Preserve double-quoted
	// strings (including escaped paths) and let JSON.parse validate the data.
	const tokens = /"(?:[^"\\]|\\.)*"|\[("(?:[^"\\]|\\.)*")\](?=:)|'(\w+)'|(\w+)(?=:)/g;
	const json = literal.replace(tokens, (text, computed, kind, key) =>
		computed ?? (kind || key ? JSON.stringify(kind ?? key) : text));
	const records = new Set();
	let opaque = false;
	const root = JSON.parse(json, (_, value) => {
		if (value?.kind === 'unknown') opaque = true;
		if (value?.kind === 'record') {
			assert.equal(typeof value.typeId, 'string');
			if (!value.typeId.startsWith('std:')) records.add(value.typeId);
		}
		return value;
	});
	assert.equal(typeof root?.kind, 'string');
	return { records: [...records].sort(), opaque };
}

export function emittedConversions(project) {
	assert.ok(!project.diagnostics.some(d => d.severity === 'error'));
	const out = [];
	for (const { source, ast, output } of project.modules) {
		const path = relative(project.root, source.path).split(sep).join('/');
		const names = new Set(ast.declarations.filter(d => d.kind === 'FunctionDeclaration').map(d => d.name));
		let fn;
		for (const line of output.code.split('\n')) {
			const start = /^(?:export )?(?:async )?function ([\w$]+)\(/.exec(line);
			if (start) fn = start[1].replace(/^\$(?:impl|v)_/, '');
			if (line === '}') fn = undefined;
			if (!line.includes('codeJsonValue(')) continue;
			const masked = line.replace(/"(?:[^"\\]|\\.)*"/g, s => ' '.repeat(s.length));
			const calls = [...masked.matchAll(/\b(encode|decode)JsonValue\(/g)];
			if (!calls.length) continue;
			assert.equal(calls.length, 1, path);
			assert.ok(names.has(fn), path + '#' + fn);
			const [call] = calls;
			const from = call.index + call[0].length;
			const comma = masked.indexOf(', { kind: ', from);
			assert.ok(comma > from, path);
			const first = masked.slice(from, comma);
			for (const [open, close] of ['()', '{}', '[]']) {
				assert.equal(first.split(open).length, first.split(close).length, path);
			}
			const end = masked.indexOf(')', comma);
			assert.ok(end > comma && masked[end - 1] === '}', path);
			out.push({ path, fn, operation: call[1], ...descriptor(line.slice(comma + 2, end)) });
		}
	}
	return out;
}
