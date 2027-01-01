# Public callable snapshot experiment

The question is whether a **checked callable type** changed at the same source path and declared function name. This is not a compatibility verdict or a complete public API. Only the checked local public function declarations reached by the configured entry participate. The scope stays partial, including when no roots are observed.

## Run the fixed corpus

Use a trusted build, with Node 24.22.3 for the original observation.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node --test scripts/semantic-project-inputs.test.mjs scripts/semantic-project-snapshot.test.mjs
node scripts/measure-semantic-project-snapshot.mjs
```

The last command reads fixed data. The labels are joined after all observations. Four P cases calibrated the experiment. Of 50 T cases, 46 have binary callable-type expectations, two are intentionally unpaired, and two were designed to be rejected. These are related, AI-authored synthetic cases. The checked display is a baseline on the same inputs. This shared runner does not estimate separate process costs.

## Read the evidence

`snapshotExperimentalEntry(entries)` consumes logical path and byte pairs via the bounded experimental entry host. Use an explicit `virune.json`. The returned envelope keeps the consulted inventory, a local model digest and the v1 snapshot. The controller must select a trusted immutable analyzer and input scope separately. Hashes alone cannot verify an installation. No local absolute paths, time, arena indices or compiler objects are part of the snapshot.

For paired roots, inspect `dimensions.publicAbi` on **both** sides. If both report modeled coverage, compare `publicAbi[0].signature` as a whole. It encodes a post-order graph with indices local to each record. Nodes include ordered arguments and results, nested function shape, async flags, function binder count, type-variable slots, sorted declared effects, container structure and checked nominal owners. Repeated structural subtrees share a node. Resolved transparent aliases project to their target. Unknown or unsupported types keep the root and a reason. No prefix is reported as a complete signature. All other dimensions are explicitly unknown.

Compare the declaration hash separately. The source interval uses half-open UTF-16 offsets and includes attributes. Adding space under an attribute can change this digest without changing the type. A private helper can change while every public declaration retains its digest. Unpaired rows say only which side was observed. They cannot establish project-wide additions, deletions or renames. Check failures, budget failures and incompatible models cannot establish equality.

## Pinned supplemental inputs

The following **external measurements** are separate from the bundled synthetic runner. Use Git object reads, without executing builds, manifests or programs from historical revisions. Set `GIT_NO_REPLACE_OBJECTS=1`, enumerate `git ls-tree -rz <sha>:selfhost/mvp` and retain only mode 100644 blobs named `virune.json` or matching `src/**/*.virune` (including direct children). Read the recorded object IDs with `git cat-file --batch`. Preserve bytes, root-relative names and the same trusted analyzer across both sides. Pass each set of entries to the producer above.

| group | PR | exact base | exact head |
| --- | ---: | --- | --- |
| history | 938 | `d75167a96e9243b2bbb3965a712cd06006b8bc0e` | `5bf1be35537c09d22cd81a7433aa1bffc357d814` |
| history | 937 | `d1415f6de417bd5d4bb0012fed288f7acf7082bd` | `9f9d819357d3f695179b70790de40271996cf14e` |
| history | 927 | `3c10c5ebca8e03546652d2fa30d3d19870d9b096` | `2548a4481fad20124c9af62ad36b9ef8178b1fb3` |
| history | 919 | `6ec836e13a606d4cca35fdba49309eadfedbd2b1` | `849f3c39ee17e585b6c44ecb1ab1b7823dd18cb3` |
| history | 881 | `b9dad451e65cd3ef325244051fcc5ffd4554f955` | `4ea14a7ba9726b994d935fb8805c607375781231` |
| history | 874 | `dd83eb33901897a4dc6b1d6057f897669f066df9` | `f21af9b8de29683b29960bb9f4932f82cd13d6c3` |
| history | 871 | `70a03d87f980d266d6521fe66a1e977f95e324ba` | `7922869ffe2150834fe664b1f55d45aa79deddbd` |
| history | 869 | `860caebabc55f5c210e6d8962d9149f5b4efeb42` | `9cf5acfd144188e028e871a4f5d10213afaffc2b` |
| history | 796 | `6213b6cef748548f7e9d1e6ceae763a54b2ed5ba` | `6acf541bd9b2ff3df663c0d04a0127960cc2a4fd` |
| history | 787 | `c0125d428ac5dfd555889f11b8c85cfe9f62d3bc` | `0b2d630486cee00b4a461d73105dad0a4aadf481` |
| history | 776 | `b3aa53acd502c4099e193ca3ef90ae354b1e851a` | `338bef1faf598bfb00201d78fcee47ab4d208f71` |
| history | 773 | `c91b9f2f164ca3b43bf32538139f02bdbb40b8cb` | `4f69ab99a331bea509bdf52091340516826d39b7` |
| history | 768 | `2fd0483b5552c30562b76294e8a9bc28b64076db` | `815674200bb41899c9327723e58db8a122928e66` |
| history | 747 | `9e268098c7d9db37650162738bd5d8fd1d7aba5c` | `1d05869bdd950ae6a237183dd2a86eb1445cd1bc` |
| history | 743 | `5cd51cf75a57208b42b60406847ed01bc7554b49` | `c5955bfb58a15b1d00e9f3a2b5d086208155062c` |
| history | 275 | `b7a5aa43fe088f6641bc8f4d8dad5d4e241938d7` | `7109040dcdf9ea26e7f55eb2d227ef2eed639a60` |
| prior control | 836 | `1d1a6d6d088d70d24a0ed40566bf9c62cc00c7fa` | `8a092a99f8bf0cd1cfb69033414c534f9c7f807a` |
| prior control | 866 | `2c0331288c072ac1f6ad0f01e6188e6520cf6868` | `a9c2d6a456af6f205c4959bb14bd41ee9cf3cb73` |
| later control | 1124 | `836faea36d619e31e0f6e3c30805a53aa89ebc43` | `1eb8c3f504cf32489b2e55ec310d838832a781f5` |

The history sample took the first 16 first-parent changes starting at 938 touching a line beginning with `pub fn` or `pub async fn`, skipping two previously studied controls. Compare source headers by path and name, and label one-sided membership before scoring. Inspect 836 and 866 separately for a changed argument list and formatting edits. These source checks are incomplete for indirect or multiline changes. The last control arrived after the first study.

For a separate seeded experiment use `836faea36d619e31e0f6e3c30805a53aa89ebc43` for all four trees. Use the same source rules in `selfhost/kernel` (kernel), `selfhost/mvp` (mvp) and `examples/user-directory` (user). For hello use root `virune.json` and `examples/hello.virune`. Select up to eight lines per tree matching `^pub fn (\w+)\(`, by ascending SHA-256 of the UTF-8 string `seeded-v1/<short name>/<path>#<name>`. Preserve all four variants of each selected declaration, including rejected and unobserved cases. Apply each edit in isolation with no caller changes.

1. Insert `async ` before `fn`. Expect a type change.
2. Insert `<EvidenceT>` before the first opening parenthesis. Expect a type change.
3. Add a second space after `fn`. Expect no type change.
4. Insert an LF immediately before the header. Expect no type change.

The original paired harness checked each side separately for display and snapshot, up to four builds. It allowed 45 CPU seconds and 80 wall seconds per process. A **supplemental** run repeated all 32 mvp edits with 120 CPU seconds and 180 wall seconds, preserving the first failures. Both used a 2 GiB V8 old-space target and 4 GiB address-space cap. Compare the same successful observations with reversed entry order, a separate build and a changed locale. Separately time one fresh process per method, tree and repetition to estimate the single-check cost. Raw one-line changes and the checked display answer different questions. Do not treat agreement on these artificial edits as a measured improvement in human review.
