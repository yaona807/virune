# Incremental project builds

Run `npm run build` first. Set `VIRUNE_BENCHMARK_OUTPUT` to a scratch JSON path when running `node scripts/benchmark-incremental.mjs` to avoid replacing `latest.json`. Compare medians from repeated processes with the same Node version and sizes (default 100, 500, 1000). The fixture owns all files and supplies complete changes; these warm timings do **not** represent untracked disk builds.

`milliseconds` measures the experimental builder call. `profile` separates configuration and setup, discovery (source I/O, parsing, resolution and policy), interfaces, and checking/emission including reuse and result assembly. `sourceReads` counts attempted module reads including retries, not configuration or package metadata. The fixture requires N/0/1/1 reads for cold, unchanged, body edit and signature edit respectively.

## Cold-build comparison

After `npm run build`, run `node scripts/benchmark-incremental-cold.mjs`. This separate experiment prints JSON to stdout, removes its temporary projects and never writes `latest.json`. Allow time for 225 sequential Node processes. For each size (100/500/1000 including main) it uses a star, a single chain and a shared graph (floor(sqrt(N)) branches, one common leaf and evenly distributed private leaves). Compare hosts **within** a size and shape, not across different import workloads.

Each of five rounds rotates the starting host by one position. `serial` disables speculative reads; `io2`, `io4`, `io8` enable them on an otherwise equivalent UTF-8 filesystem host. The caps apply to outstanding source `readFile` calls, not the compiler's lookahead window, libuv threads or physical disk operations. `standard` uses the compiler's own host without a cap. All cases instrument Node's promise-based file reads inside the disposable child only, counting after queue admission and excluding configuration. Instrumentation and queuing cost are included.

Each process times its first builder call (`first`) and then one more with a **new** builder (`warm`), not a cache hit or a steady-state estimate. Startup, compiler import, fixture creation, builder construction and validation are excluded. OS file caches are not flushed. Every build must read and emit N modules without errors. Ordered paths/IDs, emitted paths and outputs, and project/module diagnostics are compared by SHA-256 to the first serial build on the same files.

Each summary metric is `[minimum, median, maximum]` across five samples. `totalMs` and the four profile phases are milliseconds; `sourceReads` is the compiler count, `reads` counts actual source calls and `peak` is their maximum overlap. Compare both total and discovery spreads before attributing a change to overlap.

## Experimental host contract

`ProjectHost.concurrentReads` opts into out-of-order independent reads. Relative siblings share a per-build window of seven speculative reads plus one demand slot. DFS still owns diagnostics, IDs and module order. Node and language-server hosts opt in; open-document notifications alone cannot certify disk state.

For a stable, controlled filesystem snapshot, pass `sourceSnapshot: { token: {}, changed: [] }` on the first build. Retain that token and pass a fresh token with `previous` set to the prior token and `changed` listing **all** affected absolute normalized read paths, including aliases, additions, removals, overlays, resolution inputs and permission or host-state changes. Keep inputs stable throughout the build. Never reuse token identities. A false completeness assertion can return stale results. Omit `previous` after any gap or uncertainty, or omit `sourceSnapshot` entirely. Config and package exports are still read and the graph traversed. Unmatched baselines, changed roots, entries, configuration or hosts force rediscovery. Only the latest started build may publish cache state; this does not serialize external writes (use `write: false` for concurrent analysis).
