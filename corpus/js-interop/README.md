# JavaScript interop corpus

This test corpus uses representative npm package APIs to validate Virune's three tiers of JavaScript interoperability. Package versions are pinned.

- Tier 1: conservative direct facade.
- Tier 2: compiled TypeScript adapter.
- Tier 3: unsafe escape hatch for untyped or dynamic APIs.

The corpus intentionally includes ESM, CommonJS with separate `@types`, generic overloads, foreign object handles, Promise values, conditional types, and callback-heavy APIs.
