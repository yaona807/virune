// Read-only replay of this fixed corpus from a trusted, complete local clone.
// No checkout, Git filters, installation or evaluation of the historical tree.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const subtree = 'selfhost/mvp';
const allowed = /^(?:virune\.json|src\/[a-z0-9-]+(?:\.spec)?\.virune)$/u;

function git(args, input) {
  return execFileSync('git', args, {
    cwd: root, input, maxBuffer: 4 * 1024 * 1024, timeout: 15000, stdio: 'pipe',
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
  });
}

async function materialize(commit, tree, directory) {
  assert.match(commit, /^[0-9a-f]{40}$/u);
  assert.match(tree, /^[0-9a-f]{40}$/u);
  assert.equal(git(['rev-parse', '--verify', commit + ':' + subtree]).toString().trim(), tree);
  const entries = git(['ls-tree', '-rz', tree]).toString().split('\0');
  assert.equal(entries.pop(), '');
  assert.ok(entries.length > 0 && entries.length <= 100);
  const files = entries.map(entry => {
    const match = /^100644 blob ([0-9a-f]{40})\t(.+)$/u.exec(entry);
    assert.ok(match && allowed.test(match[2]));
    return { oid: match[1], path: match[2] };
  });
  const batch = git(['cat-file', '--batch'], files.map(f => f.oid + '\n').join(''));
  let offset = 0;
  const contents = new Map();
  await mkdir(join(directory, 'src'), { recursive: true });
  for (const file of files) {
    const end = batch.indexOf(10, offset);
    assert.ok(end > offset);
    const [oid, type, size] = batch.toString('utf8', offset, end).split(' ');
    assert.equal(oid, file.oid);
    assert.equal(type, 'blob');
    assert.match(size, /^\d+$/u);
    offset = end + 1 + Number(size);
    assert.equal(batch[offset++], 10);
    const data = batch.subarray(end + 1, offset - 1);
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    contents.set(file.path, source);
    await writeFile(join(directory, file.path), data, { flag: 'wx' });
  }
  assert.equal(offset, batch.length);
  return contents;
}

// Preserve every added physical line, even blanks. A deletion-only case can
// legitimately have no candidates. Refuse unexpected Git output or coordinates.
export function additions(patch, head) {
  const result = new Map();
  let path;
  let next;
  let remaining = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      assert.equal(remaining, 0);
      path = undefined;
      next = undefined;
    } else if (line.startsWith('+++ ') && next === undefined) {
      if (line === '+++ /dev/null') continue;
      const prefix = '+++ b/' + subtree + '/';
      path = line.slice(prefix.length);
      assert.ok(line.startsWith(prefix) && allowed.test(path) && path.startsWith('src/') && head.has(path));
    } else if (line.startsWith('@@ ')) {
      assert.equal(remaining, 0);
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      assert.ok(m);
      next = Number(m[1]);
      remaining = Number(m[2] ?? 1);
    } else if (line.startsWith('+')) {
      assert.ok(path && remaining > 0 && next > 0);
      if (!result.has(path)) result.set(path, { source: head.get(path).split('\n'), lines: [] });
      const { source, lines } = result.get(path);
      assert.ok(source[next - 1] === line.slice(1) && (!lines.length || next > lines.at(-1)));
      lines.push(next++);
      remaining--;
    } else {
      assert.ok(!line || /^(?:index |new file mode |deleted file mode |-|\\)/u.test(line));
    }
  }
  assert.equal(remaining, 0);
  return result;
}

export async function prepare(pair, directory) {
  const base = await materialize(pair.base, pair.baseTree, join(directory, 'base'));
  const head = await materialize(pair.head, pair.headTree, join(directory, 'head'));
  const patch = git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
    '--diff-algorithm=myers', '--indent-heuristic', '--inter-hunk-context=0', '--src-prefix=a/', '--dst-prefix=b/',
    '-U0', pair.base, pair.head, '--', ':(glob)' + subtree + '/src/**/*.virune']);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(patch);
  return { base, head, changes: additions(text, head) };
}
