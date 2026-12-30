# Experimental changes to checked JavaScript module loads

For #213, #245 and #246. Does the selected **locator multiset** change between two versions of a single checked Virune file? Keep one slot per runtime `import js` declaration, including side effects and repetitions. A named import with two bindings is one slot. A type-only import has no slot. This question is about declaration evidence. It says nothing about the number of actual evaluations.

## Run locally

Use a trusted checkout and its pinned dependencies. The study used Linux x64, Node 24.22.3 and TypeScript 6.0.3 on main `54cff5b9f7b6b4fe51cd37248fff4de207000d91`. The commands below have no subject/project option. The fixed artificial trees in `subjects.mjs` contain no lifecycle scripts. Use a private, clean, writable `.test-tmp` under the trusted repository. No target module or historical program is loaded. This is a controlled experiment, unsuitable for arbitrary checkouts.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
dir=scripts/semantic-interop-evidence
mkdir -p .test-tmp
node --test "$dir/evidence.test.mjs"
node --no-addons "$dir/observe.mjs" > .test-tmp/loads.jsonl
node --no-addons --experimental-import-meta-resolve --conditions=node-addons "$dir/reference.mjs" > .test-tmp/ordinary.jsonl
node --no-addons --experimental-import-meta-resolve "$dir/reference.mjs" > .test-tmp/restricted.jsonl
node "$dir/score.mjs" .test-tmp/loads.jsonl .test-tmp/ordinary.jsonl .test-tmp/restricted.jsonl
```

For independent processes, append output from calls with a single case ID (e.g. `observe.mjs R03`) to a fresh file, one call per ID. Both observers take `[all|CASE] [forward|reverse]`. A reverse compiler run reverses file creation, side and case order. Compare JSONL by ID. Use a fresh directory for each run. The scorer expects all 56 IDs exactly once in each file, one compiler model and the fixed inputs. It is for trusted local results, with no authentication or enforcement.

## Model and scope

- `observe.mjs` uses the existing experimental checked API, a fresh TypeScript interop provider per side, `emit: false` and no expected answers. The provider and model versions, build inventories, observer sources and lock digest identify the local run. They do not attest installed code or all files read. Subject material hashes cover the supplied file trees, including files that might never be selected. Host packages, ambient compiler inputs, deployment settings and transitive runtime dependencies remain separate assumptions.
- `evidence.mjs` binds the ordered `module-load` operations to the checked AST by node identity, specifier and raw source anchor before dropping local IDs. Positions can cover only one binding. Equal start/end offsets become missing anchors. Use source identity and runtime declaration ordinal, never treat these offsets as complete replacement ranges. Other operations, extern invocation, dependency behavior and project reachability are outside this slice.
- Decision, obligations, provider-independent runtime witness, readiness, direct declaration metadata and counts stay visible. Type-only bindings can contribute declaration metadata. The provider's `declarationGraphHash` currently hashes one selected file. `packageJsonHash` is for the runtime scope. Neither covers the selected JS bytes. See [the provider](../../packages/js-interop/src/index.ts) and [interop.direct](../../spec/js-interop.md).
- The key is a pair of package name and package-relative runtime entry, or a null name with a `node:` builtin. **Only** the fixed flat layout has one root per distinct package name, one named consumer and no links. Do not use this key to identify nested installs, aliases or workspaces. Order, spelling, format, package version, content and readiness are separate observations. A version bump at the same path can change behavior.
- All records have partial scope. Within a compatible profile, only a fully located sample gets a Boolean locator delta. Incomplete checks, invalid or mismatched evidence, excluded externs and pending or unresolved loads never produce a zero-change result. Different platforms are incompatible for this question. The intact sides preserve individual blockers and known siblings. A check that failed can have an empty operation sequence. An empty sequence alone cannot establish the absence of loads. No result authorizes execution or merging.
- `reference.mjs` uses the same Virune parser only for requests, then [Node resolution](https://nodejs.org/docs/latest-v24.x/api/esm.html#importmetaresolvespecifier) with the consumer URL and a regular-file check. The flag enables the parent URL argument. The additional [condition](https://nodejs.org/docs/latest-v24.x/api/packages.html#conditional-exports) restores the ordinary `node-addons` branch while native loading remains disabled. No module code is executed. File presence does not establish format support, successful linking or exports. [TypeScript file extension substitution](https://www.typescriptlang.org/docs/handbook/modules/reference.html#file-extension-substitution) explains how the type lookup can select another file.

## Design

Four calibration pairs P1–P4 preceded measurement. The observer has no access to expected results through its arguments or imports. The fixed authored subjects and separate hand-written request/selection table were committed before measurement. `score.mjs` lists any conflicting Node reference separately, validates the exact ordered slots as well as the binary question and keeps undecided positives in the recall denominator. This is a small, deliberately balanced AI-authored mechanism test, with no inference about human review, real prevalence or novel resolution capability.

Four separate controls reduce historical tests, preserving the following provenance. These are neither historical compiler reruns nor full application PR analyses.

| Case | base | head | Adapted behavior |
| --- | --- | --- | --- |
| [H431](https://github.com/yaona807/virune/pull/431) | `a929c3ecd8abfa4baf6cbf5184e10c86b59108e1` | `6507aa88b8f7e9fd42ae5140c1f045bdd77b838e` | import vs require conditions |
| [H523](https://github.com/yaona807/virune/pull/523) | `10dae7839e91eab148104c86c7c44fbed8335443` | `4d523aeee0ab121db7c5ebd2280900ab9c7ccc0a` | source order and type-only exclusion |
| [H567](https://github.com/yaona807/virune/pull/567) | `07ef98ae6457907a776370b9396e6bea66c165e7` | `3d698ab1e6049320e77dfe37b21ce8ab769a65fc` | a checked local import with a build obligation |
| [H610](https://github.com/yaona807/virune/pull/610) | `7cbe37573e604894f90533e64bf668047a552cb8` | `e7d569dd0f3a97cbf3cf80c95a84228b388b4da0` | legacy extensionless main selection |

## Reserved results

On R01–R32 the preassigned locator changes were 16 positive and 16 negative. No label conflicted with Node. All ordered slots agreed. A flag in this table is evaluated **only as a predictor of a different locator multiset**. For example, a manifest change can be important even when it is a false positive here.

| Signal changed | TP | FP | FN | TN |
| --- | ---: | ---: | ---: | ---: |
| Virune source bytes | 7 | 5 | 9 | 11 |
| Any supplied file | 16 | 16 | 0 | 0 |
| Any package manifest | 9 | 7 | 7 | 9 |
| Error codes, declared effects or readiness (each) | 0 | 0 | 16 | 16 |
| Runtime declaration count | 3 | 0 | 13 | 16 |
| Runtime specifier multiset | 7 | 1 | 9 | 15 |
| Whole ordered load facts excluding anchors | 16 | 8 | 0 | 8 |
| Compiler locator multiset | 16 | 0 | 0 | 16 |
| Node resolution + presence | 16 | 0 | 0 | 16 |

R01–R09 add information beyond all three of specifiers, declared effects and readiness. The compiler adds **zero** detections over ordinary Node resolution on this task. It supplies checked context, obligations and coverage. R03 changes selection under the restricted condition set. Changing runtime flags without binding the deployment profile can invalidate an otherwise reproducible answer.

R21 changes the selected JS body, R22 an unselected JS file, R23 the direct declaration, R24 an indirectly re-exported declaration. Only R23 changes the direct declaration metadata. The four change supplied material hashes, none changes load facts. R25 changes order, R29 aliases a builtin and R30 changes format in a nested scope. Equality of locators cannot discharge any of those other review questions.

The other 16 reserved controls are outside binary precision and recall. All eight U cases retain unknown selection, all four D cases fail checking and both X cases are incompatible. U3 retains a located sibling, U6 has an existing JSON file and unresolved format. **Two failed controls remain**. E1 and E2 mistakenly declare a safe extern returning plain String (L4001) and are incomplete instead of the intended excluded-extern comparison. A separate post-score test using [Result](../../spec/ffi.md) exercises safe/unsafe and renamed destinations. Both are outside scope. These extra checks do not replace the two failed labels. Calibration and the four historical adaptations matched their respective labels.

## Replication and cost

For the measured runs, additionally restrict Node to reads under the checkout and writes inside private `.test-tmp` via `--permission`, `--allow-fs-read` and `--allow-fs-write`. Use a secretless environment, a separate OS-level network deny policy and a new Node process per pair with 768 MiB V8 old space, 4 GiB virtual address space, 45 CPU seconds and a 75 s time budget. The limit applies to one case, not the convenience batch above. Run the trusted commands only.

Two independent builds reproduced all 56 records under different checkout paths, UTC/C vs Pacific/Kiritimati/C.utf8 and reversed order. The LF-terminated JSONL sorted by ASCII ID totaled 366,538 bytes (SHA-256 `8f8d03baaebc726f8ab56da82516595fcad319c6bc056c54da8eb2fa01a11f67`). Of 112 sides, 105 checked successfully. Of their 115 runtime declarations, 98 had locators and 59 lacked a usable range.

A supplemental budget comparison ran the same R01–R32 once per method without concurrency. Order cases by ascending SHA-256 of ASCII ID, starting with the observer then alternating method order every pair. Each of the 64 outputs matched the original per-ID bytes.

| One process per pair | median elapsed seconds | median CPU seconds | median peak RSS (KiB) | median bytes |
| --- | ---: | ---: | ---: | ---: |
| Checked evidence | 3.855 | 6.790 | 376,430 | 6,516.5 |
| Parser + Node | 0.756 | 0.997 | 65,482 | 135 |

These are end-to-end local measurements including startup. Only the first method also type-checks and records model, input hashes, diagnostics, obligations and coverage. The comparison does not isolate the cost of projecting already-checked data. For the locator question alone, the simpler Node reference was cheaper in all 32 cases. Keep the compiler evidence experimental where checked context is also useful.
