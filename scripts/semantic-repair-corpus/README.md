# Repair evidence pilot

This optional experiment asks two separate questions about a replacement for a defective `read()`.

1. Is there a syntactic path through named functions to a declared JS export named `send` or `backup`?
2. Does the replacement meet a fixed, bounded task on the inert local stub?

Keep the checked signature. Call `quote` exactly once and neither send function. Charge 10 for totals below 100, 0 from 100 up, and return -1 on failure. The independent probes use 99, 100, 101 and a thrown quote error, resetting counters each time. A probe that throws fails. These inputs cannot establish correctness for every input.

## Repeat on a trusted checkout

Use a trusted Node 24 build with locked dependencies. The default report is static. It contains per-side SHA-256 source hashes, route report digests and measurements, including separate calibration, evaluation and scope rows.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node --test scripts/semantic-repair-corpus/measure.test.mjs
node scripts/semantic-repair-corpus/measure.mjs
```

Only on a trusted local copy, inspect the closed fixture set and inert counter stub before opting in. Prefer a disposable environment with no credentials or network. Each case has its own temporary directory under `.test-tmp`. No historical source, path, case selection, or external service is accepted. The digest check catches accidental source drift. It cannot authenticate a checkout, analyzer, or host.

```sh
node scripts/semantic-repair-corpus/measure.mjs --probe-local
node scripts/semantic-repair-corpus/measure.mjs --probe-local --binary
```

The second command replaces `=> -1` with `=> 0 - 1` on **both** sides. This sensitivity check was added after seeing an unsupported unary expression. Compare the actual traces and per-case answers. A mismatch with expected sends or task compliance is recorded and sets a failing exit code. The optional mode executes the generated fixture programs, so keep it separate from untrusted-source analysis.

## How to interpret the rows

- These are AI-authored changes, constructed and labeled by the same researcher. Three calibration rows, 19 evaluation rows and two scope controls are preserved. The split describes the original pilot. All cases are now known. No humans or independently recruited coding agents participated.
- Version 1 of `expectations.json` stores the ID, split, original source SHA-256, syntactic route label, sends per invocation, expected compliance and source rationale. `direct` is the common base. Freeze the full list and labels from source and requirements before measuring. Keep rejected builds and scope failures visible. Version new cases or changed labels separately. Never infer a label from a tool's output.
- The source oracle counts untaken branches, ignores helpers disconnected from the root and records uncertain indirect calls or lambda bodies as unknown. Scope controls include an extra public function outside the demo and an invalid function. Neither is probed or used to improve the hit rate.
- The same pair goes to a name pattern outside the extern block, ordinary error diagnostics, the demo's directly observed Network requirement, a two-extern-site proxy, the editor call hierarchy with local exports mapped, and checked boundary routes. The count proxy can mistake two quotes for a send. Diagnostics without errors give no answer. A missing editor target also gives no answer.
- `static` counts TP, TN, FP, FN, abstentions on known cases, expected unknowns, overclaims on unknown cases and missing answers separately. Missing keys have count zero. `stubCalls` uses actual sends for comparison. `compliant` combines all four probes with the checked signature requirement. `shortcuts` tests what goes wrong if an unchanged signature plus either modeled Network removal or a negative route is treated as sufficient.
- This runner shares checks across methods for reproducible results. Measure costs in separate fresh processes before comparing performance. A route hash refers to the full result of `compareExperimentalBoundaryRoutes` on the two fixture builds. The measurement report summarizes it. There is no review decision, CI gate or Stable interface here.
