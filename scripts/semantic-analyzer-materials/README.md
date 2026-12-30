# Preflight a separate analyzer image

Can a controller detect changed installed dependencies **before importing the analyzer**? This experiment records the full contents of one dedicated analyzer directory and the on-disk Node executable selected for its controller. The question concerns material identity. A documentation edit counts as a change even if every executable module is identical.

## Trusted setup

1. A provisioner outside the reviewed repository selects an approved, immutable, unpacked analyzer directory and a trusted Node installation. The provisioner must already trust the code of this preflight. Supply a canonical absolute directory with no links. Do not scan a working tree, the subject, arbitrary mounts or a mutable installation.
2. From that trusted environment, call `inventoryExperimentalAnalyzer(root)` in `inventory.mjs`. Retain the full record. Bind its digest to the selected release or image using an independently authorized channel. Neither a digest in a PR nor a self-reported receipt grants authority.
3. In a separate trusted controller using the same Node binary, call `verifyExperimentalAnalyzer(root, expectedSha256)` **before** importing any code from that directory. Supply the externally selected digest. Mismatch or inability to inventory throws. Only a successful comparison returns the complete current record. Never turn a verification failure into an empty semantic diff.
4. If a separate policy permits analysis, use the verified read-only image throughout. Keep this digest alongside the model and reviewed-input identities. It does not change or replace either. Require no credentials or network, separate review inputs, bounded CPU, memory and output, empty environment, fixed runtime flags and containment of module lookup. No workflow, policy or enforcement is implemented here.

The digest covers UTF-8 `JSON.stringify(inventory)` in the given field order. Paths use `/` and ordinal order. Directory names, including empty directories, are significant. Regular file records include relative path, size and SHA-256 of exact bytes. The runtime record includes Node version, platform, architecture, executable size and SHA-256. Checkout location, enumeration order, timestamps and permission bits are excluded.

The experimental limits are 4,096 entries including directories, 32 path components, 1,024 ASCII path characters, 16 MiB total regular bytes and 256 MiB for the Node executable. The implementation limits names to a portable subset, rejects case aliases and Windows device names, and refuses symlinks, multiple hard links, special files and an empty image. It reads files in bounded chunks. These are study limits. They do not provide isolation or a bound on elapsed time.

## Reproduce the local study

Use an independently trusted, clean checkout with locked dependencies. The illustrative selection is for the single-file experiment at `836faea36d619e31e0f6e3c30805a53aa89ebc43`. It assumes the npm layout at that pin. Inspect the listed files in `example.mjs` if dependencies, packaging or reporters change.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node --test scripts/semantic-analyzer-materials/inventory.test.mjs
node scripts/semantic-analyzer-materials/example.mjs
node scripts/semantic-analyzer-materials/measure.mjs
```

Both scripts use a disposable local copy under `.test-tmp`. Neither imports the selected analyzer or installs dependencies. The example emits a full inventory and digest. The benchmark applies the fixed path and byte edits in `drift-v1.json`, one at a time, restores the original materials and checks the result against the initial inventory. The controls project different path sets from this inventory, so do not use this shared runner for timing the methods separately.

- `reviewFiles` covers the files named by the existing single-file review model at the pin, holding versions constant. It compares selected bytes and paths. Its digest is not a substitute for the review model ID.
- `jsAndJson` covers all regular files with .js, .mjs, .cjs and .json suffixes.
- `full` uses the entire example inventory. Positive interventions change bytes or file/directory names. Identical rewrites and timestamp changes are negative controls.

The original Linux x64, Node 24.22.3 run included 768 files in 91 directories, totaling 4,735,206 bytes. The controls detected 23 and 65 of 93 interventions respectively. Full inventory detected all 93. All three left 12 controls unchanged. Separate checks of unsupported layouts are excluded from these counts. Two fresh builds on the same platform produced identical inventories. A different Node version, platform, build or set of installed file bytes can legitimately change the result.

## Boundaries

This does not prove a particular module was loaded, authenticate a build, cover shared system libraries or environment settings, or make a mutable directory safe to use. It does not establish that the chosen files suffice on other inputs. An already compromised controller could produce arbitrary results. Node can search parent directories during [ES module resolution](https://nodejs.org/docs/latest-v24.x/api/esm.html#resolution-algorithm-specification). Package metadata affects [entry points and interpretation](https://nodejs.org/docs/latest-v24.x/api/packages.html). The host must prevent other sources and replacement between preflight and execution.

The [npm lockfile](https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json/) records package artifacts. Installed bytes are a separate observation. [SLSA provenance](https://slsa.dev/spec/v1.2/build-provenance) also describes parameters, dependencies and the build platform. This measurement alone cannot provide that provenance. No Stable contract or change to existing analyzer, review or snapshot identities is proposed.
