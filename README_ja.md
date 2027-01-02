<p align="center">
  <img src="assets/virune-logo.svg" alt="Virune" width="520">
</p>

<h1 align="center">Virune</h1>

<p align="center">
  JavaScriptにコンパイルする静的型付きプログラミング言語です。<br>
  npmのライブラリを使いながら、値の有無や失敗を型で表し、副作用を明示できます。
</p>

<p align="center">
  <a href="https://github.com/yaona807/virune/actions/workflows/ci.yml"><img src="https://github.com/yaona807/virune/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@virune/cli"><img src="https://img.shields.io/npm/v/@virune/cli/latest?logo=npm&amp;label=npm%20%40latest" alt="npmのlatestタグが指すバージョン"></a>
  <a href="https://www.npmjs.com/package/@virune/cli?activeTab=versions"><img src="https://img.shields.io/npm/v/@virune/cli/next?label=npm%20%40next" alt="npmのプレリリース版バージョン"></a>
  <a href="https://github.com/yaona807/virune/releases"><img src="https://img.shields.io/github/v/release/yaona807/virune?display_name=tag&sort=semver" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/yaona807/virune" alt="License"></a>
</p>

<p align="center">
  <a href="#クイックスタート">クイックスタート</a> ·
  <a href="#vs-code拡張機能">VS Code</a> ·
  <a href="spec/README_ja.md">言語仕様</a> ·
  <a href="CONTRIBUTING_ja.md">コントリビューションガイド</a> ·
  <a href="COMPATIBILITY_ja.md">互換性方針</a> ·
  <a href="SECURITY_ja.md">セキュリティポリシー</a> ·
  <a href="README.md">English</a>
</p>

## Viruneでできること

- **Node.jsでスクリプトやツールを書く。** Viruneのコードを型チェックし、ES2022のJavaScriptにコンパイルして実行できます。
- **既存のnpmライブラリを使う。** TypeScriptの型宣言をもとに検証できるAPIは、`import js`で呼び出せます。
- **ブラウザ向けのコードを書く。** ブラウザ用にJavaScriptを出力できます。`component`と`view`で書いたUIは、既存のフレームワークやツールで描画します。

## クイックスタート

Node.js 24以降が必要です。ターミナルで[npmのCLI](https://www.npmjs.com/package/@virune/cli)を入れ、サンプルプロジェクトを作って実行します。

以下はv1.1.0以降の安定版向けです。上の `npm @latest` バッジに `-rc` が付いている場合は、最初のコマンドを `npm install --global @virune/cli@next` に置き換えて、プレリリース版を試せます。

```bash
npm install --global @virune/cli
virune --version

virune init hello-virune
cd hello-virune
npm install
virune run
```

最後に `Hello from Virune` と表示されます。`virune init`が作る `src/main.virune` は次のとおりです。

```virune
pub fn main() -> Unit uses Console {
	Console.print("Hello from Virune")
}
```

表示する文字列を変えて、もう一度 `virune run` を実行してみてください。`uses Console` は、この関数がコンソール出力を使うという宣言です。

- `virune check`：JavaScriptを生成せず、型とプロジェクトの設定を確認します。
- `virune build`：ES2022のJavaScriptを生成します。
- `npm run fmt`：ソースコードを整形します。テストを追加したら `npm test` で実行できます。

`outDir` には `dist` などの専用ディレクトリを指定してください。手書きのJavaScriptとViruneのモジュールがどちらも `dist/value.js` に出力される場合は、片方のファイル名とインポート先を変更してください。ソースと同じ場所に出力する場合、Viruneは編集を検出するために生成物のハッシュ値を `.virune-cache` に記録します。編集済みのファイルを別の場所に保存するか、出力先を変更してから再実行してください。

`virune clean` は `virune.json` または既定の `src/main.virune` があるプロジェクトで実行してください。`outDir` と `.virune-cache` の両方に設定で指定した入力や Virune ソースがないかを確認してから、両ディレクトリを削除します。手書きの JavaScript はその外に置いてください。ソースと出力先が同じ場合は、生成物を手動で整理してください。

### VS Code拡張機能

npmのCLIに拡張機能は含まれていません。[GitHubの最新安定版](https://github.com/yaona807/virune/releases/latest)から `.vsix` をダウンロードし、VS Codeのコマンドパレットで **Extensions: Install from VSIX...** を選びます。拡張機能を入れると、`.virune` ファイルの色分け、入力補完、型情報の表示、整形などを使えます。

プレリリース版を使う場合は、[リリース一覧](https://github.com/yaona807/virune/releases)からCLIと同じバージョンの `.vsix` を選んでください。

## Viruneらしい書き方

値がない場合は `Option`、処理が失敗しうる場合は `Result` で表します。ネットワークやコンソール出力などの副作用は、関数の `uses` に書きます。並行処理のスコープやキャンセルの扱いは[タスク仕様](spec/tasks_ja.md)で確認できます。

JavaScriptから受け取った値を、無条件にVirune固有の型として扱うことはありません。通常の `import js` では `any` を拒否し、`unknown` は型を絞り込まずに扱います。直接扱えないAPIにはTypeScript側にアダプターを書けます。外部ライブラリの実装が型宣言どおりに動くことまで保証するわけではありません。

現行の言語仕様にはクラスや継承がなく、データは `record` や `enum`、振る舞いは関数で表します。同じことを既存の機能の組み合わせで明確に書けるなら、新しい構文は増やさない方針です。

## 次に読む

- [言語仕様](spec/README_ja.md)：型、式、標準ライブラリなどを調べる。
- [JavaScript・TypeScriptとの相互運用](spec/js-interop_ja.md)：npmパッケージを使う条件を確認する。
- [フロントエンドの書き方](spec/frontend_ja.md)：`component` と `view` を使う。
- [互換性方針](COMPATIBILITY_ja.md)：バージョンを上げるときに何が変わり得るかを確認する。

## 開発に参加する

IssueやPull Requestを歓迎します。開発環境の準備、テスト、仕様やAPIを変更するときの進め方は[コントリビューションガイド](CONTRIBUTING_ja.md)を参照してください。脆弱性は公開Issueではなく、[セキュリティポリシー](SECURITY_ja.md)に沿って非公開で報告してください。

Viruneは [`@yaona807`](https://github.com/yaona807) がメンテナンスしています。提案は原則としてIssueやPull Requestで公開し、最終判断はメンテナーが行います。

## リリースとライセンス

v1.1.0以降のCLIの標準の配布先はnpmです。[GitHub Releases](https://github.com/yaona807/virune/releases)ではVS Code拡張機能、配布アーカイブ、検証用の成果物を公開しています。v1.0.xのCLIも引き続きGitHub Releasesから入手できます。公開済みの成果物は異なる内容に差し替えません。

Viruneは[Apache License 2.0](LICENSE)で公開しています。依存ライブラリのライセンスは[第三者ソフトウェアのライセンス情報](THIRD_PARTY_NOTICES.md)を参照してください。
