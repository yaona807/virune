# Bounded single-file analysis on Linux (experiment)

For #246 and #213. Can we run the existing single-file comparison with a separately approved image and hard limits on its worker, preserve the reporter bytes and avoid accepting a partial write? This is an optional **local** experiment. It installs no CI check and makes no review or integration decision.

## Boundary

1. A trusted controller outside the reviewed repository chooses the current Git objects, exact file and subject. Extract only two buffers, each at most 65,536 bytes. Do not mount a PR checkout, discover modules in it, run its scripts or let it select an executable, reduction, policy, image, digest or waiver.
2. Provision an immutable, dedicated analyzer tree as in the [material inventory experiment](../semantic-analyzer-materials/README.md). Approve the inventory digest independently. The launcher, Node installation, OS, shared libraries, `/usr/bin/prlimit`, scratch parent and any external controls have to be separately trusted. Copying the target's own digest cannot provide authority. Keep the image read-only for the entire operation. Local temporary examples assume no concurrent writer.
3. Run the controller with **no credentials**, a private writable local temporary directory outside the image, network access denied by the host and an outer wall time, total memory and process budget. Terminate and clean up the entire job on controller failure. The synchronous launcher is intended for one job in a disposable worker. Its own timer covers the reporter command, excluding preflight, cleanup and the rest of the controller. Its `finally` block cannot clean up after an external kill.
4. From this separately trusted copy, call `runExperimentalBoundedComparison(image, approvedSha256, baseBuffer, headBuffer)` in `launch.mjs`. The controller checks the inventory **before** launching the reporter. After verification it writes two private inputs with fixed names. An optional fifth object may only reduce the limits below. It must come from trusted configuration. No caller-provided program, command string, path to a reviewed file, module, or environment variable becomes a worker option.
5. On `partial`, preserve `reportBytes` as an unmodified JSON artifact. Keep its model and input identities alongside the approved inventory and exact budgets. The report can contain source-controlled strings including workflow commands. Do not print it, interpolate it into shell or Markdown, or send raw bytes to a workflow command channel. Use a fixed output location in a separate store. On `incomplete` there is only a fixed reason and no report. An outer timeout, crash, missing result or malformed result must be handled as incomplete even if the process returned zero.

This worker answers one neutral-platform `read()` question. It does **not** bind a Git revision, discover all roots, assign a group change to a PR, replace [the attribution experiment](../bind-semantic-evidence.mjs), or fix limitations of [the underlying demo](../demo-semantic-evidence.mjs) such as version provenance. Actual integration still needs a trusted, current selection, separate review and candidate subjects, and fresh recomputation without untrusted caches. Evidence is independent of any decision or enforcement.

## Limits and non-claims

| Worker setting | Default ceiling |
| --- | ---: |
| elapsed `wallMs` | 30,000 |
| CPU `cpuSeconds` | 15 |
| virtual address space `addressMiB` | 4,096 |
| V8 old space `oldSpaceMiB` | 256 |
| captured output `outputBytes` | 8,388,608 |
| open descriptors | 128 |
| regular file growth, core dumps | 0 |

The [Linux launcher](https://man7.org/linux/man-pages/man1/prlimit.1.html) sets both soft and hard [process limits](https://man7.org/linux/man-pages/man2/getrlimit.2.html) before executing the single worker. AS bounds virtual mappings, including V8 reservations. It is not measured resident memory. For aggregate RAM and subprocess limits use an outer facility such as a [cgroup](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory-interface-files). Use a network-isolated job. Neither the Node [permission model](https://nodejs.org/docs/latest-v24.x/api/permissions.html) nor a [syscall filter](https://docs.kernel.org/userspace-api/seccomp_filter.html) alone is a sandbox.

The worker has an empty environment, no shell, closed input, Node read grants only for the verified image and two files, no add-ons, no write/child/worker grants and no evaluated subject JS or FFI. [Process results](https://nodejs.org/docs/latest-v24.x/api/child_process.html#child_processspawnsynccommand-args-options) are checked for errors, signal, status, stderr and length. Verify the pinned reporter's pretty JSON including its final newline, expected reporter digest, required comparison and snapshot envelopes, root, scope and both source digests. Missing required envelopes are incomplete. This is a structural wire check on a trusted producer, not complete schema authentication or a verification of the reported facts. A signal alone cannot diagnose OOM or attribute a failure to a particular limit.

## Reproduce

Use a clean trusted build, Linux x64, Node 24.22.3 and util-linux 2.41.5. Provide the outer controls above. Do not apply the single-process limits in the table as the whole benchmark budget. The reference imports the normal trusted checkout. Only the launcher is designed to avoid importing the measured image. The local example selects and hashes a temporary copy from the trusted build, never an edited tree.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
dir=scripts/semantic-bounded-analyzer
node --test "$dir/launch.test.mjs"
node "$dir/measure.mjs"
node "$dir/boundaries.mjs"
node "$dir/boundaries.mjs" --reverse
```

The measurement emits structured status, summaries and digests. Check `unmet` even when it exits successfully. It measures the experiment, not merge eligibility. `cases.mjs` was fixed in b9dbc3ffb61a66422249f53767e5ea7c35ad1812. SHA-256 over the JSON stringification of valid, invalid, tight and sensitivity arrays concatenated in that order was `ac445d731834db8c9686aa2cc24baa375cbe51a345f23d714faf4dfae74e937f`.

## Results on the pinned build

- The nine starter pairs and eight of nine additional intended positives yielded **17** complete reporter byte sequences (204,015 bytes total), all with partial scope. These matched direct captures and the reserialized report extracted from the existing bound review experiment. **One failed assignment remains**. The V8 case ID denotes a one-line Unit body missing a statement terminator (L0002). Both reference and launcher rejected it. The separate multiline test is outside scoring.
- Ten negative inputs include errors, invalid UTF-8, a different root, two public declarations and either file over budget. No report escaped. Tight budgets separately yielded one deadline, two output-limit refusals (stdout and stderr) and one interruption with a 64 MiB address space. A sensitivity screen with 1 GiB AS also stopped. Both 1 CPU second controls and a 16 MiB old-space control completed with exact bytes on this host. These outcomes near thresholds can vary.
- A separate controlled Node process read back the hard and soft Linux settings, a zero-length environment and denied write, child and worker grants. A bounded CPU calibration stopped at the 1 second setting. The local harness additionally denied network sockets. The observation does not certify the host or every worker syscall.
- In the supplemental `boundaries.mjs` screen one opaque target was referenced 1, 8, 32, 128, 512, 1024 and 2048 times. Head sizes were 204 to 45,238 bytes. Outputs ranged from 11,284 to 954,088 bytes. At the exact measured byte limit all seven outputs matched. One byte less gave seven explicit refusals. A clean build with reversed case order reproduced these results. At 1 CPU second the 2048-reference case completed in one run and was interrupted in the other. Never treat a timeout as evidence of absence.
- No success was inferred from an exit code alone. The local execution environment also produced an empty stdout with zero status during a pilot. The dedicated test rejects it along with deliberately incomplete or misbound records, including a missing final newline.

## Supplemental cost study

On the parent image `4474dd50841ba09520130d36702b68a192504527`, all three methods used the same preapproved materials and reporter. Each case and method ran in its own controller process, sequentially. A used the existing worker flags and direct output checks. B added full inventory verification on every launch. C used `launch.mjs`, including stricter output checks. Order all 18 assigned positive IDs by ascending SHA-256 of the ASCII ID and order the methods `plain`, `trusted`, `limited` by SHA-256 of `ID:method` inside each block. Repeat in reverse on an independently provisioned identical image. Include V8 in costs. Run the 18 nonpositive/limit cases once with C in each pass. The laboratory outer bounds were 45 CPU seconds per process, 4 GiB AS and 65 s elapsed per job.

| Median including controller startup | Elapsed seconds | CPU seconds | Peak RSS KiB |
| --- | ---: | ---: | ---: |
| A direct | 0.848 / 0.900 | 1.072 / 1.174 | 67,462 / 67,022 |
| B preflight + direct | 1.063 / 1.089 | 1.310 / 1.394 | 66,880 / 67,500 |
| C preflight + limits | 1.034 / 1.083 | 1.323 / 1.379 | 67,350 / 67,692 |

All 72 outcomes per pass matched by status and output digest or failure reason. In separately timed calls excluding controller startup, the median paired B−A elapsed differences were +170 and +197 ms. Corresponding C−B differences were +13 and −11 ms. C adds both limits and output checks. There is no reliable speed advantage here. Treat these as small cold-process observations on one machine and the Linux dependency as a maintenance cost. Keep the launcher experimental, behind independent containment.
