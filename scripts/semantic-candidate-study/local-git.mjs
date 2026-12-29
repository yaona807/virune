// Optional replay in a complete, trusted Linux clone with no grafts,
// alternates, custom config or hooks. No checkout, fetch, merge or filters.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { objectId } from './pair.mjs';
import { sourceInventory } from './inventory.mjs';

function read(args) {
	try {
		return execFileSync('/usr/bin/git', ['--no-replace-objects', '--no-lazy-fetch', ...args], {
			cwd: fileURLToPath(new URL('../../', import.meta.url)),
			env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
				GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
			stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 2 ** 20, killSignal: 'SIGKILL',
		});
	} catch {
		throw new Error('Local Git input unavailable. Full replay incomplete.');
	}
}

export function localGit() {
	if (read(['rev-parse', '--is-shallow-repository']).toString() !== 'false\n') throw new Error('Expected complete history.');
	const inventories = new Map();
	return {
		blob(id) {
			return read(['cat-file', 'blob', objectId(id)]);
		},
		commonBases(a, b) {
			return read(['merge-base', '--all', objectId(a), objectId(b)]).toString().trimEnd().split('\n').map(objectId);
		},
		parents(id) {
			const raw = read(['cat-file', 'commit', objectId(id)]);
			const headers = raw.toString('latin1').split('\n\n', 1)[0].split('\n');
			return headers.filter(s => s.startsWith('parent ')).map(s => objectId(s.slice(7)));
		},
		inventory(id) {
			if (!inventories.has(objectId(id))) {
				if (read(['cat-file', '-t', id]).toString() !== 'commit\n') throw new Error('Expected a Git commit.');
				inventories.set(id, sourceInventory(read(['ls-tree', '-rz', '--full-tree', id])));
			}
			return inventories.get(id);
		},
	};
}
