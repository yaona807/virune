import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { digest, materialize } from './sources.mjs';
import { checkVirune, compareVirune } from './virune.mjs';
import { checkTypeScript } from './typescript.mjs';

const viruneMethods = ['line', 'display', 'suppliedDelta', 'receivedDelta', 'displayJoin', 'originJoin'];

export async function observe(id, variant, layout) {
  const virune = variant === 'virune';
  const local = layout === 'local';
  const modules = layout === 'modules';
  assert.ok(!modules || virune);
  const sources = materialize(id, variant, layout);
  const check = virune ? checkVirune : checkTypeScript;
  const clientName = virune ? 'src/client.virune' : 'src/client.ts';
  const mainName = virune ? 'src/main.virune' : 'src/main.ts';
  const sizes = {}, projects = {};
  async function build(side, client) {
    const files = { ...sources[side] };
    if (!client) sizes[side] = Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    if (local && client) files[mainName] += files[clientName];
    if (!client || local) delete files[clientName];
    // Virtual paths only. Neither compiler reads this directory.
    const result = await check(resolve('virtual-exchange', id, side), files, layout, client);
    if (!client && virune) projects[side] = result.project;
    const reads = [...result.reads.keys()].sort().map(k => [k, result.reads.get(k)]);
    const diagnostics = result.diagnostics;
    return {
      valid: !diagnostics.some(d => d.level === 'error'), diagnostics, reads, ...result.report,
      checkedSourceBytes: reads.reduce((sum, [k]) => sum + Buffer.byteLength(files[k] ?? ''), 0),
    };
  }
  const producers = { base: await build('base', false), head: await build('head', false) };
  const valid = producers.base.valid && producers.head.valid;
  const result = { id, variant, hash: digest(JSON.stringify(sources)), sizes, producers };
  if (!valid) {
    const methods = virune ? viruneMethods : ['declaration'];
    result.observations = Object.fromEntries(methods.map(m => [m, 'unavailable']));
  } else if (virune) {
    Object.assign(result, compareVirune(projects, sources, layout));
  } else {
    result.observations = { declaration: producers.base.receiver === producers.head.receiver ? 'no' : 'yes' };
  }
  // Post-hoc producer-only control, separate from the original comparison.
  const before = producers.base.assignment, after = producers.head.assignment;
  let assignment = 'unknown';
  if (!valid) assignment = 'unavailable';
  else if (before === 'unpaired' || after === 'unpaired') assignment = 'unpaired';
  else if (before === 'compatible' && after === 'compatible') assignment = 'no';
  else if (before === 'compatible' && after === 'incompatible') assignment = 'yes';
  result.observations.assignment = assignment;
  if (!modules) {
    // The client can be rejected only after valid producers on both sides,
    // an accepted base client and errors confined to the immutable client.
    const base = await build('base', true), head = await build('head', true);
    result.client = { base, head };
    const errors = head.diagnostics.filter(d => d.level === 'error');
    const forward = sources.head[mainName].split('\n').length;
    const outside = d => local ? d.file !== mainName || d.line !== forward : d.file !== clientName;
    result.observations.client = !valid || !base.valid || errors.some(outside)
      ? 'unavailable' : errors.length ? 'yes' : 'no';
  }
  return result;
}
