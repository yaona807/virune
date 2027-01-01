# Can a checked call change help select one co-edit to verify?

Experimental historical study for #213, #245 and #249. **Reject this ranking for this task.** Adding a point for the checked change found zero extra failing omissions, increased false flags on comparable inputs and lost two rankings. The decision concerns this use of the facts in review. It does not assess their validity.

## What one observation means

Start with a PR whose old and proposed entry points both pass. Restore one changed production file to its old contents or absence, leaving all other proposed inputs in place. Would the ordinary Virune entry check now produce an error? This measures conditional necessity for one compiler check. A failure here describes an artificial omission. The PR itself passed. A passing check can lose the very feature being added.

Use one cold `buildProject(root, { write: false, host })` check per intervention with a read-only in-memory source map. Never emit to disk, run generated code or load a historical compiler. Keep diagnostics and reached paths separately. Broken endpoints, internal errors, a missing project or unavailable analysis earn no detection credit. A missing imported file diagnosed by the compiler is a valid failure. The measured compiler serves as the oracle on a **different input**. The predictions never see the result of that check. The oracle inherits compiler limitations and cannot verify behavior.

The intervention is related to [Zeller and Hildebrandt, TSE 2002](https://www.st.cs.uni-saarland.de/publications/files/zeller-tse-2002.pdf). We distinguish passes, failures and unresolved cases, without minimizing failure sets or claiming novelty. This task differs from retrieval of historical comment locations in #1133.

## Subjects and controls fixed before scoring

- `pairs.json` pins the analyzer revision, exclusions, exact GitHub PR base, head and landed commit, project trees, manifests, source hashes and sorted production edits. Use the PR base and head. The configured entry and production source set are in `selfhost/mvp`. Inspect only `virune.json` and regular non-spec `src/*.virune` files. No dependency installs, scripts or checkouts from these commits.
- Screen 271 first-parent history entries up to `54cff5b` touching that source directory, using no renames. Of 123 with at least two edited production paths, 51 had already been screened. Three of those were process pilots (#1059, #1067, #1078). Keep the remaining 72 PRs with 193 paths as the reserved sample. All share a project and often a change pattern. Authorship and AI assistance are unverified.
- All 72 path lists agree across PR, fork and landed comparisons. The project subtree differs between proposed and landed revisions in #228, #232 and #259. The PR base differs from the landed parent in eight cases. Only #223 has a different fork from its PR base and their measured files agree. Never infer identity from path lists.
- The assignment, rules, budgets and screening output were frozen before measuring the reserved omissions. The analyst had already seen similar projects and pilot data. Label and ranking files remain separate until scoring.

| Method | File signal |
| --- | --- |
| D | All changed paths. Sort by added plus deleted lines using [Git numstat](https://git-scm.com/docs/git-diff), Myers, indent heuristic, no renames or text conversion. |
| A | Changed public declaration list in the existing Virune CLI API snapshots over **all supplied production files**. Missing modules without exports use the empty list. |
| I | Changed multiset of parser import declarations including visibility, names, source and kind. |
| L | Either end of a named relative import between two edited files with a changed local identifier token count in the importer. Includes import syntax, shadowing and non-call uses. |
| S | Either end of a checked direct named target added or removed between two edited files in the existing project probe. Only common callers participate. |
| C | A + I + L. |
| E | C + S. |

Use descending score with ties by D then ascending ordinal path. A zero score never proves safety. If a supplied file is absent from either relevant entry closure, S and E are unknown for that file. An added file need only be present at the proposed endpoint. An unavailable component prevents a whole-PR ranking. Keep the file-level unknown count even when other files are scorable. A flag means score at least one.

## Primary result

Select **one file per PR**. Success means the selected omission fails. Require more E-only wins than C-only wins, no worsening of the false-positive rate on matched negatives and no loss of computable rankings. Use an exact two-sided binomial tail on discordances as a descriptive check. Also count file-level flags independently of the one-slot choice.

71 PRs passed both entry checks. #108 introduced the project, leaving six assignments unscorable. Across 187 labeled files, 56 omissions fail in 33 PRs. Uniform selection has 19.67 expected hits over fully labeled PRs. Endpoint errors alone give 0 TP, 0 FP, 131 TN, 56 FN. Precision counts positives among flags and recall counts hits among all actual failing files.

| Method | Ranked / 72 | Hits / 33 possible | TP | FP | TN | FN | Unknown | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D | 71 | 27 | 56 | 131 | 0 | 0 | 0 | 29.9% | 100% |
| A | 71 | 32 | 37 | 16 | 115 | 19 | 0 | 69.8% | 66.1% |
| I | 71 | 17 | 11 | 30 | 101 | 45 | 0 | 26.8% | 19.6% |
| L | 71 | 27 | 49 | 50 | 81 | 7 | 0 | 49.5% | 87.5% |
| S | 69 | 27 | 3 | 9 | 120 | 53 | 2 | 25.0% | 5.4% |
| C | 71 | 19 | 50 | 54 | 77 | 6 | 0 | 48.1% | 89.3% |
| E | 69 | 19 | 50 | 57 | 72 | 6 | 2 | 46.7% | 89.3% |

- On 69 comparable PRs, C and E both find 19 of 32 possible hits. Zero discordances, p = 1. In 27 with both passing and failing files, both find 14. Mean attempts to first failure across the 32 are 1.438 and 1.406. The only ordering change on comparable PRs is below first place in #217.
- On 124 comparable negative files, false flags rise from 52 to 56. Calls to `isMvpScalarType` disappear from individual callers in #831 and #948, flagging both sides in each PR. Either edit can be omitted in isolation and still pass. Reverting only the emitter in #263 gives a non-exhaustive match that both scores miss.
- The official API control leads the one-slot comparison but misses 19 individual failures. It promotes an unreached parser in #110. S and E abstain there and in #133. Among 52 PRs with only modifications, A finds 14/14, D 9/14 and E 10/14. Among 19 with an addition, A and D find 18/19, E 9/19.
- 22 of 23 added files and 34 of 164 modifications fail when omitted. No deletions in the measured set. Both unreached candidates pass. **19 of 131 passing omissions lose reachable modules** (22 module occurrences). In #142 restoring the old entry detaches the new symbol-scope implementation without a diagnostic. The other direction, omitting the new implementation, breaks the import.

**Scoring guard correction after the recorded study:** count a discordance only when both selected outcomes are observed, and require complete labels and rankings on both arms for every assigned comparison other than the frozen missing-base project. An unavailable endpoint, omitted label, or unavailable ranking is not evidence for a positive screen. This correction does not change the recorded reference score digest or the rejection above.


## Cost in this implementation

Linux x64, Node 24.22.3, Git 2.56.1, two fresh processes at a time on a four-CPU allocation. Use wait4 user + system CPU, monotonic elapsed including process startup and peak RSS per process. Each observation includes model and input checks. Time the API and probe as pairs. Totals include 11 unavailable task records for #108. Elapsed sums overlap in real time.

| Phase | Invocations | CPU s | Elapsed sum s | Peak KiB | Observation bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Old | 72 | 308.05 | 200.02 | 470464 | 149780 |
| Proposed | 72 | 320.51 | 212.10 | 461968 | 151345 |
| Lexical | 72 | 172.93 | 116.98 | 468024 | 21242 |
| API | 72 | 535.62 | 370.25 | 583572 | 4375956 |
| Probe | 72 | 565.90 | 383.53 | 542392 | 995027 |
| Omission | 193 | 830.92 | 548.00 | 475076 | 446869 |

Offline additive accounting on 69 matched PRs. Charge both endpoint checks, every required analysis once and each attempted omission in order. D needs no extra analysis, I and L share one lexical pass. Common Git preparation and study scoring are excluded. Trying every omission directly costs **1426.59 CPU seconds** including endpoints.

| Method | One attempt, CPU s | Stop at first failure or exhaustion, CPU s | Failures found at 26 / 52 / 104 CPU s per PR |
| --- | ---: | ---: | ---: |
| D | 928.74 | 1237.82 | 32 / 32 / 32 |
| A | 1458.24 | 1746.60 | 29 / 32 / 32 |
| I | 1094.22 | 1440.73 | 32 / 32 / 32 |
| L | 1096.99 | 1406.07 | 32 / 32 / 32 |
| S | 1486.80 | 1792.49 | 29 / 32 / 32 |
| C | 1623.60 | 1962.11 | 28 / 32 / 32 |
| E | 2181.65 | 2516.78 | 15 / 32 / 32 |

The middle budget rounds up the sum of process medians from three pilots. Stop when the next attempt cannot finish in budget. At 26 s, C misses 4 of 32 possible and E misses 17. Another 37 PRs have no failing file. If all supplemental observations already exist, while charging both entry checks, every order finds all 32 even at 26 s. Single-pass timings describe this implementation and machine. They do not estimate an integrated implementation or human effort.

## Reproduction checks

Reversing the combined task order in a fresh build at a different path, with `Pacific/Kiritimati` and `C.utf8` instead of `UTC` and `C`, reproduced 553/553 observation files (6,140,219 bytes) and the three derived JSON files byte for byte. Total CPU was 2733.94 and 2946.64 seconds. The replay overlapped other validation work. Replaying its measured costs at 26 seconds gave 29 hits for C and 17 for E. The 52-second comparison was unchanged.

The first omission of every twelfth reserved PR starting from the first was also checked on disk, using the default compiler file host and a separate Git materializer. All six agreed on the reached paths and ordered errors (code, path, line and column). As a separate post-scoring sensitivity, both endpoints and both omissions in each of #228, #232 and #259 agreed on these measures when using the landed parent and commit. Those 12 input hashes all differed from the PR measurements. Equal outcomes do not make stale evidence reusable.

A separate validation on `4cdc05043639c6fdad9fc11db93e6dd9a032e578` used the default compiler host with each verified tree on disk. All 142 entry endpoints and 187 omissions agreed on reached paths and ordered error coordinates. This checks label sensitivity across a compiler revision and file host. The model ID changed. It does not establish artifact equivalence across versions.

## Secondary experiment with one AI reviewer

The same session assistant designed the experiment and completed one timed, masked pass. No independent reviewer or human participated. The arm is visible. Earlier familiarity, correlated tasks, source truncation and assignment imbalance limit inference. This study cannot measure discovery of unrelated behavioral defects.

1. Sort the 72 PRs by candidate count, preserving screen order. Pair neighbors and allocate one per arm by the deterministic hash in `packets.mjs`. Independently order the 72 opaque IDs for presentation. Do not reassign the missing task. Each PR occurs once. The automated comparison above uses the same PR in both conditions.
2. Show both arms the same kind of entry status, churn, API, import and token flags plus at most 4,800 UTF-8 bytes of changed lines per PR split evenly across files. Select whole lines alternating from start and end, then restore patch order. Use zero-context Myers and check excerpt lengths against matching zero-context numstat. One file in #251 has 112 such lines versus 114 under the ordinary churn setting. E gets S and up to 1,200 additional bytes of sorted cross-file target changes. These caps apply only to the review display.
3. Withhold the labels, scores, PR numbers and other source access during review. Use a single response within 90 s, one integer probability per file and one brief basis. Take the first maximum and separately predict failure at 50% or above. Lock all responses before inspecting outcomes. A late answer receives no hit credit. Measure monotonic time from display issuance to answer submission, including transport.
4. Compare hits on complete blocks. Average squared probability error over files per PR, then over timely PRs per arm. The positive screen requires more hits with E, no worse Brier score and no loss of timely coverage. Check missed failures with S = 0 and incorrect alerts with S = 1, including S withheld from C.

| Metric | C | E |
| --- | ---: | ---: |
| Timely / assigned | 35/36 | 36/36 |
| Hits on 35 complete blocks | 14 | 19 |
| Maximum possible hits there | 14 | 19 |
| First listed file / churn hits there | 11 / 11 | 17 / 16 |
| Brier loss there | 0.005192 | 0.000254 |
| Mean submitted probability there | 26.1% | 35.6% |
| Elapsed sum there, seconds | 150.35 | 141.97 |
| Mean seconds to a successful choice there | 4.22 | 3.89 |
| TP / FP / TN / FN there | 23 / 0 / 67 / 1 | 32 / 0 / 58 / 0 |
| Missed among failing S = 0 files there | 1/23 | 0/30 |
| Incorrect alerts among passing S = 1 files there | 0/5 | 0/4 |

**The prespecified AI screen passes numerically, with no demonstrated incremental benefit.** Six E-only wins and one C-only win give p = 0.125. All seven discordances have only one PR with an opportunity to find an error. In the 13 blocks where both could succeed, both did. One file dominates the difference in calibration. In #775 the contract omission received 7% in C and produced L2027 for a missing record field. S was zero for that file. This design does not identify a causal effect on accuracy, speed or automation bias. Timing among successes is conditional and cannot stand in for time on tasks without a finding.

## Reproduce

From this PR's root, re-score the compact projection without a build or access to Git history.

```sh
node scripts/semantic-omission-study/replay.mjs
```

`reference.json` is a convenience projection, never a predictor input. The arrays in each row follow the edit order in `pairs.json`. Each signal tuple is [kind, outside, A, I, L, S]. A non-null head indexes a checked closure with two clean endpoints. Each check is null or [error count, closure index, distinct codes]. Process vectors follow base, head, lexical, API, probe, then each omission and contain CPU µs, elapsed µs, peak KiB and output bytes. The response array preserves presentation order, packet hashes, timings and probabilities. The response digest identifies the original locked record including private timestamps and brief notes. Rescoring validates the **primary report** digest, which excludes timings and reviewer data. This can replay measurements, but cannot regenerate a model's decisions.

For a cold rerun, use a trusted clean checkout of the study revision with Node 24.22.3 and the lockfile. Obtain the exact base, head and landed objects in a complete local clone before isolation. GitHub's `refs/pull/<number>/head` can supply unmerged objects of a squash-merged PR. Compare the object ID with the pin. A moved or unavailable ref is no substitute. Do not check out the historical code. Install only the trusted analyzer's dependencies with lifecycle hooks disabled.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node --test scripts/semantic-omission-study/study.test.mjs
node scripts/semantic-omission-study/prepare.mjs
```

The preparer reads Git trees without lazy fetching and creates a new private staging directory. Keep the prepared inputs and their ancestors immutable with no concurrent writers. Use Linux with no-follow and nonblocking opens. The reader checks the final component and reads a bounded number of bytes from the same descriptor. Ancestor checks cannot prevent a directory swap and the API and project probe still open the staged project by path. Use disposable storage, no credentials, no network, OS resource limits and a trusted controller. Node permissions alone are insufficient isolation. The reference controller denied network socket creation and used limits of 175 CPU seconds, 200 elapsed seconds, 8 GiB address space, 8 MiB output per file and 128 file descriptors per process. Keep all observation files. Resource termination or a missing observation invalidates a complete replication. Never manufacture a passing result.

Run the following Bash block from the root with the analyzer on a read-only filesystem except for the fresh staging and output directories. The block is a serial rebuild of the deterministic observations. Timing runs are separate.

```bash
set -euo pipefail
export LC_ALL=C LANG=C TZ=UTC
study=scripts/semantic-omission-study
out=$(mktemp -d)
node --input-type=module -e '
import { pairs } from "./scripts/semantic-omission-study/inputs.mjs"
for (const phase of ["signals", "omissions"]) {
  for (const row of pairs.filter(r => r.group === "reserved")) {
    const tasks = phase === "signals"
      ? ["base", "head", "lexical", "api", "probe"]
      : row.edits.map((_, i) => "omit-" + i)
    for (const task of tasks) console.log(row.pr, task)
  }
}' > "$out/plan"
while read -r pr task; do
  flags=(--max-old-space-size=2560 --no-addons --permission "--allow-fs-read=$PWD")
  if [[ "$task" == api ]]; then
    flags+=("--allow-fs-write=$PWD/.test-tmp/omission-v1")
  fi
  timeout 200s node "${flags[@]}" "$study/observe.mjs" "$pr" "$task" > "$out/$pr-$task.json"
done < "$out/plan"
node "$study/collect.mjs" signals "$out" > "$out/signals.json"
node "$study/collect.mjs" omissions "$out" > "$out/omissions.json"
node "$study/score.mjs" "$out/signals.json" "$out/omissions.json" > "$out/score.json"
node "$study/packets.mjs" "$out/signals.json" "$out" "$out/packets"
sha256sum "$out"/{signals,omissions,score}.json "$out/packets/index.json"
```

The first-pass digests, timings and responses in `reference.json` remain tied to `bb16002f961cdf75c808748c45fc04cd334280c1`. After hardening the reader we repeated all 553 observations. Every raw file was identical except for its model ID. The changed identity also changes the referencing digests, with all other derived fields equal. No reviewer answered a second time. Use these SHA-256 values for a fresh run with the hardened reader.

| Material | SHA-256 |
| --- | --- |
| Model | `568d734c61915c76a87a6329186b3cc93723f2c289c6e3a2fd835b8368175551` |
| signals.json | `4eca68f202b09008de45b3a8a5a792a9b14df2e88d1125adf337120bb78e126c` |
| omissions.json | `52d5a792f1270ab1a9d99304439b63f007ffb03821e43377e01d57f0c9673ea9` |
| score.json | `d2ba704f811950148dd6aad4d68e2cbad8c36e43a0c44a1b7cbb1ae0d23fca9b` |
| packets/index.json (both runs) | `d8ebd57e22904d1065f477fd739b733fd23704e21c9822e499c2f9434c32b624` |

Keep the PR mapping away from future blinded reviewers. Treat historical excerpts as inert, untrusted data. For a short smoke test use PR 1078 and its five omissions only, and add `1078` as the last argument to both collectors and the scorer. The presentation script requires the full reserved sample.

The model ID mixes Node version, the lockfile, compiled trees, CLI API implementation and observation helpers. It aids comparison and cannot authenticate a runtime, its dependencies or a producer. Compare only within a fixed model ID. Preserve the study Git revision as well, since the ranking and offline scoring are separate. No public API, compiler, language, workflow or quality gate changes.
