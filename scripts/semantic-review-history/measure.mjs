// Optional live regeneration from this fixed set of Git objects. Run only
// with a trusted analyzer, Git installation and clone. No labels are read.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { lex } from '../../packages/compiler/dist/src/syntax/tokens.js';
import { parse } from '../../packages/compiler/dist/src/syntax/parser.js';
import { compareExperimentalProjectReview } from '../probe-project-semantic-review.mjs';
import { checkLocalProject, indexCalls } from '../semantic-intelligence/call-query.mjs';
import { prepare } from './history.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const cue = /(?<![\p{L}\p{N}_])(?:if|else|match|panic|return|discard|unsafe|extern|assert)(?![\p{L}\p{N}_])/u;
const key = (project, source) => relative(project.root, source.path).split(sep).join('/');

async function check(directory, files) {
  const project = await checkLocalProject(directory);
  assert.ok(project.modules.length > 0 && !project.diagnostics.some(d => d.severity === 'error'));
  const paths = new Map();
  for (const { source } of project.modules) {
    const path = key(project, source);
    assert.ok(!paths.has(source.id) && files.get(path) === source.text);
    paths.set(source.id, path);
  }
  const warnings = new Set(project.diagnostics.filter(d => d.severity === 'warning')
    .map(d => paths.get(d.span.fileId) + ':' + d.span.start.line));
  const closure = [...paths.values()].sort().map(path => [path, digest(files.get(path))]);
  return { project, closure, warnings };
}

// Use the probe's enclosing CST declarations (including attributes and
// bodies). The checked function span alone may cover only a parameter list.
function owners({ ast, source }, path, index) {
  const lexed = lex(source.text);
  assert.equal(lexed.errors.length, 0);
  const parsed = parse(lexed.tokens);
  assert.equal(parsed.errors.length, 0);
  const rows = parsed.cst.children.declaration ?? [];
  assert.equal(rows.length, ast.declarations.length);
  return ast.declarations.flatMap((fn, i) => {
    if (fn.kind !== 'FunctionDeclaration') return [];
    const row = rows[i];
    const checked = row.children.functionDeclaration[0].location;
    assert.ok(checked.startOffset <= fn.span.start.offset && checked.endOffset >= fn.span.end.offset);
    const { startLine, endLine } = row.location;
    assert.ok(Number.isInteger(startLine) && Number.isInteger(endLine) && startLine > 0 && endLine >= startLine);
    const id = path + '#' + fn.name;
    return [{ id, startLine, endLine, callers: index.get(id).incoming.size }];
  });
}

function classify(changes) {
  const tier = new Map();
  for (const id of [...changes.added, ...changes.implementationTextChanged]) tier.set(id, 1);
  for (const { caller } of changes.experimentalUnresolvedCallSiteCountChanges) tier.set(caller, 2);
  for (const { caller } of [...changes.observedDirectTargetChanges,
    ...changes.experimentalObservedDirectCallSiteCountChanges]) tier.set(caller, 3);
  for (const id of [...changes.publicFunctionMembershipChanged, ...changes.checkedPublicSignatureChanged,
    ...changes.declaredPublicEffectsChanged]) tier.set(id, 4);
  return tier;
}

let phase = 'registry';

async function measure(pair, manifest, directory) {
  phase = 'local Git objects and patch';
  const prepared = await prepare(pair, directory);
  phase = 'manifest identity';
  for (const files of [prepared.base, prepared.head]) assert.equal(digest(files.get('virune.json')), manifest);
  const base = join(directory, 'base');
  const head = join(directory, 'head');
  phase = 'checked projects and static index';
  const { closure } = await check(base, prepared.base);
  const checked = await check(head, prepared.head);
  const index = indexCalls(checked.project);
  phase = 'project comparison';
  const report = await compareExperimentalProjectReview(base, head, {
    includeCheckedSourceClosure: true, includeProjectConfiguration: true,
    includeObservedCallSiteCounts: true, includeUnresolvedCallSiteCounts: true,
  });
  phase = 'checked input agreement';
  for (const [side, sources] of [['base', closure], ['head', checked.closure]]) {
    assert.deepEqual(report.experimentalCheckedSourceClosure[side], sources);
    assert.equal(report.experimentalProjectConfiguration[side].manifestSha256, manifest);
    assert.equal(report.sourceSha256[side], digest(JSON.stringify(sources)));
  }
  phase = 'line ownership and tiers';
  const tier = classify(report);
  const modules = new Map(checked.project.modules.map(m => [key(checked.project, m.source), m]));
  const files = [];
  for (const [path, { source, lines }] of prepared.changes) {
    const functions = modules.has(path) ? owners(modules.get(path), path, index) : [];
    const ranges = [];
    for (const line of lines) {
      const matches = functions.filter(f => f.startLine <= line && line <= f.endLine);
      const owner = matches.length === 1 ? matches[0] : undefined;
      const callers = owner?.callers ?? 0;
      const level = tier.get(owner?.id) ?? 0;
      const last = ranges.at(-1);
      if (last && last[1] === line - 1 && last[2] === callers && last[3] === level) last[1] = line;
      else ranges.push([line, line, callers, level]);
    }
    files.push({
      path, checked: modules.has(path),
      diagnostics: lines.filter(line => checked.warnings.has(path + ':' + line)),
      cues: lines.filter(line => cue.test(source[line - 1])), ranges,
    });
  }
  return { id: pair.id, sourceSha256: report.sourceSha256, files };
}

async function main(args) {
  const pins = JSON.parse(await readFile(new URL('./pairs.json', import.meta.url), 'utf8'));
  const pair = pins.pairs.find(p => p.id === args[1]);
  if (args.length !== 2 || args[0] !== '--pair' || !pair) {
    process.stderr.write('Expected --pair <id from pairs.json>\n');
    process.exitCode = 2;
    return;
  }
  phase = 'scratch directory';
  const directory = await mkdtemp(join(tmpdir(), 'virune-history-'));
  let result;
  try {
    result = await measure(pair, pins.manifestSha256, directory);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(error => {
      phase = 'scratch cleanup';
      throw error;
    });
  }
  phase = 'output';
  process.stdout.write(JSON.stringify(result) + '\n');
}

main(process.argv.slice(2)).catch(() => {
  process.stderr.write('Pair unavailable during ' + phase + '.\n');
  process.exitCode = 1;
});
