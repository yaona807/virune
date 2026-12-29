// Isolated external modules with relative imports, no global declarations.
// Use the repository's tsc executable. No TypeScript Compiler API dependency.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, materialize, selectedFiles } from './sources.mjs';

const installation = fileURLToPath(new URL('../../node_modules/typescript', import.meta.url));
const lib = join(installation, 'lib');
const probe = [
  'import { supply, receive } from "./main"',
  'declare const supplied: ReturnType<typeof supply>',
  'const received: Parameters<typeof receive>[0] = supplied',
  '',
].join('\n');

export function cliIdentity() {
  const read = name => readFileSync(join(installation, name));
  return {
    version: JSON.parse(read('package.json')).version,
    files: ['bin/tsc', 'lib/tsc.js', 'lib/_tsc.js'].map(name => [name, digest(read(name))]),
    probe: digest(probe),
  };
}

function compile(dir, entries, emit) {
  const compilerOptions = {
    strict: true, skipLibCheck: false, types: [], lib: ['es5'], libReplacement: false,
    module: 'esnext', moduleResolution: 'bundler', target: 'es2022', incremental: false,
    rootDir: '.', outDir: 'decl', newLine: 'lf', listFiles: true,
    ...(emit ? { declaration: true, emitDeclarationOnly: true } : { noEmit: true }),
  };
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions, files: entries }));
  const result = spawnSync(process.execPath, [
    '--permission', '--no-addons', '--max-old-space-size=512',
    '--allow-fs-read=' + installation, '--allow-fs-read=' + dir,
    ...(emit ? ['--allow-fs-write=' + join(dir, 'decl')] : []),
    join(installation, 'bin/tsc'), '--project', 'tsconfig.json', '--pretty', 'false', '--locale', 'en',
  ], {
    cwd: dir, env: { NODE_DISABLE_COMPILE_CACHE: '1' }, encoding: 'utf8',
    timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
  });
  assert.ok(!result.error && !result.stderr && [0, 1, 2].includes(result.status), 'tsc failed');
  return result;
}

function analyze(cases, layout, pass) {
  const dir = mkdtempSync(join(tmpdir(), 'virune-exchange-'));
  const client = pass === 'client';
  const emit = pass === 'producer';
  const separate = client && layout === 'public';
  const entry = pass === 'assignment' ? 'src/assignment.ts' : separate ? 'src/client.ts' : 'src/main.ts';
  try {
    const projects = new Map();
    const entries = [];
    if (emit) mkdirSync(join(dir, 'decl'));
    for (const [key, subject] of cases) {
      const prefix = 'p' + projects.size;
      const files = selectedFiles(subject.sources, layout === 'local', client);
      if (pass === 'assignment') files[entry] = probe;
      mkdirSync(join(dir, prefix, 'src'), { recursive: true });
      for (const [path, text] of Object.entries(files)) {
        assert.match(path, /^src\/[A-Za-z0-9-]+\.ts$/u);
        writeFileSync(join(dir, prefix, path), text, { flag: 'wx' });
      }
      projects.set(prefix, { key, files, reads: new Map(), diagnostics: [], report: {} });
      entries.push(prefix + '/' + entry);
    }

    const { stdout, status } = compile(dir, entries, emit);
    const libraries = new Map();
    let errors = 0;
    for (const line of stdout.trimEnd().split(/\r?\n/u)) {
      if (errors && /^\s/u.test(line)) continue; // indented diagnostic details
      const diagnostic = /^(.+)\((\d+),(\d+)\): error (TS\d+):/u.exec(line);
      const path = resolve(dir, diagnostic ? diagnostic[1] : line);
      const library = relative(lib, path);
      if (!diagnostic && /^lib\.[a-z0-9.]+\.d\.ts$/u.test(library)) {
        libraries.set('tslib/' + library, digest(readFileSync(path)));
        continue;
      }
      const [prefix, ...parts] = relative(dir, path).split(sep);
      const file = parts.join('/');
      const project = projects.get(prefix);
      assert.ok(project && Object.hasOwn(project.files, file), 'Unexpected tsc diagnostic or source');
      if (diagnostic) {
        errors++;
        project.diagnostics.push({ code: diagnostic[4], level: 'error', file,
          line: Number(diagnostic[2]), column: Number(diagnostic[3]) });
      } else project.reads.set(file, digest(project.files[file]));
    }
    assert.equal(status === 0, errors === 0);
    assert.ok(libraries.has('tslib/lib.es5.d.ts'));
    const results = new Map();
    for (const [prefix, project] of projects) {
      const { key, reads, diagnostics, report } = project;
      assert.ok(reads.has(entry));
      assert.equal(reads.has('src/client.ts'), separate);
      if (emit && diagnostics.length === 0) {
        const surface = layout === 'local' ? 'src/main.d.ts' : 'src/receiver.d.ts';
        report.declarations = [...reads.keys()].sort().map(source => {
          const name = source.slice(0, -3) + '.d.ts';
          const bytes = readFileSync(join(dir, 'decl', prefix, name));
          if (name === surface) report.receiver = bytes.toString('utf8');
          return [name, digest(bytes), bytes.length];
        });
        assert.ok(report.receiver);
      }
      for (const [path, hash] of libraries) reads.set(path, hash);
      results.set(key, project);
    }
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Three independent programs. The assignment probe sees only the producers.
export function checkTypeScript(layout, ids, variants) {
  assert.ok(['public', 'local'].includes(layout));
  const key = (...parts) => JSON.stringify(parts);
  const cases = new Map();
  for (const id of ids) {
    for (const variant of variants) {
      assert.notEqual(variant, 'virune');
      const pair = materialize(id, variant, layout);
      for (const side of ['base', 'head']) cases.set(key(id, variant, side), { sources: pair[side] });
    }
  }
  const producers = analyze(cases, layout, 'producer');
  const clients = analyze(cases, layout, 'client');
  const assignments = analyze(cases, layout, 'assignment');
  for (const [id, result] of producers) {
    if (result.diagnostics.length) continue;
    const { diagnostics } = assignments.get(id);
    if (!diagnostics.length) result.report.assignment = 'compatible';
    else {
      assert.equal(diagnostics.length, 1);
      const [{ file, line, code }] = diagnostics;
      assert.equal(file, 'src/assignment.ts');
      if (line === 1 && code === 'TS2305') result.report.assignment = 'unpaired';
      else {
        // Incompatible types, or multiple / single missing properties.
        assert.ok(line === 3 && ['TS2322', 'TS2739', 'TS2741'].includes(code), 'Unexpected assignment diagnostic');
        result.report.assignment = 'incompatible';
      }
    }
  }
  return (id, variant, side, client, files) => {
    const project = (client ? clients : producers).get(key(id, variant, side));
    assert.deepEqual(project.files, files);
    return project;
  };
}
