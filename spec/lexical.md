# Lexical Structure

[日本語版](lexical_ja.md)

## `[lexical.encoding]` UTF-8
Virune source files are UTF-8. Identifiers use ASCII letters, digits, and underscore; an identifier cannot start with a digit. `$` is reserved for compiler-generated identifiers.

## `[lexical.comments]` Comments
`//` starts an ordinary line comment. `///` documents the following declaration, while `//!` documents the current source module. `////` remains an ordinary line comment. See [Documentation comments](documentation.md).

## `[lexical.statement-end]` Statement termination
Semicolons are not tokens. Hard line breaks end statements. Line breaks inside parentheses or brackets, after commas, or next to continuation operators are soft and do not end a statement.

## `[lexical.string]` Strings
Strings use double quotes. Interpolation uses `{expression}`. `{{` and `}}` represent literal braces. String operations are defined over Unicode code points unless an API explicitly says otherwise.

## `[lexical.number]` Numbers
`Int` literals must be JavaScript safe integers. `BigInt` literals end in `n`. `Float` follows IEEE 754 binary64. Numeric types never convert implicitly.
