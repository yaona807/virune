import assert from 'node:assert/strict';
import test from 'node:test';
import { digest, ids, materialize, variants } from './sources.mjs';
import { observe } from './observe.mjs';
import { measure, classify } from './measure.mjs';
import expectations from './expectations.json' with { type: 'json' };

test('both source registries reproduce the inputs frozen before each experiment', () => {
  const frozen = {
    public: '9dc1180f34b2b8229e0f34002d5a29b045235b65153b252db2e53a266f5000aa',
    local: '8b15a3b01028701ae922f3e0eea112e3d0278c5f80775eca20749b7e7782fee1',
  };
  assert.equal(ids.length, 44);
  for (const [layout, expected] of Object.entries(frozen)) {
    const pairs = ids.map(id => ({
      id, variants: Object.fromEntries(variants.map(v => [v, digest(JSON.stringify(materialize(id, v, layout)))])),
    }));
    assert.equal(digest(JSON.stringify(pairs, null, 2) + '\n'), expected);
  }
  for (const id of ids) {
    assert.deepEqual(materialize(id, 'virune', 'public'), materialize(id, 'virune', 'modules'));
  }
  assert.equal(expectations.filter(r => r.group === 'calibration').length, 4);
  assert.ok(expectations.every(r => r.reason && (r.group === 'calibration') === r.id.startsWith('P')));
});

test('refusal on a known positive, invalid producer and unpaired control stay distinct', async () => {
  assert.equal(classify('yes', 'no'), 'FN');
  assert.equal(classify('yes', 'unknown'), 'noAnswerOn-yes');
  assert.equal(classify('no', 'unavailable'), 'noAnswerOn-no');
  assert.equal(classify('unavailable', 'yes'), 'unavailableAs-yes');
  assert.equal(classify('unpaired', 'unpaired'), 'unpairedAs-unpaired');
  assert.throws(() => classify('no', undefined));
  await assert.rejects(measure('modules', 'pilot', 'brand'));
  await assert.rejects(measure('other', 'reserved'));
  await assert.rejects(measure('local', 'other'));
});

test('the public and direct module scopes keep their own failures and source sets', async () => {
  const original = await observe('P1', 'virune', 'public');
  assert.ok(original.producers.base.diagnostics.some(d => d.code === 'L4011'));
  assert.ok(Object.values(original.observations).every(answer => answer === 'unavailable'));
  const report = await measure('modules', 'pilot');
  assert.equal(report.count, 4);
  assert.equal(report.totals.rejected, undefined);
  const row = report.rows.find(r => r.id === 'P1');
  assert.ok(!row.producers.base.reads.some(([name]) => name === 'src/main.virune' || name === 'src/client.virune'));
  assert.equal(row.observations.displayJoin, 'no');
  assert.equal(row.observations.originJoin, 'yes');
  assert.equal(row.observations.assignment, 'unknown');
  assert.equal(row.producers.head.assignment, 'different-arenas');
  assert.equal(row.client, undefined);
  const missing = await observe('S30', 'virune', 'modules');
  assert.equal(missing.observations.assignment, 'unpaired');
  assert.equal(missing.producers.head.assignment, 'unpaired');
  assert.deepEqual(report.totals.mismatch['virune.originJoin'], { TP: 2, TN: 1, 'noAnswerOn-no': 1 });
});

test('changes at the two endpoints and mismatch between them answer different questions', async () => {
  const report = await measure('local', 'reserved', 'virune');
  const find = id => report.rows.find(r => r.id === id);
  assert.equal(report.count, 40);
  const pair = find('S02');
  assert.equal(pair.observations.suppliedDelta, 'yes');
  assert.equal(pair.observations.receivedDelta, 'yes');
  assert.equal(pair.observations.originJoin, 'no');
  assert.equal(pair.observations.client, 'no');
  assert.equal(find('S01').observations.receivedDelta, 'no');
  assert.equal(find('S01').observations.originJoin, 'yes');
  assert.equal(find('S30').observations.originJoin, 'unpaired');
  assert.equal(find('S31').observations.client, 'unavailable');
  assert.equal(find('S39').observations.originJoin, 'no');
  assert.equal(find('S39').observations.assignment, 'yes');
  assert.equal(find('S39').observations.client, 'yes');
  assert.equal(find('S28').observations.client, 'no');
  assert.deepEqual(report.totals.mismatch['virune.originJoin'],
    { TP: 21, TN: 17, 'unpairedAs-unpaired': 1, 'unavailableAs-unavailable': 1 });
  assert.deepEqual(report.totals.rejected['virune.originJoin'],
    { TP: 21, TN: 13, FN: 4, 'noAnswerOn-yes': 1, 'unavailableAs-unavailable': 1 });
  assert.deepEqual(await observe('S02', 'virune', 'local'), pair);
});

test('the phantom marker needs its type argument in the structural encoding', async () => {
  const answers = [];
  for (const variant of variants) {
    const row = await observe('P3', variant, 'local');
    assert.equal(row.producers.base.valid, true);
    assert.equal(row.client.base.valid, true);
    answers.push([row.observations.assignment, row.observations.client]);
  }
  assert.deepEqual(answers, [['yes', 'yes'], ['no', 'no'], ['no', 'no'], ['yes', 'yes']]);
});

test('argument compatibility misses a required extra parameter on an otherwise valid receiver', async () => {
  for (const [variant, layout] of [['virune', 'local'], ['structural', 'public']]) {
    const row = await observe('P4', variant, layout);
    assert.equal(row.observations.assignment, 'no');
    assert.equal(row.observations.client, 'yes');
    assert.equal(row.client.head.valid, false);
    assert.ok(!row.producers.head.reads.some(([name]) => name.startsWith('src/client.')));
  }
});

test('the tsc batch keeps valid, invalid and unpaired cases separate', async () => {
  const report = await measure('local', 'reserved', 'witness');
  const find = id => report.rows.find(r => r.id === id);
  assert.equal(report.count, 40);
  assert.deepEqual(find('S01'), await observe('S01', 'witness', 'local'));
  assert.equal(find('S01').observations.assignment, 'yes');
  assert.equal(find('S26').observations.assignment, 'no');
  assert.equal(find('S26').observations.client, 'yes');
  assert.equal(find('S30').producers.head.assignment, 'unpaired');
  assert.equal(find('S31').observations.assignment, 'unavailable');
  assert.equal(find('S31').producers.head.declarations, undefined);
  assert.deepEqual(report.totals.rejected['witness.client'], { TP: 26, TN: 13, 'unavailableAs-unavailable': 1 });
  for (const row of report.rows) {
    for (const side of ['base', 'head']) {
      assert.ok(row.producers[side].reads.every(([path]) => /^(src|tslib)\//u.test(path)));
      assert.ok(row.producers[side].reads.some(([path]) => path === 'tslib/lib.es5.d.ts'));
      assert.ok(!row.client[side].reads.some(([path]) => path === 'src/assignment.ts'));
    }
  }
});
