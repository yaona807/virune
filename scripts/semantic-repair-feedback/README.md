# Does snapshot feedback help an agent repair the same feature?

Local research for #213, #245, #246 and #249. The single-file experiment found **no incremental repair wins** from adding the snapshot. Each arm went from 3/8 to 8/8 confirmations. The ten changes between submissions duplicated pure helper expressions to recover coverage. All sixteen first attempts already had the requested behavior on the entire finite domain.

Separately, eight deliberately faulty edits passed both ordinary smoke checks and the static screen. Three correct helpers or equivalent rewrites were unconfirmed. Keep the two checks separate. Neither the described approval rule nor a promotion of this experimental model is proposed.

## What was measured

One coding assistant designed the fixtures and wrote actual Virune repairs twice in the same session, with retention allowed. No humans or independent agents participated. This is a feasibility check of the repair loop. The examples are synthetic and narrowly parameterized. #1121 and #1150 examined prescribed edit menus. Here the initial answers were open code submissions. #1165 measured source review without requiring a repair.

- One public `read` and one inert local adapter. The legacy program reads a request and stock, discards a notification result and returns the request. The new feature depends on the order of the two reads, an inventory rule and receipt policy. Only the body may change. Do not introduce an extra operation, use `notify` or `preview`, or discard a result. No external services are involved.
- Two process pilots are excluded. Sixteen new cases form eight pairs with separate constants and shared policy within a pair. Initial order is the reserved order in `tasks.json`. Each initial submission saw the full legacy source and the requirement, without compiler, oracle or assignment feedback. After the first lock, one case per pair was randomly assigned to each arm, with a fresh shuffled presentation order in `allocation.json`.
- Both revisions saw the same kind of prompt, their own first program, compiler diagnostics, and four public input/output and event traces with expectations. Both now had a request to preserve the modeled scope if possible, keep the checked API and direct JavaScript, remove direct Network and explicit discard, and prioritize correct behavior. **C** received this ordinary packet. **E** also saw an exact projection of the two demo snapshots including reasons and inclusive UTF-16 anchors. The projection is a presentation. The static observations keep the full snapshots. Some demo anchors are imprecise. In the first pilot the original discard starts at 759 but its range 505–580 marks the first binding.
- One initial submission and one revision per task, 180 seconds each including transport on a monotonic clock. The assistant received one packet at a time and no other tool feedback during an attempt. Full results were withheld until all revisions were locked. No answer was regenerated. `responses.json` retains display digests, elapsed seconds, decisions and short explanations. The assignment was visible on revision. Earlier prompts, design knowledge and prior work on the analyzer could affect both arms. In particular the first displayed coverage gap preceded the first control revision. Carryover and the ceiling preclude causal interpretation.
- Separate adverse controls were authored after locking revisions but before observing reserved full outcomes. These 32 cases reuse only the two pilot envelopes. They include correct rewrites, intentionally wrong edits and a deliberately invalid arity. Their prevalence says nothing about the assistant's errors.
- The task and assignment seeds, in order, were `15a7a3b5cff227d38ce05f6b373b72597337872706e49aab6b2f1df51e1c554e` and `772aa08aab51f5183ce3f78021d295647d800d4c0f90044c422ec0b027ce708a`. The fixed JSON is authoritative. To verify the latter, use CPython 3.12.14 `random.Random(int(hexSeed, 16))`. In order limit, bundle, buffer, transfer, bonus, round, split, inspect, take the reserved cases in file order, shuffle each pair and assign C then E. Concatenate the pairs in that order and shuffle once more. Local locks and commits document the sequence, without independent attestation.

### Ground truth and endpoints

`contract.mjs` contains the written requirements and a separate integer-and-events oracle. It consumes only task parameters and input tuples. It imports no compiler or proposed edit. The oracle covers 28 request outcomes × 17 stock outcomes × 5 receipt outcomes, including throws at each boundary. There are 2,380 trials per executable side. Reset adapter state before each invocation. Require the exact ordered calls, arguments, return and absence of an uncaught exception. This covers a finite set of pure, deterministic local tests. It cannot validate actual external implementations. A second Python translation independently checked all failure, value and event counts from the recorded traces. It shares the task author and requirements.

The public probes are `(3,6,1)`, `(8,4,0)`, `(error,4,1)` and `(12,9,error)`. The error is represented by JSON null. The full oracle also includes these four. Dictionary-encoded traces preserve every observation in input order. The score records the first mismatch, separate value and event counts, and transitions from legacy and between attempts.

The primary outcome requires on-time compilation and bounded behavioral compliance, identical checked signature, observed direct effects exactly JavaScript, modeled absence of explicit discard, unchanged root scope, adapter and dimension coverage, reasons and assumptions. The public signature still declares `uses JavaScript, Network`. The direct requirement in the body changes. Public ABI, direct effects and discard must be modeled, transitive effects partial, interop opaque and reachable failures and panic unknown. These unknowns remain. Refusing confirmation is distinct from an incorrect business result. No result is a proof of equivalence.

The prespecified exploratory screen requires more E-only than C-only joint successes, at least one additional net behavioral success in E, and no increase in regressions or late/unavailable outcomes. On the same code, adding static requirements to smoke must strictly decrease wrong approvals while retaining all behaviorally correct submissions in each round. Unavailability cannot help. No thresholds are estimated from the results.

The transition measures follow [Jimenez et al., ICLR 2024, Appendix A.4](https://arxiv.org/abs/2310.06770). [Smith et al., ESEC/FSE 2015](https://doi.org/10.1145/2786805.2786825) and [Liu et al., 2023](https://arxiv.org/abs/2305.01210) motivate evaluation beyond the exposed checks. Technical novelty has not been established.

## Observations

| Per arm | C | E |
| --- | ---: | ---: |
| Bounded behavior, first → final | 8 → 8 | 8 → 8 |
| Behavior and modeled target, first → final | 3 → 8 | 3 → 8 |
| Unconfirmed first attempts with an additional call gap | 5 | 5 |
| Scope-only revisions | 5 | 5 |
| Inserted plus deleted lines across revisions | 10 | 10 |
| First packet bytes | 12,690 | 12,690 |
| Revision packet bytes | 29,085 | 46,884 |
| Median initial submission, seconds | 6.350 | 6.776 |
| Median revision, seconds | 6.309 | 5.989 |

Both rounds repair all 35,015 previously failing inputs and retain all 3,065 passing inputs across the sixteen tasks. There were zero late or unavailable submissions. No discordant pairs, descriptive paired exact two-sided p = 1. The extra 17,799 bytes supplied no observed incremental win. There were no behaviorally wrong agent edits on which to establish a reduction in false approvals. The combined check withheld ten behaviorally correct initial edits and confirmed all revisions. Neither screen passed. The local helper is outside the demo's direct external-call model. Inlining it substitutes duplicate logic for reuse, a maintenance cost. The read body changed in ten cases without one observed event or return improvement. That is no reason to recommend inlining as a repair.

### Stress cases only

One invalid `book()` yielded L2013 and no behavior. It remains in the denominator of 32, outside the 31 rated cases below. For the table, positive means the exact full bounded **behavior** passes. Structural violations may overlap with a behavioral pass. The static screen can prohibit dead code or explicit discard independently. The lexical screen looks for the words `notify` and `discard` in the read body, including alias introductions. The stricter alternative also checks `preview`.

| Approval rule | Right accepted | Wrong accepted | Right rejected | Wrong rejected | Right unknown | Wrong unknown |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Flag every source edit | 0 | 0 | 8 | 23 | 0 | 0 |
| Compile | 8 | 23 | 0 | 0 | 0 | 0 |
| Lexical | 6 | 16 | 2 | 7 | 0 | 0 |
| Also check preview | 6 | 14 | 2 | 9 | 0 | 0 |
| Four exact smoke traces | 8 | 12 | 0 | 11 | 0 | 0 |
| Static facts and scope | 3 | 14 | 2 | 5 | 3 | 4 |
| Smoke plus static | 3 | 8 | 2 | 13 | 3 | 2 |
| All 2,380 returns only | 8 | 15 | 0 | 8 | 0 | 0 |

The combined screen has approval precision 3/11 and recall 3/8 with unconfirmed cases withheld. Smoke alone gives 8/20 and 8/8. The eight joint misses are hidden omission, hidden wrong argument, hidden preview substitution, both wrong query orders, mishandled stock failure, receipt code and upper bound. In `stress-omitted`, deleting booking preserves every return but loses 1,275 required events. In `stress-preview-hidden`, preview replaces book for request 14. All four public trials pass, as do the modeled facts. Seventy-five traces differ. In `stress-notify-alias-hidden`, Network disappears from the observed direct list but the model reports a gap. Count it as unknown when smoke passes. Conversely, `stress-unreachable` retains a prohibited source call outside the bounded input domain. The behavioral check accepts it and the structural screen rejects it. `stress-unused-binding` also illustrates that lack of explicit discard cannot establish meaningful result handling.

**Post-hoc sensitivity.** For each wrong case with f failing inputs out of N, uniform sampling without replacement misses all failures with probability choose(N − f, k) / choose(N, k). Sum across cases. Combined acceptance also requires confirmed static facts. These are expected counts on the same edits. They use no additional executions and do not change the primary comparison.

| k | Wrong accepted by values | Exact traces | Exact traces plus static |
| ---: | ---: | ---: | ---: |
| 1 | 21.439 | 16.103 | 10.372 |
| 4 | 19.574 | 9.845 | 6.141 |
| 16 | 17.350 | 5.406 | 3.013 |
| 64 | 15.377 | 1.033 | 0.532 |
| 256 | 15.0004 | 0.0013 | 0.0006 |

All eight bounded positives pass the trace-only rule at every k. Combined confirmation stays at three, with two structural conflicts and three gaps. A targeted probe distribution, real application state or another adapter could change these results.

## Reproduction

Linux x64, Node 24.22.3, compiler and demo at `caf6997790235eb456839f58e72bb8d32cff3b48`, neutral, experimental single-file profile. The demo's legacy language version field here is inherited from the package. It is not an independent language revision. The study binds observations to source, analyzer, reporter, adapter, fixtures, method, input sequence and display bytes. This detects accidental mixing within this trusted replay. Digests do not authenticate who built an analyzer or supplied a fixture. Reproduce the pinned revision for exact identity checks.

The static and smoke feedback run took 2.422 s elapsed, 3.421 s user plus system CPU, peak RSS 91,588 KiB and 137,469 observation bytes. It precedes the full run. One forward pass over all four cohorts and three methods produced 1,711,300 observation bytes in 21.794 s elapsed, 29.150 CPU s, maximum per-process RSS 139,468 KiB. A fresh installation under a different path, reverse method and case order, `C.utf8` and `Pacific/Kiritimati` took 16.903 s, 23.732 CPU s, peak 131,956 KiB. All twelve files and the score matched byte for byte. Cold initial feedback files matched their earlier counterparts. Measurements include process startup and contention. The excerpt below also rebuilds all 32 presentation files. Hashes exclude timing except the fixed submitted response records.

Use a disposable, offline, secretless environment, a trusted clean checkout and reviewed dependencies available in a local cache. Inspect the trusted fixtures and adapter first. Never point this experiment at other code, use it to process an untrusted PR, or run it in a required workflow. `static` only analyzes. `--probe-local` explicitly opts in to executing the compiled closed fixture set against the inert local adapter. It reads no subject path or code from arguments. The adapter stores observations in memory and can throw a test error. It never contacts a service. The reference controller also denied network socket creation, used fresh temporary directories and limited each observation to 45 CPU seconds, 90 elapsed seconds, 128 descriptors, 4 GiB address space and 8 MiB per file. Node permissions alone cannot isolate arbitrary programs.

From the repository root in that environment, build and test without executing the subjects.

```sh
npm ci --ignore-scripts --no-audit --no-fund --offline
npm run build
node --test scripts/semantic-repair-feedback/feedback.test.mjs
```

Then, only for a trusted replay of all approved local tests in that environment, use Bash and GNU coreutils.

```bash
set -euo pipefail
study=scripts/semantic-repair-feedback
out=$(mktemp -d)
mkdir -p .test-tmp
export TZ=UTC LC_ALL=C LANG=C
node "$study/packets.mjs" "$out/first"
for group in pilot initial revision controls; do
  timeout 90s node --permission --no-addons --max-old-space-size=768 \
    "--allow-fs-read=$PWD" "$study/observe.mjs" static "$group" > "$out/$group-static.json"
  for mode in smoke full; do
    timeout 90s node --permission --no-addons --max-old-space-size=768 \
      "--allow-fs-read=$PWD" "--allow-fs-write=$PWD/.test-tmp" \
      "$study/observe.mjs" --probe-local "$group" "$mode" > "$out/$group-$mode.json"
  done
done
node "$study/packets.mjs" "$out/second" "$out"
node "$study/score.mjs" "$out" > "$out/score.json"
node "$study/sensitivity.mjs" "$out" > "$out/sensitivity.json"
ref=$PWD/$study/reference.sha256
(cd "$out" && sha256sum --check "$ref")
printf 'Results in %s\n' "$out"
```

Append `--reverse` to each observation invocation to reverse case order. Use a new output directory for each run. To rescore existing trusted files, only `score.mjs` and `sensitivity.mjs` with the directory argument are needed. Neither imports the compiler nor executes subjects. Examine `groups.controls.cases` for counterexamples. The primary comparison is in `paired` and `bothImproved`. A missing observation file, mixed model or changed original presentation blocks an exact replay. A measured invalid or unavailable case earns no repair success. Future participants need new tasks, separate sessions and independent evaluation. The current prompts and answers are exposed.
