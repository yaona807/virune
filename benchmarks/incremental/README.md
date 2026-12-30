# Project build measurements

`npm run benchmark:incremental` uses `IncrementalProjectBuilder` throughout. Its `clean` result includes populating an empty cache, including source, interface, configuration, repetition Host and per-module build fingerprints.

On subsequent builds the compiler compares per-entry fingerprint inputs before allocating dependency tuples, serializing them and hashing. It requires the same parse and source hash, configuration digest (including root and interop generation), applicable repetition Host digest, and ordered import slots including unresolved positions, targets, interface hashes and component flags. This retains one snapshot per live cache entry and still scans imports. A matching fingerprint does not bypass diagnostic source checks.

For a star with N modules and one edited leaf, count per-module build fingerprint computations separately from source, interface, configuration and Host hashes. Expect N on an empty cache, 0 unchanged, 1 after a body edit and 2 after a public signature edit (leaf and importer). Measure time without counters and compare retained heap after GC with the cache live, not peak allocation.

For a one-shot comparison, call `buildProject(root, { write: false })` **without** `incrementalCache` on both revisions. This still resolves imports, discovers the Host, checks and emits modules, but skips cache-only fingerprints and their dependency lists. Keep the host, graph, compiler options, Node version and warm-up identical. Compare diagnostics, output paths and emitted contents outside the timed interval and check that all expected modules were built without reuse. Report repeated samples separately from incremental results; do not update `latest.json` with one-shot timings.
