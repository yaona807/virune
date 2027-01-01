// Trusted local repository and pinned refs only. No lazy fetch.
import { execFileSync } from 'node:child_process';
import { root } from './inputs.mjs';

export function git(args) {
	return execFileSync('git', args, {
		cwd: root, maxBuffer: 4 * 1024 * 1024, timeout: 15000, stdio: 'pipe',
		env: {
			PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
			GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
			GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
		},
	});
}
