# JavaScript相互運用の検証データ

ViruneのJavaScript相互運用を3段階で検証します。npmパッケージから代表的なAPIを選び、検証に使うバージョンを固定しています。

- Tier 1：対応範囲を絞って直接利用するAPI（Direct Facade）
- Tier 2：コンパイル済みのTypeScriptアダプターを介して利用するAPI
- Tier 3：型情報がないAPIや動的なAPI向けに、通常の型検査を省略する経路（unsafe）

検証対象には、ESM、型定義を別の`@types`パッケージで提供するCommonJS、ジェネリクスのオーバーロード、外部オブジェクトのハンドル、Promise、条件型、コールバックを多用するAPIが含まれます。
