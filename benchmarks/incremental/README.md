# Project build measurements

`npm run benchmark:incremental` uses `IncrementalProjectBuilder` throughout. Its `clean` result includes populating an empty cache, including source, interface, configuration, repetition Host and per-module build fingerprints.

For a one-shot comparison, call `buildProject(root, { write: false })` **without** `incrementalCache` on both revisions. This still resolves imports, discovers the Host, checks and emits modules, but skips cache-only fingerprints and their dependency lists. Keep the host, graph, compiler options, Node version and warm-up identical. Compare diagnostics, output paths and emitted contents outside the timed interval and check that all expected modules were built without reuse. Report repeated samples separately from incremental results; do not update `latest.json` with one-shot timings.
