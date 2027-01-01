# Builtin registration: shared descriptions and lazy named details

The checker shares frozen effect and namespace lists, primitive name/arena-key pairs and integer newtype metadata. The `std:` strings identify definitions, not arena slots. Each registration still allocates type IDs, generic variables and symbols locally in the original order. Mutable collections remain local even when created later, because JavaScript clients of the experimental API can mutate even TypeScript-readonly data.

## Lazy named details (C)

Registration reserves all 22 named slots and interns `Map<String, String>` immediately before `HttpResponse`. Factories capture the original numeric IDs, not the mutable experimental model. `TypeArena.get` replaces just the requested pending entry with an ordinary node. `setNamedDetails` goes through that same read before merging overrides. Repeated reads preserve identity and edits. No fields, variants, payload arrays or derives sets cross arenas.

The leaf regression checks zero materializations through compilation, one after repeated response reads, and two after overriding `Int64`. In the eight-input lookup census, only `resources` read registered named nodes (`FileHandle`, `JsError`); this counts checker lookups, not later consumers. This does not establish a speedup: pending entries and closures also cost memory, and a first read pays for initialization. The A/B data below predate C.

## Local comparison (A/B)

A = `2176e407`; B = shared descriptions. Node 24.21.0 with exposed GC, separate processes in ABBA order, three warmups and twelve measured samples per process. Values are per-process medians in milliseconds unless noted. No timing threshold or baseline change.

| Measurement | A | B | B | A |
| --- | ---: | ---: | ---: | ---: |
| Registration | 21.74 | 20.94 | 21.66 | 28.70 |
| Primitive registration | 1.62 | 0.89 | 0.82 | 2.23 |
| Named registration | 7.70 | 7.95 | 7.34 | 11.03 |
| Namespace registration | 5.89 | 7.15 | 6.30 | 7.76 |
| Type checking | 30.81 | 31.71 | 34.45 | 43.93 |
| Retained heap (bytes) | 21,339,392 | 21,070,116 | 21,070,272 | 21,342,484 |
| Initial build | 232.88 | 280.64 | 260.46 | 434.11 |
| Unchanged | 23.00 | 29.51 | 28.57 | 43.70 |
| Implementation edit | 24.18 | 29.65 | 29.91 | 47.87 |
| Signature edit | 42.89 | 53.82 | 49.76 | 84.93 |

The local probe checked 1,000 pre-parsed single-function modules, cloning inputs before timing. Registration and section timings used separate instrumented checker copies. Plain checking had no timing hooks. Heap is the post-GC delta with all models live, excluding module initialization. An empty module in both versions added 22 named types, one map, two variables, five functions, one option and one result after arena construction; 30 named entries and 47 builtin symbols. Sharing eliminates per-checker construction of nine integer definition strings and the primitive and integer pair tables, not semantic objects.

The in-memory incremental workload followed `scripts/benchmark-incremental.mjs` with 1,000 modules, a new builder per sample, writes disabled and GC before each step. Checked module counts were 1,000/0/1/2. Project outputs matched across versions at each step, as did output and diagnostics for separate valid and invalid source fixtures.

Retained heap fell by about 270 bytes per model (1.3%). Primitive registration was consistently cheaper. Even the unchanged build with no type checking varied substantially between control runs, so these data do not establish an overall compilation speedup or rule out a timing regression.

## Local comparison including lazy details (TC-builtin-09, 2026-12-30)

`tc-builtin-07` ran the same 1,000-module workloads on Node 24.21.0 with exposed GC, this time in six sequential, fresh workers in ABCCBA order. Each column is a worker median (3 warmups, 12 measured samples; ms unless noted). The checker and arena sources were transpiled in memory against a common compiler build. Git blob prefixes (checker/arena): A (`2176e407`) `cd10b62c/a2c17b5d`, B (shared) `5600cac3/a2c17b5d`, C (shared + lazy) `f926dda7/d3be620d` with `pending-named` `93f2f7e0`.

| Measurement | A | B | C | C | B | A |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Registration | 20.47 | 19.04 | 15.63 | 15.28 | 18.91 | 20.98 |
| Named registration | 7.41 | 6.52 | 3.04 | 3.14 | 6.49 | 7.55 |
| Type checking | 29.67 | 27.90 | 24.35 | 24.00 | 27.78 | 29.82 |
| Retained heap (bytes) | 21,346,036 | 21,075,808 | 17,994,108 | 17,990,964 | 21,076,316 | 21,346,920 |
| Initial build | 219.81 | 220.45 | 213.77 | 213.58 | 226.24 | 220.50 |
| Unchanged | 22.55 | 23.03 | 22.66 | 23.29 | 23.61 | 23.29 |
| Implementation edit | 24.35 | 23.95 | 24.48 | 24.09 | 25.52 | 25.06 |
| Signature edit | 42.79 | 43.08 | 41.79 | 41.81 | 44.29 | 42.19 |

All six workers matched the empty-module counts above, including 22 named slots. The leaf check constructed 22 named details in A and B but none in C; reading IDs 0–40 brought all three to 22. Leaf nodes, named IDs, symbols and diagnostics matched after those reads. Valid/invalid fixture output and diagnostics matched, as did all four project output digests at the first measured sample. Every build checked 1,000/0/1/2 modules respectively with no diagnostics.

Prefer C for leaf-heavy projects. Averaging the two worker medians per variant, C reduced registration time by 25.4%, plain checking time by 18.7% and live heap by 15.7% versus A (about 3,354 bytes per model). It saved about 3,084 bytes per model even versus B. Initial builds were about 3% faster than A here, but B alone varied by 5.79 ms between workers. Incremental differences were small relative to run variability. Two workers per variant, adjacent C runs and few named reads limit generalization; this does not measure the cost of forcing all details or establish a general build speedup.
