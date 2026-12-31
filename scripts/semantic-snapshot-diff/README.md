# Compare two experimental v1 snapshots

This local experiment takes two freshly produced [Snapshot v1](../../packages/compiler/src/semantic-evidence/snapshot.ts) records. It neither discovers project roots nor runs a compiler on the reviewed sources. Use the same independently selected, trusted analyzer and model on both sides. The two model arguments are **external** to v1 and must come from the trusted producer. A matching digest does not authenticate the producer, prove freshness, validate a cache or grant authority to a workflow.

After `npm run build`, give the CLI two compact records on standard input, base first, separated by LF with an optional final LF. Each record must be the exact UTF-8 encoding of `serializeExperimentalSemanticSnapshot`. Use lowercase 64-hex digests. Keep JSON in a file, away from workflow commands and shell interpolation.

```sh
node scripts/semantic-snapshot-diff/cli.mjs "$BASE_MODEL" "$HEAD_MODEL" < pair.jsonl > evidence.json
node scripts/semantic-snapshot-diff/cli.mjs "$BASE_MODEL" "$HEAD_MODEL" --summary < pair.jsonl
node --test scripts/semantic-snapshot-diff/compare.test.mjs
```

A local fixture using the existing demo producer follows. The label below identifies only this smoke test. In real use bind the trusted semantic model, profile, configuration and analyzer inventory independently of the reviewed tree. The demo inventory has its own limitations, including a lockfile as dependency identity.

```sh
BASE_MODEL=$(node -p "require('node:crypto').createHash('sha256').update('local-demo-v1').digest('hex')")
HEAD_MODEL="$BASE_MODEL"
node --input-type=module > pair.jsonl <<'NODE'
import { buildDemoIdentity, snapshotDemoSource } from './scripts/demo-semantic-evidence.mjs'
import fixture from './scripts/fixtures/semantic-evidence/starter-v1.json' with { type: 'json' }
const identity = buildDemoIdentity()
for (const name of ['external-call', 'unknown-callee']) {
  process.stdout.write(JSON.stringify(snapshotDemoSource(fixture.sources[name], identity)) + '\n')
}
NODE
node scripts/semantic-snapshot-diff/cli.mjs "$BASE_MODEL" "$HEAD_MODEL" --summary < pair.jsonl
```

The example should be partial. The direct Network observation in the base has no counterpart in the head. The head does not model all calls, so the missing observation cannot establish removal.

## Output

The versioned experimental result keeps both validated records, their exact hashes and the local comparator inventory. The summary identifies the JSON by SHA-256 without the final LF. Recover each original canonical string by applying the v1 serializer to the parsed record's `base` or `head`. JSON escaping on the wire can differ. Do not paste source-controlled strings into terminal output, workflow commands, Markdown or shell commands.

- `complete` is relative to two reported project-wide, equally scoped, nonempty, fully modeled enumerations. The producer is responsible for their validity. Any limited scope, limited dimension, empty enumeration, scope difference or unknown non-source input impact yields `partial`. Neither status implies safety or unchanged behavior.
- Different models, analyzers, language versions, platforms, profiles, configurations, standard libraries or runtimes are `incompatible` in this experiment. Dependency, project and interop manifest changes remain inputs and carry unknown impact. A source digest can change without a modeled change.
- Invalid or missing input, mismatched derived coverage, unsupported encodings and a different snapshot for the same model and closure are `incomplete`. An incomplete or incompatible result has `comparison: null` and exits 1. A successfully delivered comparison exits 0, including a partial one. No acceptance policy is implied.
- Root names match exactly. Each side has an [RFC 6901](https://www.rfc-editor.org/rfc/rfc6901) pointer or null. An unpaired root is only `head-only` or `base-only` unless the opposite side reports nonempty project-wide enumeration with matching included classes. No inferred rename. Paired roots retain the implementation sentinel separately.
- Every dimension has `stateChanges` naming changes in coverage, reasons, assumptions or source ranges. Array dimensions use zero-based indices into the named dimension under the corresponding root pointer. `baseOnly` and `headOnly` include all one-sided observations. `removed` can repeat the base indices only when head absence is modeled. `added` works in reverse. Otherwise that direction is null. An empty list says only that no such observed difference was found. Presence on both sides excludes a gain or loss of that particular member even under partial coverage.
- ABI uses exact tuples. Direct and transitive sets are independent, so the same requirement can appear in both. Interop membership uses the specifier and `details` compares shared tiers and assumptions separately. An unknown tier cannot establish a tier transition. For panic and discard, a reported yes is positive and only a modeled no is negative. A change involving an unresolved observation is never counted as a confirmed transition.

## Limits

1 MiB per record, plus framing. Before invoking the v1 validator, sum included × excluded class counts and direct × transitive effect counts per root. A sum over 4,000,000 per record declines the comparison to bound the validator's membership checks. Output can be larger than the inputs. Preserve the entire artifact or fail the consumer. A supervising process must also handle timeout, out-of-memory, missing output, short writes and bad exit codes as failures. This CLI is offline tooling for controlled inputs. It does not implement required CI, cache validation, a stable schema or a migration mapping.
