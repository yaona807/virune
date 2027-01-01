# Which change did the probe observe?

Local experiment for [#246](https://github.com/yaona807/virune/issues/246). No workflow, automatic decision, required check or stable interface.

At **2026-12-29 19:40:52 UTC** we recorded main and 77 pairs of existing `refs/pull/N/head` and `refs/pull/N/merge` from one read of the repository's public refs. The screen was every open request returned 19 seconds earlier. PR metadata was read separately. We kept all 62 main-targeting heads, including drafts, non-source changes and our own work. The other 15 target different branches. No candidate was created. This is a historical observation. Never use this fixture for a live check.

## Question and protocol

Can one reproduce a real report byte for byte and still describe a different change? Before inspecting parents, common ancestors, deltas or probe output we fixed the following comparisons (local protocol revision `53abc30`).

Let L be captured main, H the PR head, M their unique best common ancestor and T the captured test commit. The repository ID and full target ref accompany every plan.

| Comparison | Endpoints | Meaning |
| --- | --- | --- |
| Review | M → H | Ordinary GitHub three-dot change. Bind L too, even when M does not move. |
| Two-dot control | L → H | Current target directly against topic. Tests the effect of including target drift. |
| Provider test | L → T | Accept only a trusted current T with exactly the ordered parents L, H for this provider shape. |
| Supplemental historical test | P → T | If parents are P, H with P different from L, measure this separately. It cannot replace the current test. |
| Group | current group base → group candidate | Only with separately trusted group coordinates. Refuse PR fields. Local controls only. |

1. Compare changed path sets, then exact path and two-sided (mode, blob ID) states. Expect extra churn, even without scoped changes. Include every regular `*.virune` and every file named `virune.json` in the full tree with exact spelling. Include introductions and drops, no rename folding. These are potential roots and configuration inputs. Some are unrelated data. For example the VS Code snippet file also matches.
2. Test whether assuming a current test for all exposed refs or unconditionally using a PR metadata base can misidentify a subject. A missing test SHA in the separate metadata is reported. Never infer group membership from Git parents.
3. Test whether the two-dot choice also changes checked observations. For each eligible pair run the existing probe on `selfhost/mvp` at fixed analyzer revision `7e1ba6d1195a1c15c04096ec8b5bd52c00ec18c6`. All optional fields on. Use the manifest plus every regular `src/**/*.virune` in this flat layout. Deduplicate only identical **ordered** pairs of complete projected material sets, including unreached files. Compare the twelve exact arrays in `observations.json`, individually and jointly. These include implementation, membership, declared public effects, signatures, target sets, site counts and checked entries/exits. Preserve whole reports when generating them.

GitHub documents [the PR comparison](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/about-comparing-branches-in-pull-requests), [default merge checkout vs the head SHA](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request) and [group candidates](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue). Git can report [multiple best ancestors](https://git-scm.com/docs/git-merge-base). Refuse this ambiguity. This experiment does not determine GitHub's own comparison implementation in every case.

## Result

Only **one** test had the required ordered parents at the capture. 59 had an older or different first parent and the observed head. Two had a different second parent. Eight had no test SHA in the separate PR metadata. Its base field differed from L for 61 requests. This describes two data sources at capture time, not the current service, event payloads, job results or mergeability.

The native control ran `git diff-tree --no-renames --no-ext-diff --no-textconv --no-commit-id -r -z --no-abbrev A B --` for each ordered pair. The separate `ls-tree` algorithm reproduced all 184 path and image lists. Both depend on Git. Each row below compares against review for the same requests. Counts are sums of path occurrences across PRs, not defects.

| Comparison | PRs | Different sets | Shared | Extra | Missed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Two-dot paths | 62 | 61 | 62 | 574 | 3 |
| Two-dot exact images | 62 | 61 | 27 | 609 | 38 |
| Historical paths | 59 | 1 | 47 | 0 | 5 |
| Historical exact images | 59 | 5 | 33 | 14 | 19 |
| Current test, paths or exact images | 1 | 0 | 3 | 0 | 0 |

Two-dot path precision relative to this question was 9.75% and recall 95.38%. All **41** requests with no review-path edits gained spurious scoped churn under that interpretation. Three missed paths came from one PR (#1041). There is no evidence here that the correct choice of endpoints beats ordinary Git at enumerating files.

The two-dot control changed at least one checked array for **61/62** requests, including all 41 without scoped edits. The public membership and observed direct-target arrays each differed on 61. Checked public signature changes, declared public effects and internal signature display changes differed on zero. The one current test gave the same measured arrays as review. A single match cannot justify interchanging the roles.

Only three historical comparisons differed in a measured array. #1041 changed implementation and membership observations. In #1050 the removed targets for `traitDiagnosticName` included an additional `diagnosticRecordNames` on the historical test. Both reports had 44 changed callers. In #1080 a count of unresolved field expressions at `lowerProjectSources` moved 62 → 64 in review and 64 → 66 in the historical test. The increase was identical. The measured levels were different. None of these differences is a claim about a defect in a PR.

Across 158 commits (124 distinct trees), 48 potential source inventories, 47 distinct project material sets and 64 ordered input pairs, all 64 probe results were partial. Each side covered 31 of 48 or 32 of 49 supplied source files via the configured entry. The remaining sources, compiler behavior, indirect calls and runtime results are outside that observation. A candidate that fails analysis has no comparable probe result. Reject missing, failed or nonidentical output.

Measured on Linux x64, Node 24.22.3, native Git 2.56.1 control and 2.47.3 reconstruction, two concurrent measurements with a fresh process per task. The first and reverse runs took median 10.57 / 10.75 s per distinct pair, total CPU 1,029 / 980 s and max per-process RSS 742,856 / 741,072 KiB. Compact probe JSON excluding separators totaled 3,009,954 bytes. All complete reports agreed byte for byte on a separate installation, opposite order, path and locale. This cost excludes Git preparation. Separate inventory reversal gave the same canonical entries for all 158 commits. Shared history and common inputs mean observations are correlated. This measures attribution sensitivity. It says nothing about human review time, bug precision or tool novelty.

## Offline replay

Use the reviewed experiment in a **trusted** installation. The two default recounts need only this directory and Node. They do not verify the archived source.

```sh
d=scripts/semantic-candidate-study
node --test "$d/pair.test.mjs"
node "$d/replay.mjs"
node "$d/project-results.mjs"
```

- `capture.json` pins L, H, T, M, ordered parents and separate API base/test availability per PR. `changes` indexes the native reference arrays. The historical arm is absent when the head does not match.
- `reference.json` stores unique deltas as triples of path, old and new indexes. The latter two are Git blob IDs via `blobs`, 0 meaning absent. Every changed present scoped file here was mode 100644. The code also checks executable-mode changes.
- `observations.json` groups commit IDs by the SHA-256 of compact JSON mapping sorted, project-relative paths to SHA-256 of original bytes. Task rows contain two state indexes, the SHA-256 of the full compact probe JSON excluding LF, and per-array equality classes in field order. Class 0 means the array was empty. Further classes are assigned by first occurrence within each field. This is a measurement ledger, not an evidence format or a cache of trusted facts.

Full reconstruction requires all pinned objects in an immutable complete Linux clone. Provision separately, with no aliases, grafts, alternates, replacement objects, hooks or custom settings. Temporary test commits can disappear. If an ID is unavailable, only the archived counts remain reproducible for that case. Never substitute a current ref. Do not check out, install from, import or execute the reviewed revisions. Build the trusted experimental revision with `npm ci --ignore-scripts --no-audit --no-fund` and `npm run build` before offline analysis. Use an externally isolated, secretless and network-denied host with private scratch, CPU, total-memory, process, disk and job limits. Keep untrusted output in files, away from workflow commands.

```sh
set -eu
d=scripts/semantic-candidate-study
node "$d/replay.mjs" --git
work=$(mktemp -d)
for i in $(seq 0 63)
do
  node "$d/recompute.mjs" "$i" >> "$work/reports.ndjson"
done
node "$d/project-results.mjs" --verify < "$work/reports.ndjson"
```

The Git check re-reads parent and common-base relationships, all 184 deltas and equality of all grouped project inventories. The per-task command then reconstructs bytes from one fixed representative per state, verifies projected materials, runs the known probe in a fresh process and checks the report, manifest and reached paths. The final command verifies exact full records and recomputes the array classes. Comparing a missing record, extra record, missing final LF, altered scored or unscored content, or malformed record failed without a summary in the local controls.

## Trust boundary

- `comparisonPlan` needs independently refreshed authoritative coordinates, including repository, target and (when relevant) the actual test or whole-group candidate. A Git graph cannot identify an authorized current event. `reproducePlan` compares plan bytes only. A successful match proves neither the materials nor the analyzer nor the report. Invalidate on target or subject changes and recompute. Pair selection is distinct from [the one-file binding experiment](../bind-semantic-evidence.mjs).
- The Git adapter uses fixed local commands and full object IDs, no network protocol, textconv, filters or worktree. The bounded 1 MiB, 4,096-file tree parser accepts a narrow ASCII regular-file subset. It rejects links, gitlinks, ambiguous case, component conflicts, special names and malformed or excessive input. Unsupported trees are unavailable. The material check is limited to one project profile with one manifest, regular files up to 512 KiB, 100 files and less than 4 MiB in total.
- The reproduction worker has an empty environment, restricted Node read grants, no granted writes, addons or subprocesses, 2 GiB V8 old space, 240 s timeout and 1 MiB output limit. The separate local measurement used OS network denial, CPU 175 s, address space 8 GiB per process and a 260 s task timeout. Node permissions alone are insufficient. This is not an untrusted Git intake service, analyzer attestation, merge queue test, general CI sandbox, decision or enforcement layer.
