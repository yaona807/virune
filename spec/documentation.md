# Documentation Comments

[日本語版](documentation_ja.md)

## `[documentation.kinds]` Comment kinds

Virune distinguishes three line-comment forms:

```virune
// Ordinary comment
/// Documentation for the following declaration
//! Documentation for the current source module
```

`///` means exactly three slash characters followed by any character other than `/`. `////` is an ordinary line comment.

## `[documentation.module]` Module documentation

A group of consecutive `//!` lines documents the current source module. The group must appear at the start of the file, before any import, attribute, declaration, or other comment. Leading whitespace and blank lines are allowed. A source module may have only one such group.

## `[documentation.declaration]` Declaration documentation

A consecutive group of `///` lines documents the next supported declaration. `///` must be the first non-whitespace content on each line. Blank lines and declaration attributes may appear between the group and the declaration. An ordinary comment or any other token ends the association.

Documentation comments may be attached to:

- functions;
- records and record fields;
- enums and enum variants;
- newtypes and type aliases;
- top-level `let` and `const` declarations;
- extern blocks and extern functions.

They cannot be attached to imports, tests, parameters, local variables, statements, or expressions. An unattached or unsupported documentation comment is a compile-time error.

## `[documentation.normalization]` Text normalization

Remove the marker from each line, then remove at most one ASCII space immediately after it. Join the remaining lines with LF and remove empty documentation lines from the beginning and end.

## `[documentation.markdown]` Markdown

Documentation text is CommonMark 0.31.2-compatible Markdown. Official tooling does not render raw HTML.

## `[documentation.semantics]` Compilation semantics

Documentation does not affect name resolution, type checking, JavaScript emission, or Runtime ABI.

## `[documentation.diagnostics]` Diagnostics

| Code | Condition |
|---|---|
| `L0010` | A `///` group is not attached to a supported declaration. |
| `L0011` | A `//!` group is not at the beginning of the file. |
| `L0012` | A `///` group targets an unsupported construct. |
| `L0013` | A module or declaration has multiple documentation groups. |
