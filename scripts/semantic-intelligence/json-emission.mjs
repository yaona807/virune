// Independent observation for the fixed samples. Parse generated JS as
// data. Count a record identity once per descriptor, even on a diamond.
import assert from 'node:assert/strict';
import { relative, sep } from 'node:path';
import ts from 'typescript';

function stringProperty(node, key) {
	const property = node.properties.find(p => ts.isPropertyAssignment(p)
		&& ts.isIdentifier(p.name) && p.name.text === key);
	if (property && ts.isStringLiteral(property.initializer)) return property.initializer.text;
}

function descriptor(expression) {
	assert.ok(ts.isObjectLiteralExpression(expression));
	const records = new Set();
	let opaque = false;
	function collect(node) {
		if (ts.isObjectLiteralExpression(node)) {
			const kind = stringProperty(node, 'kind');
			if (kind === 'unknown') opaque = true;
			if (kind === 'record') {
				const id = stringProperty(node, 'typeId');
				assert.ok(id);
				if (!id.startsWith('std:')) records.add(id);
			}
		}
		ts.forEachChild(node, collect);
	}
	collect(expression);
	return { records: [...records].sort(), opaque };
}

export function emittedConversions(project) {
	assert.ok(!project.diagnostics.some(d => d.severity === 'error'));
	const out = [];
	for (const { source, ast, output } of project.modules) {
		const path = relative(project.root, source.path).split(sep).join('/');
		const names = new Set(ast.declarations.filter(d => d.kind === 'FunctionDeclaration').map(d => d.name));
		const file = ts.createSourceFile('output.js', output.code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
		assert.equal(file.parseDiagnostics.length, 0, path);
		// These projects use plain local names or the emitter's implementation
		// and reserved-name prefixes. Fail on an unpaired conversion.
		for (const statement of file.statements) {
			if (!ts.isFunctionDeclaration(statement)) continue;
			const fn = statement.name?.text.replace(/^\$(?:impl|v)_/, '');
			function visit(node) {
				if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
					const match = /^(encode|decode)JsonValue$/.exec(node.expression.text);
					if (match) {
						assert.ok(names.has(fn), path + '#' + fn);
						assert.equal(node.arguments.length, 2);
						out.push({ path, fn, operation: match[1], ...descriptor(node.arguments[1]) });
					}
				}
				ts.forEachChild(node, visit);
			}
			visit(statement);
		}
	}
	return out;
}
