# Incremental project builds

Run `npm run build` first. Set `VIRUNE_BENCHMARK_OUTPUT` to a scratch JSON path when running `node scripts/benchmark-incremental.mjs` to avoid replacing `latest.json`. Compare medians from repeated processes with the same Node version and sizes (default 100, 500, 1000). The fixture owns all files and supplies complete changes; these warm timings do **not** represent untracked disk builds.

`milliseconds` measures the experimental builder call. `profile` separates configuration and setup, discovery (source I/O, parsing, resolution and policy), interfaces, and checking/emission including reuse and result assembly. `sourceReads` counts attempted module reads including retries, not configuration or package metadata. The fixture requires N/0/1/1 reads for cold, unchanged, body edit and signature edit respectively.

`profile.builtInterfaces` and `profile.reusedInterfaces` count module tables, not hashes, checks or emitted files. Modules without an AST count toward neither. The star requires N/1/2/2 builds and 0/(N−1)/(N−2)/(N−2) hits: main always imports Virune and each edit replaces one leaf parse. A private weak map can reuse a diagnostic-free parse's table at the same normalized path only without Virune imports or re-exports. JavaScript-only imports do not supply Virune bindings. Tables retain syntax references, not resolved signatures; provider resolution, hashing and checking retain their own reuse rules. `interfacesMs` also includes repetition-host discovery and fingerprinting.

## Cold-build comparison

After `npm run build`, run `node scripts/benchmark-incremental-cold.mjs`. This separate experiment prints JSON to stdout, removes its temporary projects and never writes `latest.json`. Allow time for 225 sequential Node processes. For each size (100/500/1000 including main) it uses a star, a single chain and a shared graph (floor(sqrt(N)) branches, one common leaf and evenly distributed private leaves). Compare hosts **within** a size and shape, not across different import workloads.

Each of five rounds rotates the starting host by one position. `serial` disables speculative reads; `io2`, `io4`, `io8` enable them on an otherwise equivalent UTF-8 filesystem host. The caps apply to outstanding source `readFile` calls, not the compiler's lookahead window, libuv threads or physical disk operations. `standard` uses the compiler's own host without a cap. All cases instrument Node's promise-based file reads inside the disposable child only, counting after queue admission and excluding configuration. Instrumentation and queuing cost are included.

Each process times its first builder call (`first`) and then one more with a **new** builder (`warm`), not a cache hit or a steady-state estimate. Startup, compiler import, fixture creation, builder construction and validation are excluded. OS file caches are not flushed. Every build must read and emit N modules without errors. Ordered paths/IDs, emitted paths and outputs, and project/module diagnostics are compared by SHA-256 to the first serial build on the same files.

Each summary metric is `[minimum, median, maximum]` across five samples. `totalMs` and the four profile phases are milliseconds; `sourceReads` is the compiler count, `reads` counts actual source calls and `peak` is their maximum overlap. Compare both total and discovery spreads before attributing a change to overlap.

## Experimental host contract

`ProjectHost.concurrentReads` opts into out-of-order independent reads. Relative siblings share a per-build window of seven speculative reads plus one demand slot. DFS still owns diagnostics, IDs and module order. Node and language-server hosts opt in; open-document notifications alone cannot certify disk state.

For a stable, controlled filesystem snapshot, pass `sourceSnapshot: { token: {}, changed: [] }` on the first build. Retain that token and pass a fresh token with `previous` set to the prior token and `changed` listing **all** affected absolute normalized read paths, including aliases, additions, removals, overlays, resolution inputs and permission or host-state changes. Keep inputs stable throughout the build. Never reuse token identities. A false completeness assertion can return stale results. Omit `previous` after any gap or uncertainty, or omit `sourceSnapshot` entirely. Unmatched baselines, changed roots, entries, configuration or hosts force rediscovery. Only the latest started build may publish cache state; this does not serialize external writes (use `write: false` for concurrent analysis).

Config is always read. After a clean traversal with only relative Virune imports, a matching snapshot can reuse DFS completion order and import targets for no changes or one reachable edit with the same ordered import kinds and specifiers. Edited declarations are validated and rebound to their targets. Structural changes, unknown or multiple paths, package or JavaScript imports, cycles and discovery errors require traversal. `profile.dfsVisits` counts DFS attempts after excluding cycles and already visited modules (including read failures); the fixture requires N/0/0/0. Zero visits does not mean zero work: discovery still prepares module data and the compiler still processes interfaces and checks reuse.

## Incremental Repetition Host discovery

Every build checks reachable modules against the current project root. Package scope uses the same relative path for containment and `node_modules` segment checks. Host discovery still scans every project declaration in order, including duplicates; no candidates are cached.

Compare alternating baseline and modified builds with 100, 500 and 1000 reachable project modules, one declaration each, using side-effect imports and zero or one Host. Measure initial build, unchanged rebuild, one implementation edit and one Host addition or replacement. Check diagnostics and outputs against clean builds. Measure retained heap after GC with the cache live.

Count work separately from timing. Each phase should still visit N modules and N declarations for Host extraction. For these in-root paths, expect N relative path computations in package scope instead of 2N, with no explicit root or module resolution there. Report timing variation separately from these counts; the regular incremental benchmark alone does not exercise Host changes.

## One-shot build comparison

`npm run benchmark:incremental` uses `IncrementalProjectBuilder` throughout. Its `clean` result includes populating an empty cache, including source, interface, configuration, repetition Host and per-module build fingerprints.

On subsequent builds the compiler compares per-entry fingerprint inputs before allocating dependency tuples, serializing them and hashing. It requires the same parse and source hash, configuration digest (including root and interop generation), applicable repetition Host digest, and ordered import slots including unresolved positions, targets, interface hashes and component flags. This retains one snapshot per live cache entry and still scans imports. A matching fingerprint does not bypass diagnostic source checks.

For a star with N modules and one edited leaf, count per-module build fingerprint computations separately from source, interface, configuration and Host hashes. Expect N on an empty cache, 0 unchanged, 1 after a body edit and 2 after a public signature edit (leaf and importer). Measure time without counters and compare retained heap after GC with the cache live, not peak allocation.

For a one-shot comparison, call `buildProject(root, { write: false })` **without** `incrementalCache` on both revisions. This still resolves imports, discovers the Host, checks and emits modules, but skips cache-only fingerprints and their dependency lists. Keep the host, graph, compiler options, Node version and warm-up identical. Compare diagnostics, output paths and emitted contents outside the timed interval and check that all expected modules were built without reuse. Report repeated samples separately from incremental results; do not update `latest.json` with one-shot timings.
