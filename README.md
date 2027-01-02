<p align="center">
  <img src="assets/virune-logo.svg" alt="Virune" width="520">
</p>

<h1 align="center">Virune</h1>

<p align="center">
  A statically typed programming language that compiles to JavaScript.<br>
  Use npm libraries while representing missing values and failures in types and declaring side effects explicitly.
</p>

<p align="center">
  <a href="https://github.com/yaona807/virune/actions/workflows/ci.yml"><img src="https://github.com/yaona807/virune/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@virune/cli"><img src="https://img.shields.io/npm/v/@virune/cli/latest?logo=npm&amp;label=npm%20%40latest" alt="Version under the npm latest tag"></a>
  <a href="https://www.npmjs.com/package/@virune/cli?activeTab=versions"><img src="https://img.shields.io/npm/v/@virune/cli/next?label=npm%20%40next" alt="npm prerelease version"></a>
  <a href="https://github.com/yaona807/virune/releases"><img src="https://img.shields.io/github/v/release/yaona807/virune?display_name=tag&sort=semver" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/yaona807/virune" alt="License"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#vs-code-extension">VS Code</a> ·
  <a href="spec/README.md">Language specification</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="COMPATIBILITY.md">Compatibility</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="README_ja.md">日本語</a>
</p>


## What you can build

- **Scripts and tools for Node.js.** Type-check your Virune code, compile it to ES2022 JavaScript, and run it.
- **Programs that use existing npm libraries.** Call APIs with `import js` when Virune can verify their TypeScript declarations.
- **Code for the browser.** Compile to browser-ready JavaScript. Existing JavaScript frameworks and tools handle rendering for UIs written with `component` and `view`.

## Quick start

Virune requires Node.js 24 or later. In a terminal, install the [CLI from npm](https://www.npmjs.com/package/@virune/cli), then create and run a sample project.

These instructions are for stable releases starting with v1.1.0. If the `npm @latest` badge above shows a version with `-rc`, replace the first command with `npm install --global @virune/cli@next` to try the prerelease.

```bash
npm install --global @virune/cli
virune --version

virune init hello-virune
cd hello-virune
npm install
virune run
```

The last command prints `Hello from Virune`. Here is the `src/main.virune` file created by `virune init`:

```virune
pub fn main() -> Unit uses Console {
	Console.print("Hello from Virune")
}
```

Change the message and run `virune run` again. The `uses Console` declaration shows that the function writes to the console.

- `virune check`: check types and project configuration without emitting JavaScript.
- `virune build`: emit ES2022 JavaScript.
- `npm run fmt`: format the source code. After adding tests, run them with `npm test`.

Set `outDir` to a dedicated directory such as `dist`. If a JavaScript file and a Virune module would both produce `dist/value.js`, rename one input and update its imports. For in-place builds, Virune records file hashes in `.virune-cache` to detect edits. Move edited files aside or change `outDir` before retrying.

Run `virune clean` in a project with `virune.json` or a default `src/main.virune` file. It checks both `outDir` and `.virune-cache` for configured inputs and Virune sources before removing either directory. Keep handwritten JavaScript outside those directories. In-place builds require manual cleanup.

### VS Code extension

The npm CLI does not include the extension. Download the `.vsix` from the [latest stable GitHub release](https://github.com/yaona807/virune/releases/latest) and select **Extensions: Install from VSIX...** from the VS Code Command Palette. The extension adds syntax highlighting, completion, type information, and formatting for `.virune` files.

If you use a prerelease, choose the `.vsix` that matches your CLI version from the [release list](https://github.com/yaona807/virune/releases).

## How Virune code works

Use `Option` for a value that can be absent and `Result` for an operation that can fail. A function's `uses` clause declares side effects such as network access or console output. See the [task specification](spec/tasks.md) for the rules for task scope and cancellation.

Virune does not automatically trust values from JavaScript as native values. Ordinary `import js` rejects `any` and does not narrow `unknown` without evidence. Write a TypeScript adapter for APIs that cannot be used directly. Virune does not guarantee that an external library behaves as its declarations say it does.

The current language has no classes or inheritance. Use `record` and `enum` for data and functions for behavior. When a combination of existing features expresses an idea clearly, Virune avoids adding new syntax for it.

## Where to go next

- [Language specification](spec/README.md): look up types, expressions, and the standard library.
- [JavaScript and TypeScript interoperability](spec/js-interop.md): check the rules for using npm packages.
- [Frontend authoring](spec/frontend.md): write with `component` and `view`.
- [Compatibility policy](COMPATIBILITY.md): see what can change when upgrading.

## Contributing

Issues and pull requests are welcome. The [contributing guide](CONTRIBUTING.md) covers development setup, tests, and changes to the specification or APIs. Report vulnerabilities privately as described in the [security policy](SECURITY.md), not in a public issue.

Virune is maintained by [`@yaona807`](https://github.com/yaona807). Proposals usually happen in public issues or pull requests, and the maintainer makes final decisions.

## Releases and license

npm is the standard distribution channel for the CLI starting in v1.1.0. [GitHub Releases](https://github.com/yaona807/virune/releases) provides the VS Code extension, release archives, and verification artifacts. The v1.0.x CLI remains available from GitHub Releases. Published artifacts are not replaced with different contents.

Virune is licensed under the [Apache License 2.0](LICENSE). See the [third-party notices](THIRD_PARTY_NOTICES.md) for dependency licenses.
