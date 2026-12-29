// Opt-in static experiment. Never consume a project or labels from the CLI.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkTypeScript, cliIdentity } from './typescript.mjs';
import { compiledJsTreeSha256 } from '../semantic-compiled-identity.mjs';
import { digest, ids, variants } from './sources.mjs';
import { observe } from './observe.mjs';
import expectations from './expectations.json' with { type: 'json' };

const labels = new Map(expectations.map(row => [row.id, row]));
assert.equal(labels.size, expectations.length);
assert.equal(new Set(ids).size, ids.length);
assert.deepEqual([...labels.keys()].sort(), [...ids].sort());

function identity() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const hash = name => digest(readFileSync(new URL(name, import.meta.url)));
  const scripts = ['../semantic-compiled-identity.mjs', 'sources.mjs', 'virune.mjs', 'typescript.mjs',
    'observe.mjs', 'measure.mjs'];
  return {
    node: process.version, compiler: compiledJsTreeSha256(root, 'packages/compiler/dist/src'),
    typescript: cliIdentity(),
    scripts: scripts.map(name => [name, hash(name)]), lock: hash('../../package-lock.json'),
    subjects: hash('cases.json'), expectations: hash('expectations.json'),
  };
}

// Keep invalid and unpaired controls separate. A refusal on a known positive
// still contributes to the denominator for recall, and is not a false negative.
export function classify(expected, observed) {
  assert.ok(['yes', 'no', 'unpaired', 'unavailable'].includes(expected));
  assert.ok(['yes', 'no', 'unpaired', 'unavailable', 'unknown'].includes(observed));
  if (expected !== 'yes' && expected !== 'no') return expected + 'As-' + observed;
  if (observed !== 'yes' && observed !== 'no') return 'noAnswerOn-' + expected;
  return (observed === expected ? 'T' : 'F') + (observed === 'yes' ? 'P' : 'N');
}

function score(rows, task) {
  const totals = {};
  for (const { id, variant, observations } of rows) {
    for (const [method, observed] of Object.entries(observations)) {
      const bucket = totals[variant + '.' + method] ??= {};
      const outcome = classify(labels.get(id)[task], observed);
      bucket[outcome] = (bucket[outcome] ?? 0) + 1;
    }
  }
  return totals;
}

export async function measure(layout, group, filter) {
  assert.ok(['public', 'modules', 'local'].includes(layout));
  assert.ok(['pilot', 'reserved'].includes(group));
  const available = layout === 'modules' ? ['virune'] : variants;
  assert.ok(filter === undefined || available.includes(filter));
  const selected = ids.filter(id => id.startsWith(group === 'pilot' ? 'P' : 'S'));
  const chosen = filter ? [filter] : available;
  const ts = chosen.filter(variant => variant !== 'virune');
  const batch = ts.length ? checkTypeScript(layout, selected, ts) : null;
  const rows = [];
  for (const id of selected) {
    for (const variant of chosen) rows.push(await observe(id, variant, layout, batch));
  }
  const totals = { mismatch: score(rows, 'mismatch') };
  if (layout !== 'modules') totals.rejected = score(rows, 'rejected');
  return {
    version: 1, experimental: true, layout, group, count: selected.length,
    identity: identity(), totals, rows,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length < 2 || args.length > 3) {
    throw new Error('Expected public|modules|local pilot|reserved [virune|structural|brand|witness]');
  }
  process.stdout.write(JSON.stringify(await measure(...args)) + '\n');
}
