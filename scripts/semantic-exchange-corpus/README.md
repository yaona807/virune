# Public exchange corpus v1

This opt-in corpus asks two questions about a public supplier, a receiver and a fixed one-line forwarding client. Every pair is synthetic and AI-authored. Use a trusted, built Virune checkout with its lockfile and Node 24. The experiment reads only fixed inputs and the analyzer installation. It does not run either program or produce executable output.

The TypeScript arm needs child process permission and a private temporary directory. It runs the repository's TypeScript 6 command-line compiler three times, once each for the producers, clients and assignment probes. Each case and side has its own external modules with relative imports inside one directory. Do not add global declarations or cross-case references. Only the producer run writes declarations, and only valid producer results count. The other two passes use `noEmit`. The `reads` field for TypeScript records the participating files reported by `--listFiles`, including standard library inputs. It cannot attest every file-open operation. Unrecognized compiler output aborts the run.

```sh
node --test scripts/semantic-exchange-corpus/measure.test.mjs
node scripts/semantic-exchange-corpus/measure.mjs public reserved
node scripts/semantic-exchange-corpus/measure.mjs modules reserved
node scripts/semantic-exchange-corpus/measure.mjs local reserved
```

Use `pilot` for the four calibration pairs or `reserved` for the 40 evaluation pairs. An optional third argument restricts the variant to `virune`, `structural`, `brand` or `witness`. Use only `virune` with `modules`. The last two layouts were specified after an import limitation appeared during calibration. Keep the three results separate.

| Layout | Scope |
| --- | --- |
| public | Import the published surface. The two functions refer to imported types. Current Virune can reject the producer itself with L4011. |
| modules | Check just the two Virune modules that declare the functions using the entry and an additional entry. Skip the re-export surface and the client. |
| local | Place the public functions and transparent aliases together. Keep imports under role-specific names. Append the unchanged forwarding declaration only for the client check. |

## Inputs and obligations

`cases.json` contains an ID and two maps. The base overrides a north issuer, north receiver and single Permit. The patch overrides that base. `sources.mjs` builds both source trees with a separate client input. Use `materialize(id, variant, layout)` to inspect them. The tests pin the two source registries, including all four language variants. The modules layout reuses the original source bytes.

`expectations.json` gives the independent source-level rationale and two labels per ID. The application requires nominal identities even when another language would normally accept structural compatibility. The rules follow the Virune [type](../../spec/types.md) and [module](../../spec/modules.md) specifications. See [TypeScript compatibility](https://www.typescriptlang.org/docs/handbook/type-compatibility.html) and [unique symbols](https://www.typescriptlang.org/docs/handbook/symbols.html).

- **mismatch** asks if a matching pair now differs in the kind, defining identity or nested position of a nominal type between the result of `supply` and the first parameter of `receive`. Transparent aliases do not introduce an identity. An unused nominal generic argument still matters. Primitives, fields, other parameters and bodies are outside this question.
- **rejected** asks if the same client stops checking under the application requirements. Include arity, non-nominal changes and missing exports. An invalid producer makes this unavailable. A client that still checks can return the wrong result.

`yes` and `no` are ordinary binary labels. `unpaired` means the selected position lacks a counterpart. `unavailable` means the producer cannot be checked. A method can also return `unknown`. An invalid producer or base client cannot count as a detected client failure. Count errors on the client's own source only. When adding new pairs, retain the original version, declare the expected obligations and reasoning before analysis, and record any input correction as another case or version.

## Interpret the JSON

Every run includes a local analyzer inventory, source digests, read sets, diagnostics, available evidence, per-method observations and totals. The inventory cannot establish trust in the installation. Rows keep the full TypeScript declaration of the selected surface and digests for the other generated declarations. The recorded sizes are UTF-8 source bytes. In `local`, the client entry is a fragment added only to the client build.

- `line` and `display` compare the receiving declaration line and checked function display across versions.
- `receivedDelta` and `suppliedDelta` compare nominal slots on just one side of the exchange across versions.
- `originJoin` compares both selected endpoints within each version. It requires a matching base and removes only the outer role from the positions. `displayJoin` uses checked slot displays instead and declines if the base displays do not match.
- `declaration` compares the emitted receiver declaration file, or the combined file for `local`. TypeScript runs in strict mode with ES5 standard types. The structural variant uses ordinary records. The brand adds a unique symbol per record. The witness also consumes and returns each generic argument in that property.
- `client` additionally sees the actual forwarding code. Different inputs mean that its cost and answers are a separate control.
- `assignment` is a post-hoc control on the two positions without the client. TypeScript assigns a declared `ReturnType<typeof supply>` value to `Parameters<typeof receive>[0]` in a separate module. Virune uses the existing checker's assignment relation and declines to pair type IDs from different arenas.

TP, TN, FP and FN count answered binary questions. Include `noAnswerOn-yes` in the positive denominator for recall. Count both no-answer bins when computing unknown rates. Labels outside the binary question have their own transition counts. One source pair appearing under several methods, questions or layouts is still one pair. No method measures human performance, guarantees runtime compatibility or decides a merge.
