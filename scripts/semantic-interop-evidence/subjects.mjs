// Artificial, flat, single-consumer fixtures. The observer gets no expected answers.
const a = 'evidence-a';
const b = 'evidence-b';
const main = 'import js { load } from "evidence-a"';
const side = 'import js "evidence-a"';
const second = 'import js "evidence-b"';
const typed = 'import js type { Shape } from "evidence-a"';
const both = 'import js { load, other } from "evidence-a"';
const local = 'import js { load } from "./library.js"';
const api = 'export declare function load(): string;\nexport declare const other: number;\nexport interface Shape { readonly n: number }\n';
const js = 'export function load() { return "one"; }\nexport const other = 1;\n';
const cjs = 'module.exports = () => "one";\n';
const host = { name: 'evidence-host', version: '1.0.0', type: 'module' };
const json = value => JSON.stringify(value, null, 2) + '\n';

function pkg(name, conditions = { import: './one.mjs' }, manifest = {}) {
	return {
		name, version: '1.0.0', type: 'module',
		exports: { '.': { types: './api.d.ts', ...conditions } },
		...manifest,
	};
}

function subject({
	imports = main, call = imports === main || imports === both || imports === local,
	body = call ? '\tdiscard load()\n' : '', source,
	platform = 'node', conditions, manifest = pkg(a, conditions), files = {}, extra = {},
	location = 'src/main.virune',
} = {}) {
	const tree = {
		'package.json': json(host),
		'src/library.d.ts': api, 'src/library.js': js,
		...extra,
	};
	for (const name of [a, b]) {
		const entries = {
			'package.json': json(name === a ? manifest : pkg(b)),
			'api.d.ts': api, 'one.mjs': js, 'two.mjs': js, 'three.cjs': cjs,
			...name === a ? files : {},
		};
		for (const [path, content] of Object.entries(entries)) {
			if (content !== null) tree['node_modules/' + name + '/' + path] = content;
		}
	}
	tree[location] = source ?? imports + '\n\npub fn main() -> Unit uses JavaScript {\n' + body + '\treturn Unit\n}\n';
	return { location, platform, tree };
}

const retarget = { import: './two.mjs' };
const branches = { require: './three.cjs', import: './one.mjs' };
const missing = { 'one.mjs': null };
const pair = (id, before, after) => ({ id, base: subject(before), head: subject(after) });
const effect = { imports: side };
const legacy = entry => ({
	...effect,
	manifest: { name: a, version: '1.0.0', type: 'commonjs', types: './api.d.ts', main: entry },
	files: { 'entry.js': cjs, 'index.js': cjs, 'lib/index.js': cjs },
});
const ordered = [side, second].join('\n');
const scope = type => ({
	...effect, conditions: { import: './lib/entry.js' },
	files: { 'lib/package.json': json({ type }), 'lib/entry.js': 'void 0;\n' },
});
const indirect = { 'api.d.ts': 'export * from "./part.js";\n', 'part.d.ts': api };
const unsafe = 'unsafe module\n\nunsafe extern js "example" {\n\tfn load() -> User = "load"\n}\n\nrecord User {\n\tname: String\n}\n';
const foreign = 'extern js "example" {\n\tfn load() -> String = "load"\n}\n';
const ffi = 'src/ffi/subject.virune';

export const calibration = [
	pair('P1', {}, { conditions: retarget }),
	pair('P2', effect, { ...effect, files: { 'one.mjs': js + '\n' } }),
	pair('P3', { platform: 'browser' }, { platform: 'browser', imports: local }),
	pair('P4', {}, { files: missing }),
];

// Reduced examples from the historical tests in README. Never import the original fixtures.
export const historical = [
	pair('H431', { ...effect, conditions: branches }, { ...effect, conditions: { ...branches, import: './three.cjs' } }),
	pair('H523', { imports: [main, second, typed].join('\n') }, { imports: [typed, main, second].join('\n') }),
	pair('H567', { imports: local }, { imports: local, platform: 'browser' }),
	pair('H610', legacy('./index'), legacy('./entry')),
];

export const reserved = [
	pair('R01', {}, { conditions: { node: './two.mjs', import: './one.mjs' } }),
	pair('R02', { conditions: { import: './one.mjs', default: './two.mjs' } },
		{ conditions: { default: './two.mjs', import: './one.mjs' } }),
	pair('R03', {}, { conditions: { 'node-addons': './two.mjs', import: './one.mjs' } }),
	pair('R04', {}, { conditions: { 'module-sync': './two.mjs', import: './one.mjs' } }),
	pair('R05', {}, { conditions: { node: { require: './three.cjs', import: './two.mjs' }, import: './one.mjs' } }),
	pair('R06', { imports: both }, { imports: both, conditions: retarget }),
	pair('R07', effect, { ...effect, conditions: { default: './three.cjs' } }),
	pair('R08', legacy('./lib'), legacy('./absent')),
	pair('R09', { imports: ordered }, { imports: ordered, conditions: retarget }),
	pair('R10', effect, { imports: second }),
	pair('R11', { imports: typed }, effect),
	pair('R12', effect, { imports: side + '\n' + side }),
	pair('R13', { imports: ordered }, { imports: second }),
	pair('R14', { imports: local }, {}),
	pair('R15', { imports: 'import js "node:path"' }, { imports: 'import js "node:url"' }),
	pair('R16', { imports: side + '\n' + side }, { imports: ordered }),
	pair('R17', { conditions: branches }, { conditions: { ...branches, require: './two.mjs' } }),
	pair('R18', {}, { conditions: { browser: './two.mjs', import: './one.mjs' } }),
	pair('R19', {}, { manifest: pkg(a, undefined, { version: '2.0.0' }) }),
	pair('R20', {}, { files: { 'package.json': JSON.stringify(pkg(a)) } }),
	pair('R21', {}, { files: { 'one.mjs': js.replace('one', 'two') } }),
	pair('R22', {}, { files: { 'two.mjs': js.replace('one', 'two') } }),
	pair('R23', {}, { files: { 'api.d.ts': api.replace('string', 'number') } }),
	pair('R24', { files: indirect }, { files: { ...indirect, 'part.d.ts': api.replace('string', 'number') } }),
	pair('R25', { imports: ordered }, { imports: second + '\n' + side }),
	pair('R26', { imports: main }, { imports: both }),
	pair('R27', {}, { imports: '// 🍂\n' + main, call: true }),
	pair('R28', { imports: typed }, { imports: typed, conditions: retarget }),
	pair('R29', { imports: 'import js "path"' }, { imports: 'import js "node:path"' }),
	pair('R30', scope('commonjs'), scope('module')),
	pair('R31', {}, { imports: 'import js * as library from "evidence-a"' }),
	pair('R32', legacy('./entry'), legacy('./entry.js')),
	pair('U1', {}, { conditions: { import: './absent.mjs' } }),
	pair('U2', { files: missing }, {}),
	pair('U3', { imports: ordered }, { imports: ordered, files: missing }),
	pair('U4', { imports: local, platform: 'browser' }, { imports: typed, platform: 'browser' }),
	pair('U5', { ...effect, platform: 'neutral' }, { imports: ordered, platform: 'neutral' }),
	pair('U6', effect, { ...effect, conditions: { import: './data.json' }, files: { 'data.json': '{}\n' } }),
	pair('U7', { imports: ordered, files: missing }, { imports: second + '\n' + side, files: missing }),
	pair('U8', effect, { ...effect, conditions: { import: null } }),
	pair('D1', {}, { source: main + '\nfn broken(\n' }),
	pair('D2', {}, { conditions: { import: './three.cjs' } }),
	pair('D3', {}, { files: { 'api.d.ts': 'export declare const load: any;\n' } }),
	pair('D4', {}, { body: '\tdiscard nonexistent()\n' }),
	pair('X1', {}, { platform: 'browser' }),
	pair('X2', { ...effect, platform: 'neutral' }, effect),
	pair('E1', { source: foreign, location: ffi }, { source: unsafe, location: ffi }),
	pair('E2', { source: foreign, location: ffi }, { source: foreign.replace('example', 'other'), location: ffi }),
];
