import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = join(repositoryRoot, 'packages/cli/dist/src/entry.js');
const temporaryRoot = join(repositoryRoot, '.test-tmp');

export async function runCli(args: readonly string[], cwd = repositoryRoot, env = process.env): Promise<{ stdout: string; stderr: string }> {
	return execute(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
}

export async function makeCliProject(): Promise<string> {
	await mkdir(temporaryRoot, { recursive: true });
	const root = await mkdtemp(join(temporaryRoot, 'virune-cli-'));
	// An initialized virune-cli-* manifest would count as a repository
	// package on the next license audit. Only remove this test's project.
	after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }));
	return root;
}
