// Presentation only, for the single-file read() comparison built in this process.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function sha256(value) {
	return createHash('sha256').update(value).digest('hex');
}

function escapeUnit(char) {
	return '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0');
}

// JSON escapes preserve parsed values. Also neutralize legacy workflow
// commands that some runners detect even in the middle of a log line.
export function safeLogText(text) {
	return text.replace(/::|##\[|[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu, token => [...token].map(escapeUnit).join(''));
}

function quoted(value) {
	// Keep source text out of SARIF message placeholders and embedded links.
	return safeLogText(JSON.stringify(value).replace(/[[\]{}]/gu, escapeUnit));
}

function list(values) {
	return values === null ? 'unknown' : '[' + values.map(quoted).join(', ') + ']';
}

function rowsFor(report) {
	const { sourceChanged, checkedSignature: signature, checkedCallRequirements: calls, coverage } = report.comparison;
	const [base] = report.base.roots;
	const [head] = report.head.roots;
	const interop = root => list(root.interop.map(item => item.specifier)).replace(/[<>]/gu, escapeUnit);
	const detail = {
		publicAbi: signature.changed ? 'Changed ' + quoted(signature.base) + ' -> ' + quoted(signature.head)
			: 'Same checked signature ' + quoted(signature.head),
		directEffects: 'Checked call requirements ' + list(calls.observedInBase) + ' -> ' + list(calls.observedInHead)
			+ '. Observed additions ' + list(calls.observedAdded) + '. Observed removals ' + list(calls.observedRemoved),
		transitiveEffects: 'Observed ' + list(base.transitiveEffects) + ' -> ' + list(head.transitiveEffects),
		interop: 'External modules ' + interop(base) + ' -> ' + interop(head),
		reachableFailures: 'Observed ' + list(base.reachableFailures) + ' -> ' + list(head.reachableFailures),
		panic: base.panic + ' -> ' + head.panic,
		discard: base.discard + ' -> ' + head.discard,
	};
	return [
		{ key: 'source', text: 'read/source  Whole-file source ' + (sourceChanged ? 'changed.' : 'unchanged.') },
		...coverage.map(({ dimension: key, base: before, head: after }) => {
			if (!Object.hasOwn(detail, key)) throw new Error('Unsupported review dimension.');
			const [left, right] = [base, head].map(root => root.dimensions[key].reasons.map(quoted).join(' '));
			const reasons = left === right ? left : [left && 'Base ' + left, right && 'Head ' + right].filter(Boolean).join(' ');
			let text = 'read/' + key + '  ' + detail[key] + '. Coverage ' + before + ' -> ' + after + '.';
			if (key === 'directEffects' && (before !== 'modeled' || after !== 'modeled')) {
				text += ' Unobserved changes remain possible.';
			}
			return { key, text: reasons ? text + ' ' + reasons : text };
		}),
	];
}

// The compiler stores inclusive UTF-16 offsets. SARIF 2.1.0 §3.30 uses
// one-based lines/columns and an exclusive end. Index each input only once.
function locator(source, side) {
	const uri = side + '/example.virune';
	const starts = [0];
	for (const match of source.matchAll(/\r\n|\n/gu)) starts.push(match.index + match[0].length);
	function position(offset) {
		let low = 0;
		let high = starts.length;
		while (low + 1 < high) {
			const mid = Math.floor((low + high) / 2);
			if (starts[mid] <= offset) low = mid;
			else high = mid;
		}
		return { line: low + 1, column: offset - starts[low] + 1 };
	}
	return span => {
		const physicalLocation = { artifactLocation: { uri } };
		if (span) {
			if (span.sourcePath !== 'example.virune' || span.startOffset < 0 || span.endOffset < span.startOffset
				|| span.endOffset >= source.length) throw new Error('Invalid single-file source evidence.');
			const start = position(span.startOffset);
			const end = position(span.endOffset + 1);
			physicalLocation.region = {
				startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column,
			};
		}
		return { physicalLocation };
	};
}

function sarif(report, sources, rows, identity) {
	const locate = { base: locator(sources.base, 'base'), head: locator(sources.head, 'head') };
	function locations(side, key) {
		if (key === 'source') return [locate[side]()];
		return report[side].roots[0].dimensions[key].sourceEvidence.map(locate[side]);
	}
	const rules = rows.map(row => ({ id: 'virune.semantic.' + row.key }));
	const results = rows.map(({ key, text }, ruleIndex) => {
		const [primary, ...rest] = locations('head', key);
		return {
			ruleId: rules[ruleIndex].id, ruleIndex, kind: 'informational', level: 'none',
			message: { text },
			locations: [primary],
			relatedLocations: [...rest, ...locations('base', key)],
			properties: { root: 'read', dimension: key, reference: identity.reportSha256 + '/read/' + key },
		};
	});
	return {
		version: '2.1.0',
		runs: [{
			tool: { driver: { name: 'Virune experimental semantic review', rules } },
			columnKind: 'utf16CodeUnits',
			defaultEncoding: 'utf-8',
			artifacts: ['base', 'head'].map(side => ({
				location: { uri: side + '/example.virune' },
				hashes: { 'sha-256': report[side].closure.sourceManifestSha256 },
			})),
			results,
			// Virtual paths identify the two inputs. Each location anchors the
			// dimension as a whole, including unsupported sites in its coverage.
			properties: { ...identity, virtualPaths: true, report },
		}],
	};
}

export function renderReview(report, sources, format) {
	if (format === 'json') return safeLogText(JSON.stringify(report, null, 2));
	const rows = rowsFor(report);
	const identity = {
		reportSha256: sha256(JSON.stringify(report)),
		rendererSha256: sha256(readFileSync(new URL(import.meta.url))),
	};
	if (format === 'sarif') return safeLogText(JSON.stringify(sarif(report, sources, rows, identity)));
	if (format !== 'text') throw new Error('Unsupported review format.');
	return [
		'Virune experimental review of read() with partial root scope',
		report.scope,
		'Base -> head. [] means nothing recorded. Unknown means coverage prevents a conclusion.',
		...rows.map(row => row.text),
		'Analyzer SHA-256  ' + report.head.closure.analyzerSha256,
		'Report SHA-256  ' + identity.reportSha256,
		'Renderer SHA-256  ' + identity.rendererSha256,
	].join('\n');
}
