// Fixed artificial subjects, separate from the launcher. Do not execute them.
import { readFileSync } from 'node:fs';

const { sources, pairs } = JSON.parse(readFileSync(new URL('../fixtures/semantic-evidence/starter-v1.json', import.meta.url)));
const local = sources.local;
const call = sources['external-call'];
const before = Buffer.from(local);
const pair = (id, head, base = local) => ({ id, base: Buffer.from(base), head: Buffer.from(head) });

export const valid = [
	...pairs.map(({ base, head }, i) => pair('S' + (i + 1), sources[head], sources[base])),
	pair('V1', local.padEnd(65536)),
	pair('V2', local.replace('local', '日本語🍂')),
	pair('V3', call.replaceAll('\n', '\r\n')),
	pair('V4', call.replace('./client.js', '::warning::fixture')),
	pair('V5', call.replace('discard request()', 'discard request()\n    '.repeat(32))),
	pair('V6', local.replace('let item', Array.from({ length: 128 }, (_, n) => 'let n' + n + ' = ' + n).join('\n    ') + '\n    let item')),
	pair('V7', '// ::notice::fixture\n' + local),
	pair('V8', 'pub fn read() -> Unit { return Unit }\n'),
	pair('V9', local, call),
];

export const invalid = [
	pair('I1', sources['missing-permission']),
	pair('I2', 'pub fn read('),
	pair('I3', Buffer.concat([before, Buffer.from([0xc0, 0xaf])])),
	pair('I4', local + '\npub fn other() -> Unit { return Unit }\n'),
	pair('I5', local.replace('read()', 'renamed()')),
	pair('I6', ''),
	pair('I7', local + '\0'),
	pair('I8', 'pub fn read() -> String { return privateMarker }\n'),
	pair('I9', local.padEnd(65537)),
	pair('I10', local, local.padEnd(65537)),
];

// Four limits selected far below normal operation. A separate CPU sensitivity
// screen accepts either exact successful output or an explicit interruption.
export const tight = [
	{ ...pair('T1', call), limits: { wallMs: 1 } },
	{ ...pair('T2', call), limits: { outputBytes: 64 } },
	{ ...pair('T3', 'pub fn read() -> String { return privateMarker }\n'), limits: { outputBytes: 16 } },
	{ ...pair('T4', call), limits: { addressMiB: 64 } },
];

export const sensitivity = [
	{ ...pair('A1', call), limits: { cpuSeconds: 1 } },
	{ ...pair('A2', valid.find(item => item.id === 'V6').head), limits: { cpuSeconds: 1 } },
	{ ...pair('A3', call), limits: { addressMiB: 1024 } },
	{ ...pair('A4', call), limits: { oldSpaceMiB: 16 } },
];
