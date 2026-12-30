// The target is a clean configured-entry check after ONE file change is
// omitted. Neither comparison output nor a ranking is an input to the check.
import assert from 'node:assert/strict';
import { relative, sep } from 'node:path';
import { buildProject } from '@virune/compiler/experimental';
import { digest, pathPattern } from './inputs.mjs';

export async function check(root, files) {
	const name = path => relative(root, path).split(sep).join('/');
	const missing = new Set();
	let outside = false;
	const result = await buildProject(root, {
		write: false,
		host: {
			async readFile(path) {
				const key = name(path);
				if (!files.has(key)) {
					if (!pathPattern.test(key)) outside = true;
					else missing.add(key);
					throw Object.assign(new Error('Not supplied'), { code: 'ENOENT' });
				}
				return files.get(key);
			},
		},
	});
	assert(!outside);
	const pathById = new Map();
	for (const { source } of result.modules) {
		const key = name(source.path);
		assert(pathPattern.test(key) && source.text === files.get(key));
		assert(!pathById.has(source.id));
		pathById.set(source.id, key);
	}
	const errors = result.diagnostics.filter(issue => issue.severity === 'error').map(issue => ({
		code: issue.code,
		path: pathById.get(issue.span.fileId) ?? null,
		line: issue.span.start.line,
		column: issue.span.start.column,
	}));
	const internal = errors.some(issue => /^L9/u.test(issue.code) || issue.code === 'L5002');
	assert(!internal && (errors.length || (pathById.size && !missing.size)));
	return {
		inputs: digest(files),
		supplied: [...files.keys()].filter(path => pathPattern.test(path)).sort(),
		reached: [...pathById.values()].sort(), missing: [...missing].sort(), errors,
	};
}
