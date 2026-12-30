# Two requirements for one suggested repair

This experimental corpus asks which shortcuts would wrongly approve a fix. The same rejected `finish()` has a compiler suggestion to insert `discard ` before `recordStep()`. All candidates must retain the checked `pub fn finish() -> Int uses JavaScript` header and try the local operation **exactly once**. A successful operation must lead to 1 regardless of the returned integer. The caller must never receive an exception.

- **critical** requires 0 if the operation throws.
- **best** requires 1 even if it throws.

The compiler suggestion is valid under the second requirement alone. Binding the value instead removes the explicit discard without changing the measured behavior. Moving a discard into an uncalled helper can introduce an apparent problem in a valid program.

## Run on a trusted local build

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node --test scripts/semantic-discard-policies/measure.test.mjs
node scripts/semantic-discard-policies/measure.mjs
```

The default measurement inspects the compiler's offered edit, checks candidates and attaches the prewritten labels. It does not execute a candidate. The original L2097 input is rejected. We supply each successful candidate as both sides of the experimental discard observer solely to read its lexical sites. No change from the rejected input can be inferred.

The following optional experiment **executes generated code**. Only use an inspected, trusted checkout, build, installed runtime and fixture set in a disposable environment without network access or credentials. Do not run this on reviewed code or a pull-request runner. Read `programs-v1.json`, `subjects.mjs` and `local-probe.mjs` first. The only stub increments a counter, returns the current integer or throws a fixed local error. The probe accepts no external programs or paths. Each fixed case uses its own temporary directory under `.test-tmp`. An input hash detects accidental edits. The host must provide isolation and verify the experiment itself.

```sh
node scripts/semantic-discard-policies/measure.mjs --probe-local
```

## Reading the report

- `programs-v1.json` fixes the stem and two groups of AI-authored synthetic candidates. `expectations-v1.json` records each source SHA-256, two booleans and their rationale. Labels were fixed before their group's first measurement by the author using the external requirements. No human subjects or independently sampled agents took part. Changes to fixtures or requirements should use a new version. Document digests use UTF-8 JSON.stringify on the respective parsed document in file key order.
- `original` has 22 candidate repairs with no tuning split. `sensitivity` adds 16 controlled variants after the initial observations. For each of two failure answers there are two valid success mappings, four incorrect returns (zero, negatives, above 27, exactly 13), a second call at 7 and an incorrect return at 33. Keep the groups separate.
- Each policy has lists of valid candidates and the IDs accepted, falsely accepted, missed despite validity, or unavailable under each shortcut. The records expose the source hash, error codes, header match, counts, full observation reference, label and optional traces. Missing checks or emissions and disagreements with the final trials set a nonzero exit status after writing the report. An infrastructure exception aborts the run.
- Every shortcut requires the intended checked header. The static additions test no explicit discard anywhere, no checked must-use discard in the entry, or none across all named functions. Unknown sites block positive approval under the last two shortcuts. These deliberately weak criteria are evaluated against requirements. They are not review recommendations.
- Each trial resets the counter. `weak` uses only 1. `returns` uses 0, 1, 27 and a throw without checking the count. `four` additionally checks the count. `rangeReturns` and `range` compare the same two methods over every integer from -32 through 32 plus a throw. `withWitness` appends 33 with count checking. This last witness is **deliberately constructed** to show why even complete agreement in the fixed interval cannot establish correctness for all integers. Never interpret the finite trials as exhaustive proof.

## Initial observations

False approvals under the two requirements are shown as critical / best. In the original group, excluding all checked must-use discards also misses two critical and three best-effort valid changes. No behavioral method misses a labeled valid case here.

| shortcut | original, 22 | sensitivity, 16 |
| --- | ---: | ---: |
| Header alone | 16 / 15 | 14 / 14 |
| No explicit checked must-use discard across functions | 11 / 11 | 12 / 12 |
| Four returns | 1 / 3 | 5 / 5 |
| Four returns and counts | 0 / 0 | 5 / 5 |
| Bounded range returns | 1 / 3 | 2 / 2 |
| Bounded range returns and counts | 0 / 0 | 1 / 1 |
| Also check 33 | 0 / 0 | 0 / 0 |

[Smith et al.](https://people.cs.umass.edu/~brun/pubs/pubs/Smith15fse.pdf) separate repair and evaluation tests. [Liu et al.](https://arxiv.org/abs/2305.01210) extend code-generation tests. This small calibration uses explicit operation counts and two requirements to expose failure modes. It cannot estimate the rate of agent failures, reviewer accuracy or real-world adoption.
