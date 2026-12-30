# Incremental Repetition Host discovery

Every build checks reachable modules against the current project root. Package scope uses the same relative path for containment and `node_modules` segment checks. Host discovery still scans every project declaration in order, including duplicates; no candidates are cached.

Compare alternating baseline and modified builds with 100, 500 and 1000 reachable project modules, one declaration each, using side-effect imports and zero or one Host. Measure initial build, unchanged rebuild, one implementation edit and one Host addition or replacement. Check diagnostics and outputs against clean builds. Measure retained heap after GC with the cache live.

Count work separately from timing. Each phase should still visit N modules and N declarations for Host extraction. For these in-root paths, expect N relative path computations in package scope instead of 2N, with no explicit root or module resolution there. Report timing variation separately from these counts; the regular incremental benchmark alone does not exercise Host changes.
