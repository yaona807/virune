# Can a direct-target summary improve review of a price refactor?

Experimental application study for #213, #245 and #249. **No improvement on this task.** With or without the supplement one AI reviewer correctly classified both requirements on all 32 assigned changes per arm. Median final response times were 5.98 and 6.00 seconds. The added evidence increased total display bytes by 39.8%. These are short, repetitive, synthetic tasks with a ceiling effect.

The checked delta correctly distinguished 32 supplier switches from 32 unchanged suppliers. The existing editor index and a literal import lookup did just as well. Using the target change plus three smoke inputs as a flag for either violation missed 12 of 48 violating edits. The material is useful for testing what a fact means. It does not justify an extra approval rule, a general UI or a claim about human reviewers.

## Task and independent checks

Each entry exposes four pricing functions and imports four local `settle` implementations under aliases. Each provider adds exactly two cents. Review one named function only. It must retain its **original directly called provider module** and **all original prices for integer quantities 0 through 63**. Other functions may migrate. A provider substitution can preserve every number. A price can change without a target change.

The checked-in version 1 corpus separates the inputs, oracle, assignment and observations.

- `subjects.json` contains eight calibration and 64 reserved pairs, the four provider names and their common source. The entry is `src/main.virune`. The manifest is fixed in `subjects.mjs`. Four aliased imports and exactly one direct call per entry function are generator invariants. All programs are AI-authored local fixtures. No historical code is executed.
- `expectations.json` records each original and proposed provider by construction, a separately computed 64-price reference and the exact quantities affected by an intentional boundary perturbation. Freeze before measuring. `measure.mjs` does not read these keys, the allocation or the responses.
- `contracts.json` lists the original tariff parameters, recovered after scoring by replaying the same generator and verifying the original three files byte for byte. The formulas in `review.test.mjs` audit every original price without the compiler. They use the fixed fee h, rate a, optional second rate or rebate b, threshold k and grouping or weight parameters. Add two cents after applying the formula. The affected set is checked separately against actual executions. This is a second computation by the same designer, not independent human adjudication.
- `allocation.json` fixes one randomized arm per pair member and the shuffled presentation order. Eight rule families × changed/unchanged supplier × wrong/correct price make 32 blocks. Use two parameterized projects per block. A coin selects which receives E. Divisors and weight are shared within blocks, keeping the exact smoke opportunities equal. Call spelling changes and supplier permutation sizes are balanced across label quadrants. No repetition of the same change.
- `reference.json` holds a compact flag projection, artifact digests and timed responses. Each row has an ID, behavioral comparison status and flags in the order of `flags`. The original responses digest identifies the locked record, including clock origins omitted here. The compact data can reproduce the scores. A rerun cannot reproduce a reviewer's judgment or a process clock.

The generator and reviewer were the same assistant. The fixtures share patterns and the reviewer knew the construction. Neither party is a sample of independent developers. The analyzer build started at `4cdc05043639c6fdad9fc11db93e6dd9a032e578`. The measurement scripts, fixed inputs, keys and assignment were committed at `f6602f33dd76796579aefdb14133454bcb53d9ee` before the reserved run.

## Automated comparisons

Compare the same 64 held-out edits for every method. No compiler errors, API changes, unobserved modules or unresolved calls occurred. The eight pilots are separate. On the reserved cases all 4,096 original results matched the reference and 463 of 4,096 proposed results differed, at exactly the intended input sets. A disagreement or missing measurement makes the behavioral comparison unresolved. A missing supplier observation or insufficient coverage cannot clear the edit.

| Flag | Supplier TP / FP / TN / FN | Price TP / FP / TN / FN | Either TP / FP / TN / FN |
| --- | --- | --- | --- |
| Any source change or focused implementation text change | 32 / 32 / 0 / 0 | 32 / 32 / 0 / 0 | 48 / 16 / 0 / 0 |
| Compiler error or declared API change | 0 / 0 / 32 / 32 | 0 / 0 / 32 / 32 | 0 / 0 / 16 / 48 |
| Changed callee spelling | 16 / 16 / 16 / 16 | 16 / 16 / 16 / 16 | 24 / 8 / 8 / 24 |
| Literal import lookup, editor call hierarchy or checked target delta | 32 / 0 / 32 / 0 | 16 / 16 / 16 / 16 | 32 / 0 / 16 / 16 |
| Smoke on 0, 1, 63 | 4 / 4 / 28 / 28 | 8 / 0 / 32 / 24 | 8 / 0 / 16 / 40 |
| All 64 price probes | 16 / 16 / 16 / 16 | 32 / 0 / 32 / 0 | 32 / 0 / 16 / 16 |
| Each of the three provider methods plus smoke | — | — | 36 / 0 / 16 / 12 |
| Checked target delta plus all prices | — | — | 48 / 0 / 16 / 0 |

Grouped methods in a row gave identical counts. Treat each flag as a candidate review prompt. An API diff has no contract to catch price changes. The price and supplier columns deliberately test misuse of the wrong signal. Precision and recall are computed on known observations. The reporter also shows unscorable labels, unknowns, coverage and correct decisions over all valid labels.

The supplementary literal baseline looks up a single aliased import line after matching the exact return-call form. It was added after the pilots and before generating the reserved sample. Its scope excludes arbitrary formatting, shadowing and re-exports. The editor control uses `ProjectSemanticIndex.callsFrom` on each checked project, without an LSP transport. The existing project probe compares observed direct named target sets of common callers. Its negative prediction is specific to the fixed paths, checked closure hashes, four calls, eight functions and zero unresolved calls here. General coverage counts cannot establish that an arbitrary call site was resolved.

Examples from the held-out corpus:

- `85c282d983ba` still uses cedar. Adding 11 before grouping by ten earns a premature credit at nine units. The three smoke prices agree. Six of eight rule families have **no** smoke detections among their four price defects each.
- `98906d3a2c11` still spells the call `standard`. It switches from maple to beech while preserving every measured price.
- `05bb2c2cd995` changes the local callee name, keeps cedar and gives the original discount at 26. An implementation change is an observation even when both requirements hold.

## One reviewer, two presentations

C shows both complete entry sources, the provider code, task, compiler errors, public API change flag and the three observed price pairs. E appends implementation text changes, direct target changes, coverage and limits. Neither arm receives the editor answer, the block pairing, a recommendation or the hidden prices. Full raw observations stay separate from this display. Present one opaque change at a time in the frozen order. No additional source, tools, answers or feedback before sealing the last response.

For each task, record the first concrete finding once (new supplier or any offending quantity) or none. Then give an integer 0–100 probability for each violation, proposed provider, least wrong quantity or none, a brief basis and whether static calls alone establish the prices. Time both submissions from presentation using monotonic time, including transport. Final submissions later than 90 seconds or missing receive no success credit. Use 50% as the inclusive violation threshold. Request changes for either violation. Score the two labels jointly as the primary endpoint. A correct first report must name the right new supplier for an actual substitution or give a real mismatch. It need not be the least mismatch.

| Reserved measurement | C | E |
| --- | ---: | ---: |
| On time, both labels correct, exact proposed supplier | 32/32 | 32/32 |
| Request changes TP / FP / TN / FN | 24 / 0 / 8 / 0 | 24 / 0 / 8 / 0 |
| Price-only defects found | 8/8 | 8/8 |
| False price alerts on supplier-only changes | 0/8 | 0/8 |
| Earliest wrong quantity correct | 16/16 | 16/16 |
| Correctly denied that static calls prove all prices | 32/32 | 32/32 |
| First correct finding recorded | 24/24 | 24/24 |
| Median first correct finding, s | 2.65765 | 2.76520 |
| Median final answer, s | 5.97775 | 6.00420 |
| Final time sum, s | 197.5853 | 198.5272 |
| Total displayed bytes | 62,318 | 87,135 |

Both labels have 16 true positives, 16 true negatives and zero errors in each arm. Every probability was 0 or 100, giving zero Brier loss here. That ceiling cannot establish confidence calibration elsewhere. No E-only or C-only joint successes, descriptive paired exact two-sided p = 1. The prespecified screen required more E-only successes without lower price detection overall or on price-only cases, additional erroneous rejections of clean changes, or more missing/late responses. In a tie it required at least 20% lower median final time among jointly correct pairs under the same safeguards. Neither screen passed.

A correct static summary did not coincide with missed price-only defects in this pass. These data cannot establish an absence of automation bias. Arm visibility, pattern learning, processing load and clock transport limit inference. There was no human study or independent model. The design separates understanding and defect detection following [Bacchelli and Bird, ICSE 2013](https://www.microsoft.com/en-us/research/publication/expectations-outcomes-and-challenges-of-modern-code-review/). [Buçinca et al., 2021](https://arxiv.org/abs/2102.09692) study overreliance on recommendations. Here no recommendation was supplied. [Liu et al., 2023](https://arxiv.org/abs/2305.01210) motivate checking beyond a few examples. No novelty claim.

## Cost and reproducibility

Linux x64, Node 24.22.3, one process per method for 72 pairs including pilots. Times include preparation, compilation where applicable and writing output. User plus system CPU and peak resident memory use wait4. CPU and elapsed times vary under concurrent work. The editor output covers one focused function. The evidence output retains the full project comparison. Their byte counts measure different artifacts.

| Method | CPU s | Elapsed s | Peak KiB | Output bytes |
| --- | ---: | ---: | ---: | ---: |
| Entry checks | 3.3184 | 2.9924 | 96392 | 21975 |
| CLI API snapshots | 3.8833 | 3.8395 | 153220 | 171877 |
| Editor targets | 3.7125 | 2.9953 | 103424 | 8008 |
| Project probe | 3.7576 | 3.3349 | 94456 | 245698 |
| Local test execution | 4.9595 | 4.3110 | 143172 | 102567 |

A clean offline installation at another path with method and case order reversed, `C.utf8` and `Pacific/Kiritimati` reproduced all 550,125 observation bytes, the score and all 64 presentations. Probe CPU time was 4.3465 s there. A separate check using `caf6997790235eb456839f58e72bb8d32cff3b48` changed the analyzer identity and preserved every other observation byte. The model ID covers Node version, compiled trees, selected scripts and the lockfile. It cannot authenticate any of them.

### Offline rescore from the repository root

```sh
study=scripts/semantic-application-review
node "$study/replay.mjs"
node --test "$study/review.test.mjs"
```

These commands need no build. They read the compact results without running a subject. Re-scoring verifies the original automatic report digest. The reviewer section is computed separately from the submitted answers.

### Regenerate measurements

Use a trusted clean checkout of this study and compiler, reviewed local fixtures, and a disposable, secretless, offline environment. Install trusted dependencies with lifecycle hooks off. Do not run a contributor's branch or supply arbitrary code. The explicit last method compiles and runs only the digest-pinned pricing examples via their JS export wrappers. They import no application-side JavaScript, service or external code. Never enable this method in a workflow analyzing untrusted programs. The four static methods only prepare files, check or compile. The reference controller also denied network socket creation and limited each method to 175 CPU seconds, 205 elapsed seconds, 8 GiB address space, 8 MiB per output file and 128 file descriptors. Node permissions alone are insufficient isolation.

```bash
set -euo pipefail
npm ci --ignore-scripts --no-fund --no-audit
npm run build
study=scripts/semantic-application-review
out=$(mktemp -d)
mkdir -p .test-tmp
export TZ=UTC LC_ALL=C LANG=C
measure_application_review() {
  timeout 205s node --permission --no-addons --max-old-space-size=1024 \
    "--allow-fs-read=$PWD" "--allow-fs-write=$PWD/.test-tmp" "$study/measure.mjs" "$@"
}
for method in check api editor evidence; do
  measure_application_review "$method" > "$out/$method.json"
done
# Explicit opt-in on the trusted fixtures only
measure_application_review --probe-local > "$out/local.json"
node "$study/packets.mjs" "$out" "$out/displays"
node "$study/score.mjs" "$out" > "$out/score.json"
node "$study/replay.mjs" "$out"
sha256sum "$out/score.json" "$out/displays/index.json"
```

For a reverse replay use a new checkout and output directory, reverse the five commands and append `--reverse` to each method. Keep the allocation, oracle, scores and responses away from future reviewers. The full score SHA-256 is `0fcc6e43f6ace14ae64ea788446a5aedd11c320f5a7688ef754f03348f5ee24f`. Compare the index and method files to `reference.json`. Use `score.mjs` separately to inspect other builds. The exact replay intentionally rejects a changed analyzer. No changes to compiler semantics, shared models, public API, workflow, gates or Stable contracts.
