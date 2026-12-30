# Incremental project builds

Run `npm run build` first. Set `VIRUNE_BENCHMARK_OUTPUT` to a scratch JSON path when running `node scripts/benchmark-incremental.mjs` to avoid replacing `latest.json`. Compare medians from repeated processes with the same Node version and sizes (default 100, 500, 1000). The fixture owns all files and supplies complete changes; these warm timings do **not** represent untracked disk builds.

`milliseconds` measures the experimental builder call. `profile` separates configuration and setup, discovery (source I/O, parsing, resolution and policy), interfaces, and checking/emission including reuse and result assembly. `sourceReads` counts attempted module reads including retries, not configuration or package metadata. The fixture requires N/0/1/1 reads for cold, unchanged, body edit and signature edit respectively.

## Experimental host contract

`ProjectHost.concurrentReads` opts into out-of-order independent reads. Relative siblings share a per-build window of seven speculative reads plus one demand slot. DFS still owns diagnostics, IDs and module order. Node and language-server hosts opt in; open-document notifications alone cannot certify disk state.

For a stable, controlled filesystem snapshot, pass `sourceSnapshot: { token: {}, changed: [] }` on the first build. Retain that token and pass a fresh token with `previous` set to the prior token and `changed` listing **all** affected absolute normalized read paths, including aliases, additions, removals, overlays, resolution inputs and permission or host-state changes. Keep inputs stable throughout the build. Never reuse token identities. A false completeness assertion can return stale results. Omit `previous` after any gap or uncertainty, or omit `sourceSnapshot` entirely. Config and package exports are still read and the graph traversed. Unmatched baselines, changed roots, entries, configuration or hosts force rediscovery. Only the latest started build may publish cache state; this does not serialize external writes (use `write: false` for concurrent analysis).
