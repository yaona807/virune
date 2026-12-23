import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const workflowPath = new URL('../.github/workflows/selfhost-promotion-observation.yml', import.meta.url);
const source = await readFile(workflowPath, 'utf8');

function jobBlock(jobId, nextJobId) {
	const marker = `\n  ${jobId}:\n`;
	const start = source.indexOf(marker);
	assert.notEqual(start, -1, `workflow job ${jobId} must exist`);
	const nextMarker = `\n  ${nextJobId}:\n`;
	const end = source.indexOf(nextMarker, start + marker.length);
	assert.notEqual(end, -1, `workflow job ${nextJobId} must follow ${jobId}`);
	return source.slice(start, end);
}

test('formal observation workflow has one daily schedule plus diagnostic manual dispatch only', () => {
	assert.match(source, /^name: Self-host promotion observation$/mu);
	const triggerStart = source.indexOf('on:\n');
	const permissionsStart = source.indexOf('\npermissions:');
	assert.notEqual(triggerStart, -1, 'workflow trigger block must exist');
	assert.ok(permissionsStart > triggerStart, 'workflow permissions must follow the trigger block');
	assert.equal(
		source.slice(triggerStart, permissionsStart),
		"on:\n  schedule:\n    - cron: '47 18 * * *'\n  workflow_dispatch:\n",
		'formal observation clock must contain exactly one daily schedule and diagnostic manual dispatch',
	);
});

test('each logical observation run has an independent non-cancelling concurrency group', () => {
	assert.match(source, /group: selfhost-promotion-observation-\$\{\{ github\.run_id \}\}/u);
	assert.doesNotMatch(source, /group: selfhost-promotion-observation-formal/u);
	assert.match(source, /cancel-in-progress: false/u);
});

test('fixed artifact keeps its evidence members and only adds a witness from this invocation', () => {
	const fixed = jobBlock('fixed-seed', 'baseline');
	assert.equal(fixed.match(/node scripts\/run-selfhost-fixed-seed-bootstrap\.mjs/gu)?.length, 1);
	assert.match(fixed, /--diagnostic-stage3-witness=/u);
	assert.match(fixed, /- name: Execute Legacy rollback smoke\n\s+run: node scripts\/run-selfhost-rollback-smoke\.mjs/u);
	assert.doesNotMatch(fixed, /continue-on-error:/u);
	assert.match(fixed, /name: selfhost-promotion-fixed-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/u);
	const uploadPath = fixed.split('          path: |\n')[1].split('\n          if-no-files-found:')[0];
	const entries = uploadPath.split('\n').map(entry => entry.trim());
	assert.deepEqual(entries, [
		'.cache/selfhost-promotion-observation/fixed/seed-verify.json',
		'.cache/selfhost-promotion-observation/fixed/fixed-seed-bootstrap.json',
		'.cache/selfhost-promotion-observation/fixed/fixed-seed-bootstrap.progress.json',
		'.cache/selfhost-promotion-observation/fixed/legacy-rollback.json',
		'${{ steps.fixed-bootstrap.outputs.witness }}',
	]);
});

test('fixed bootstrap publishes only a complete witness into a fresh literal destination', { skip: process.platform !== 'linux' }, async t => {
	const root = await mkdtemp(join(tmpdir(), 'virune-fixed-witness-workflow-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const run = jobBlock('fixed-seed', 'baseline').match(/        id: fixed-bootstrap\n        run: \|\n([\s\S]+?)\n      - name: Execute Legacy rollback smoke/u)?.[1];
	assert.ok(run, 'fixed bootstrap Bash step must be present');
	const stub = [
		'node() {',
		'  local report="$2" witness="$3"',
		'  report="${report#--output=}"',
		'  witness="${witness#--diagnostic-stage3-witness=}"',
		'  printf "ordinary report\\n" > "$report"',
		'  printf "ordinary progress\\n" > "${report%.json}.progress.json"',
		'  printf "separate witness\\n" > "$witness"',
		'  if [[ "$WITNESS_CASE" != "unready" ]]; then mkdir -- "$witness.ready"; fi',
		'  if [[ "$WITNESS_CASE" == "bootstrap-failure" ]]; then return 7; fi',
		'}',
	].join('\n');
	for (const name of ['complete', 'unready', 'old-file', 'old-directory', 'old-symlink', 'bootstrap-failure']) {
		const cwd = join(root, name);
		const fixed = join(cwd, '.cache/selfhost-promotion-observation/fixed');
		const witness = join(fixed, 'stage3-witness.json');
		const output = join(cwd, 'github-output');
		await mkdir(fixed, { recursive: true });
		await writeFile(output, '');
		if (name === 'old-file') await writeFile(witness, 'previous attempt');
		if (name === 'old-directory') await mkdir(witness);
		if (name === 'old-symlink') {
			await mkdir(join(cwd, 'other'));
			await symlink(join(cwd, 'other'), witness, 'dir');
		}
		const result = spawnSync('bash', ['-e', '-c', stub + '\n' + run], {
			cwd, env: { ...process.env, GITHUB_OUTPUT: output, WITNESS_CASE: name }, encoding: 'utf8',
		});
		assert.equal(result.status, name === 'bootstrap-failure' ? 7 : 0, name + ': ' + result.stderr);
		assert.equal(await readFile(join(fixed, 'fixed-seed-bootstrap.json'), 'utf8'), 'ordinary report\n', name);
		assert.equal(await readFile(join(fixed, 'fixed-seed-bootstrap.progress.json'), 'utf8'), 'ordinary progress\n', name);
		const outputBytes = await readFile(output, 'utf8');
		if (name === 'complete') {
			assert.equal(outputBytes, 'witness=.cache/selfhost-promotion-observation/fixed/stage3-witness.json\n');
			assert.equal(await readFile(witness, 'utf8'), 'separate witness\n');
		} else {
			assert.equal(outputBytes, '', name + ' must not package a witness');
		}
		if (name === 'old-file') assert.equal(await readFile(witness, 'utf8'), 'previous attempt');
		if (name === 'old-directory' || name === 'old-symlink') {
			await assert.rejects(() => readFile(join(witness, 'stage3-witness.json')), { code: 'ENOENT' });
		}
	}
});

test('baseline and perturbed clean bootstrap execute in independent jobs', () => {
	assert.match(source, /\n  baseline:\n/u);
	assert.match(source, /--environment-profile=baseline/u);
	assert.match(source, /\n  perturbed:\n/u);
	assert.match(source, /--environment-profile=perturbed/u);
	assert.match(source, /needs: \[baseline, perturbed\]/u);
});

test('workflow keeps only read permissions and every checkout pins the exact execution commit without credentials', () => {
	assert.match(source, /permissions:\n  contents: read/u);
	assert.doesNotMatch(source, /contents: write/u);
	assert.doesNotMatch(source, /actions: write/u);
	const checkoutUses = source.match(/      - uses: actions\/checkout@/gu) ?? [];
	const exactCheckoutBlocks = source.match(/      - uses: actions\/checkout@[^\n]+\n        with:\n          ref: \$\{\{ github\.sha \}\}\n          persist-credentials: false/gu) ?? [];
	assert.ok(checkoutUses.length > 0, 'workflow must contain at least one checkout');
	assert.equal(exactCheckoutBlocks.length, checkoutUses.length, 'every checkout must pin github.sha and disable persisted credentials');
});

test('every Promotion Observation artifact reference is isolated by run ID and rerun attempt', () => {
	const names = [...source.matchAll(/^\s+name: (selfhost-promotion-[^\n]+)$/gmu)].map(match => match[1]);
	assert.ok(names.length > 0, 'workflow must contain Promotion Observation artifact names');
	for (const name of names) {
		assert.match(name, /\$\{\{ github\.run_id \}\}/u, `${name} must include github.run_id`);
		assert.match(name, /\$\{\{ github\.run_attempt \}\}/u, `${name} must include github.run_attempt`);
	}
});

test('browser quality evidence installs and exercises the same three managed engines as formal browser conformance', () => {
	assert.match(source, /npx playwright install --with-deps chromium firefox webkit/u);
	assert.match(source, /node scripts\/run-selfhost-promotion-quality\.mjs/u);
});

test('known quality or performance failure can still assemble a product-failed observation', () => {
	assert.match(source, /\(needs\.quality\.result == 'success' \|\| needs\.quality\.result == 'failure'\)/u);
	assert.match(source, /\(needs\.performance\.result == 'success' \|\| needs\.performance\.result == 'failure'\)/u);
	assert.match(source, /assemble-selfhost-promotion-observation\.mjs/u);
});

test('failed quality and performance jobs retain their canonical evidence artifacts for assembly', () => {
	const quality = jobBlock('quality', 'performance');
	assert.match(quality, /- name: Upload quality evidence\n\s+if: always\(\)\n/u);
	assert.match(quality, /name: selfhost-promotion-quality-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/u);
	assert.match(quality, /if-no-files-found: error/u);

	const performance = jobBlock('performance', 'subject');
	assert.match(performance, /- name: Upload performance evidence\n\s+if: always\(\)\n/u);
	assert.match(performance, /name: selfhost-promotion-performance-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/u);
	assert.match(performance, /if-no-files-found: error/u);
});

test('assembler receives canonical workflow ref and fork metadata for trusted-source classification', () => {
	assert.match(source, /SOURCE_WORKFLOW_REF: \$\{\{ github\.workflow_ref \}\}/u);
	assert.match(source, /SOURCE_FORK: \$\{\{ github\.event\.repository\.fork \}\}/u);
	assert.match(source, /--source-workflow-ref="\$SOURCE_WORKFLOW_REF"/u);
	assert.match(source, /--source-fork="\$SOURCE_FORK"/u);
	assert.doesNotMatch(source, /SOURCE_WORKFLOW: \$\{\{ github\.workflow \}\}/u);
});

test('canonical observation artifact matches the Promotion History collector contract exactly', () => {
	assert.match(source, /name: selfhost-promotion-observation-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/u);
	assert.match(source, /path: \.cache\/selfhost-promotion-observation\/observation\.json/u);
	assert.match(source, /if-no-files-found: error/u);
});

test('product identity is derived from built artifacts and release-core evidence before assembly', () => {
	assert.match(source, /npm run build/u);
	assert.match(source, /create-selfhost-promotion-subject\.mjs/u);
	assert.match(source, /selfhost-promotion-release-core-/u);
	assert.match(source, /selfhost-promotion-subject-/u);
});
