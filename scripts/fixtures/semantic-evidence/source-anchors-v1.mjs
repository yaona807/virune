// Source-only oracle. Brackets mark complete explicit discard statements.
// Angle quotes mark separate gaps. Neither survives in the program.
const cases = [
	['first', 'Int', '{\n\t[discard 1]\n\treturn 2\n}'],
	['later', 'Int', '{\n\tlet text = "🌊 discard 7"\n\t[discard 7] // discard 7\n\treturn 2\n}'],
	['repeated', 'Int', '{\n\t[discard 3]\n\t[discard 3]\n\t[discard 3]\n\treturn 2\n}'],
	['nested', 'Int', '{\n\tif false {\n\t\t[discard 4]\n\t} else {\n\t\t[discard 5]\n\t}\n\treturn 2\n}'],
	['group', 'Int', '{\n\t[discard (if true then 1 else 2)]\n\treturn 1\n}'],
	['external', 'Int uses Network', '{\n\tlet r = 0\n\t[discard (request())]\n\treturn r\n}'],
	['both', 'Int uses Network', '{\n\t[discard request()]\n\treturn «helper()»\n}'],
	['indirect', 'Int', '{\n\tlet f = helper\n\t[discard «f()»]\n\treturn «f()»\n}'],
	['opaque-walk', 'Unit', '{\n\twhile «false» {\n\t\tdiscard 1\n\t}\n}'],
	['comment-only', 'Unit', '{\n\t// discard 9\n}'],
	['empty', 'Unit', '{}'],
	['expression', 'Int', '(1 + 2)'],
	['no-discard', 'Int', '{\n\tlet text = "discard 4"\n\treturn 3\n}'],
	['helper-only', 'Int', '«helper()»'],
	['astral', 'Unit', '{\n\t[discard "🧩"]\n}'],
	['multiline', 'Int uses Network', '{\n\t[discard match request() {\n\t\tOk(n) => n\n\t\tErr(_) => 0\n\t}]\n\treturn 2\n}'],
];

const prefix = 'extern js "./client.js" {\n\tfn request() -> Result<Int, JsError> uses Network = "request"\n}\n'
	+ 'fn helper() -> Int => 1\n';
const unrelated = 'fn other() -> Unit {\n\tdiscard 2\n}\n';

function sourceCase([name, type, marked], layout) {
	const newline = layout & 1 ? '\r\n' : '\n';
	const extra = (layout & 2) !== 0;
	const block = marked.startsWith('{');
	const full = text => text.replaceAll('\n', newline);
	const header = full('pub fn read(' + (layout & 4 ? '\n' : '') + ') -> ' + type);
	const start = full(prefix + (extra ? unrelated + '// 🪷 pub fn read() -> Unit\n' : ''));
	const separator = block ? ' ' : ' => ';
	let text = start + header + separator;
	const bodyStart = text.length;
	const discards = [], gaps = [];
	let discardStart, gapStart;
	for (const unit of full(marked)) {
		switch (unit) {
			case '[': discardStart = text.length; break;
			case ']': discards.push([discardStart, text.length - 1]); break;
			case '«': gapStart = text.length; break;
			case '»': gaps.push([gapStart, text.length - 1]); break;
			default: text += unit;
		}
	}
	const body = [bodyStart, text.length - 1];
	const status = gaps.length ? 'unknown' : discards.length ? 'yes' : 'no';
	return {
		id: name + '-' + layout,
		text: text + newline + full(extra ? '' : unrelated),
		status, header: [start.length, start.length + header.length - 1], body, discards, gaps,
	};
}

export const sourceCases = Array.from({ length: 8 }, (_, layout) =>
	cases.map(entry => sourceCase(entry, layout))).flat();
