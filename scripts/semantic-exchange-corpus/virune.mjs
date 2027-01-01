// Compare two named positions chosen before measurement. Do not infer a call
// edge, reconstruct a type or use the client's diagnostics to make a match.
import assert from 'node:assert/strict';
import { relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildProject } from '../../packages/compiler/dist/src/project/project.js';
import { TypeOperations } from '../../packages/compiler/dist/src/checker/type-operations.js';
import { DiagnosticBag } from '../../packages/compiler/dist/src/diagnostics/diagnostic.js';
import { compareExperimentalSignatureOrigins } from '../../packages/compiler/dist/src/semantic-evidence/signature-origins.js';
import { digest } from './sources.mjs';

export async function checkVirune(root, files, layout, client) {
  const direct = layout === 'modules';
  const separate = client && layout === 'public';
  const entry = 'src/' + (direct ? 'receiver' : separate ? 'client' : 'main') + '.virune';
  const config = { languageVersion: '1.0', target: 'es2022', platform: 'node', entry,
    sourceDir: 'src', sourcesContent: false, sourceMap: false };
  const inputs = { ...files, 'virune.json': JSON.stringify(config) };
  const key = path => relative(root, path).split(sep).join('/');
  const reads = new Map();
  const project = await buildProject(root, {
    write: false, additionalEntries: direct ? ['src/supplier.virune'] : [],
    host: { readFile: async path => {
      const name = key(path);
      assert.ok(Object.hasOwn(inputs, name), 'Unexpected compiler read');
      reads.set(name, digest(inputs[name]));
      return inputs[name];
    } },
  });
  const paths = new Map(project.modules.map(m => [m.source.id, key(m.source.path)]));
  const diagnostics = project.diagnostics.map(d => ({
    code: d.code, level: d.severity, file: paths.get(d.span.fileId) ?? null,
    line: d.span.start.line, column: d.span.start.column,
  }));
  if (!diagnostics.some(d => d.level === 'error')) {
    assert.ok(reads.has(entry));
    assert.equal(reads.has('src/main.virune'), !direct);
    assert.equal(reads.has('src/client.virune'), separate);
    for (const file of ['src/supplier.virune', 'src/receiver.virune']) {
      assert.equal(reads.has(file), layout !== 'local');
    }
  }
  const report = {};
  if (!client && !diagnostics.some(d => d.level === 'error')) {
    report.assignment = assignment(project, layout);
  }
  return { project, diagnostics, reads, report };
}

function signature(project, path, name) {
  const module = project.modules.find(m => m.source.path === resolve(project.root, path));
  const fn = module.ast.declarations.find(d => d.public && d.kind === 'FunctionDeclaration' && d.name === name);
  if (!fn) return null;
  const { symbols, arena } = module.semantic;
  const id = symbols.get(fn.symbolId).typeId;
  const type = arena.get(id);
  assert.equal(type.kind, 'function');
  return { arena, id, type };
}

// Supplemental control using the checker's own relation. Never compare
// type IDs taken from different module-local arenas.
function assignment(project, layout) {
  const supply = signature(project, layout === 'local' ? 'src/main.virune' : 'src/supplier.virune', 'supply');
  const receive = signature(project, layout === 'local' ? 'src/main.virune' : 'src/receiver.virune', 'receive');
  if (!supply || receive?.type.parameters[0] === undefined) return 'unpaired';
  if (supply.arena !== receive.arena) return 'different-arenas';
  const ops = new TypeOperations({ arena: supply.arena, diagnostics: new DiagnosticBag() });
  return ops.isAssignable(supply.type.result, receive.type.parameters[0]) ? 'compatible' : 'incompatible';
}

function display(project, path, name) {
  const fn = signature(project, path, name);
  if (!fn) return null;
  const slot = name === 'supply' ? fn.type.result : fn.type.parameters[0];
  return { signature: fn.arena.display(fn.id), slot: slot === undefined ? null : fn.arena.display(slot) };
}

// Preserve every nested position. Strip only "result" vs "first argument".
function positions(row, side, prefix) {
  const input = row?.[side];
  if (!input) return null;
  const select = ({ position }) => position === prefix || position.startsWith(prefix + '.');
  const within = ({ position, ...rest }) => ({ position: position.slice(prefix.length), ...rest });
  return { bindings: input.bindings.filter(select).map(within), unknown: input.unknown.filter(select).map(within) };
}

const answer = different => different ? 'yes' : 'no';

function origins(left, right) {
  if (!left || !right) return 'unpaired';
  if (left.unknown.length || right.unknown.length) return 'unknown';
  return answer(!isDeepStrictEqual(left.bindings, right.bindings));
}

function byDisplay({ receiverDisplay, supplierDisplay }) {
  if (receiverDisplay?.slot == null || supplierDisplay?.slot == null) return 'unpaired';
  return answer(receiverDisplay.slot !== supplierDisplay.slot);
}

export function compareVirune(projects, sources, layout) {
  const rows = compareExperimentalSignatureOrigins(projects.base, projects.head);
  const receiver = layout === 'local' ? 'src/main.virune' : 'src/receiver.virune';
  const supplier = layout === 'local' ? 'src/main.virune' : 'src/supplier.virune';
  const receive = rows.find(row => row.function === receiver + '#receive');
  const supply = rows.find(row => row.function === supplier + '#supply');
  function facts(side) {
    const line = sources[side][receiver].split('\n').find(x => x.startsWith('pub fn receive('));
    return {
      receiver: positions(receive, side, 'signature.parameter[0]'),
      supplier: positions(supply, side, 'signature.return'),
      declaration: line === undefined ? null : digest(line),
      receiverDisplay: display(projects[side], receiver, 'receive'),
      supplierDisplay: display(projects[side], supplier, 'supply'),
    };
  }
  const base = facts('base'), head = facts('head');
  const paired = base.receiverDisplay && head.receiverDisplay;
  return {
    evidence: { base, head },
    observations: {
      line: paired ? answer(base.declaration !== head.declaration) : 'unpaired',
      display: paired ? answer(base.receiverDisplay.signature !== head.receiverDisplay.signature) : 'unpaired',
      suppliedDelta: origins(base.supplier, head.supplier),
      receivedDelta: origins(base.receiver, head.receiver),
      displayJoin: byDisplay(base) === 'no' ? byDisplay(head) : 'unknown',
      originJoin: origins(base.receiver, base.supplier) === 'no' ? origins(head.receiver, head.supplier) : 'unknown',
    },
  };
}
