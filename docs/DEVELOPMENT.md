# 開発の手引き

KiriCanvas をソースから動かす・直す人向け。使い方は [MANUAL.md](MANUAL.md)。

## 1. 構成

| 層 | 場所 | 中身 |
| --- | --- | --- |
| コア | `src/core/` | 純粋な TypeScript。`.sbk` の読み書き、局面グラフ、編集コマンドと Undo、ツリーへの展開、各形式の読み書き。Node でテスト |
| 画面 | `src/ui/` | Vue 3 と Canvas。状態は `session.ts` |
| プラットフォーム | `src/platform/` | ファイル (File System Access API / ダウンロード / Tauri)、前例 API、作業フォルダ、KiriCompass の前例 DB、エンジン、外部ツール |
| デスクトップ | `src-tauri/` | Tauri 2 (Rust)。ファイル・作業フォルダ・KiriCompass の前例 DB の読み・エンジン・外部ツールを、Rust 側で範囲を絞って提供 |
| USI | `src-tauri/usi/` | USI エンジンの層 (クレート `kiricanvas-usi`。Tauri に依らない。テスト用の偽エンジン `fake_usi` つき) |
| 道具 | `tools/` | `sbk-kit.ts` (ShogiGUI との互換性の確認キット)、`kc2_expect.py` (KiriCompass の前例 DB との突き合わせ) |

`.sbk` の形式は [SBK_FORMAT.md](SBK_FORMAT.md)。

## 2. 始め方

Node.js 22 以降。デスクトップ版は Rust 1.77 以降と、OS ごとの前提 ([Tauri の前提](https://v2.tauri.app/start/prerequisites/))。
Windows では MSVC (Visual Studio Build Tools の C++)・Windows SDK・WebView2 も要る。

```sh
npm ci                    # 必ず ci。install は使わない (下の 3)
npm run dev               # http://localhost:5173/
npm test                  # vitest
npm run typecheck         # vue-tsc
npm run build             # dist/ (型チェック込み。相対パスで作るので、どこに置いても開ける)
npm run preview           # dist/ を手元で開く
npm run desktop           # Tauri の開発用ウィンドウ (画面の変更はすぐ反映)
npm run desktop:build     # Mac: src-tauri/target/release/bundle/macos/KiriCanvas.app
npm run desktop:build:win # Windows: src-tauri/target/release/kiricanvas.exe (インストーラーなし)
```

変更したら `npm run typecheck`・`npm test`・`npm run build` を通す。デスクトップ版 (Rust) を触ったら `src-tauri` で `cargo test --workspace` も。
画面の操作は自動のテストでは確かめきれないので、動作の変更は Windows と Mac の実機でも確かめる。

## 3. 依存パッケージの扱い (サプライチェーンへの備え)

npm のパッケージは誰でも公開でき、人気のパッケージが乗っ取られる事件も起きている。
インストーラーで使う人より、**手元でビルドする開発者の方が先に影響を受ける**。次を守る
(考え方は「[ShogiHome の開発をするときのセキュリティ](https://note.com/ryosuke_kubo/n/n790345a2b9aa)」に沿う)。

`package-lock.json` と `Cargo.lock` をコミットしてある。CI (`.github/workflows/ci.yml`) は `npm ci` → `npm run typecheck`・`npm test`・`npm run build`
(Ubuntu・Windows) と、`src-tauri` で `cargo test --workspace --locked` (Ubuntu) を回す。

1. **`npm ci` を使う。** `package-lock.json` に書かれたバージョンだけを入れる。`npm install` は新しいバージョンを取りに行く。
2. **インストール時のスクリプトをむやみに動かさない。** スクリプトが要るパッケージを足すときは、何をするスクリプトかを確かめる。
3. **冷却期間を置く。** 公開されたばかりのバージョンには上げない (目安 1〜2 週間)。乗っ取られたバージョンは数日で取り下げられることが多い。
4. **依存を増やさない。** 直接の依存は `vue`・`tsshogi`・`@tauri-apps/api` の 3 つ、開発用も 8 つに留めている。
   足すときは、実績 (利用数・更新の継続・保守者)、スクリプトの有無、推移的な依存の数を見る。
5. **名前の間違いに注意する。** 似た名前の悪意あるパッケージがある。`package.json` の差分を必ず目で見る。
6. **監査する。** `npm audit` と GitHub の Dependabot alerts で、既知の脆弱性や取り下げられたバージョンを使っていないかを見る。
7. **エディタの拡張機能も同じ。** 必要なもの以外は入れない。
8. **コーディングエージェントの権限を絞る。** ファイルの編集とコマンドの実行に確認を出し、リポジトリの外のファイルと余計な通信は許さない。
   エージェントが「便利だから」と依存を足そうとしても、理由を書かせて人が判断する。

### Rust (デスクトップ版)

`Cargo.lock` をコミットしてあり、CI のテストは `cargo test --workspace --locked` で回している。

### ライセンスの表示

配布物には、同梱したものすべてのライセンスの本文を `licenses/LICENSES.txt` として入れる (バージョン情報の「ライセンスの一覧」で見られる)。
手で書かず、ビルドのときに `tools/third-party-licenses.ts` (Vite のプラグイン) が作る。

- 画面 (JS): バンドルに実際に入った npm パッケージ。ビルドの道具が差し込む補助コード (vite・rolldown・@vitejs/plugin-vue) も含む。
- デスクトップ版 (Rust): Tauri のビルドでは `TAURI_ENV_TARGET_TRIPLE` が付くので、その対象の `cargo metadata` から、
  実行ファイルにリンクされるクレート (ビルド用・テスト用の依存と proc-macro を除く) を足す。ソースの入手先 (crates.io とリポジトリ) も書く。
- パッケージのライセンスのファイルをそのまま載せる。ファイルが無いものは SPDX の本文 (`tools/license-texts/`) に著作者を入れて載せる。
  どちらも用意できないパッケージがあるとビルドが止まる。そのときは中身を確かめ、`tools/license-texts/` に本文を足す。
- 依存を足すときは許諾型 (MIT / Apache-2.0 / BSD / ISC / Zlib など) にする。GPL・LGPL・AGPL は入れない。
  MPL-2.0 は改変しないかぎり使ってよい (いまも Tauri 経由で入っている)。
- 手元で Rust の分だけ見る: `npx tsx tools/third-party-licenses.ts rust --target x86_64-pc-windows-msvc`

## 4. テスト

- `tests/` は vitest。`.sbk` の往復 (`sbk-codec.test.ts`)、局面グラフとコマンド (`book.test.ts`)、表示の増分更新が全部作り直しと一致すること
  (`session.test.ts`・`layout-incremental.test.ts`) が中核。
- **定跡のデータをコミットしない。** テストは一時ディレクトリに小さなフィクスチャを作る。同梱のサンプルは `tests/fixtures/sample.sbk` (94 局面。局面のハッシュは 0) だけ。
- **手元の定跡の中身を書かない。** 手順・局面・件数・名前を、テスト・文書・コミットメッセージ・Issue・スクリーンショットに残さない
  (スクリーンショットは空の定跡か `tests/fixtures/sample.sbk` で撮る)。
- 手元の大きな定跡でも試すときは、パスを環境変数で渡す (リポジトリには置かない。テストは中身を出力しない)。

  ```sh
  KIRICANVAS_PRIVATE_SBK=/path/to/book.sbk npm test
  ```

- USI の層は偽エンジンで確かめる (`cargo test -p kiricanvas-usi`)。テストで実際のエンジンは動かさない。
- ShogiGUI との互換性は、Windows で [SHOGIGUI_CHECK.md](SHOGIGUI_CHECK.md) の手順。確認キットは次で作る。

  ```sh
  npx tsx tools/sbk-kit.ts make tests/fixtures/sample.sbk kit-out/sample
  ```

- 画面の見た目の確認は、Playwright などで `?debug` を付けて開き、`window.kiricanvas.open(name, bytes)` で定跡を渡す。
  ブラウザ版の `?debug` では、検討欄を偽エンジンで試せる (実際のエンジンにはつながない)。

### KiriCompass の前例 DB との突き合わせ (デスクトップ版)

手元の DB で KiriCompass (Python) と同じ結果になるかは、期待値を作って突き合わせられる (中身は出力しない)。

```sh
python3 tools/kc2_expect.py <KiriCompass のフォルダ> <csa.db> <expect.json>   # KiriCompass の kifudb.query で期待値を作る
KIRICANVAS_KC2_DB=<csa.db> KIRICANVAS_KC2_EXPECT=<expect.json> cargo test --manifest-path src-tauri/Cargo.toml --test kc2_crosscheck -- --nocapture
KIRICANVAS_KC2_EXPECT=<expect.json> npm test -- tests/kc2.test.ts
```

開発中は `KIRICANVAS_KC2_FOLDER=<data フォルダ> npm run desktop` で、前例 DB のフォルダを渡して起動できる (画面で選んだものが優先)。

## 5. コードの約束

- **開いて保存しただけの `.sbk` は、元とバイト単位で同じ。** `src/core/sbk/` を触ったら、サンプルと手元の定跡の両方で確かめる。
- **表示と中身は一致させる。** 編集はすべてコマンド (`src/core/book/commands.ts`) を通し、Undo できる。本体 (同じ局面の子を並べる出現) は勝手に動かさない。
- **増分で直した表示は、全部作り直したときと同じ形・同じ配置になる** (`tests/session.test.ts`・`tests/layout-incremental.test.ts`)。
- 色は `src/ui/theme.css` のトークンだけを使う (Canvas も `cssVar()` で読む)。
- 文字列は日本語のまま (いまは i18n しない)。用語は [MANUAL.md の 7 章](MANUAL.md#7-用語) に合わせる。
- 通信先を増やさない。デスクトップ版の CSP (`src-tauri/tauri.conf.json`) が許す接続先は `api.478shogi.com` だけ。
  アプリが行うこと・行わないことは [SECURITY.md](SECURITY.md#アプリが行うこと行わないこと)。

## 6. リリースの手順

1. `package.json`・`src-tauri/tauri.conf.json`・`src-tauri/Cargo.toml`・`src-tauri/usi/Cargo.toml` の version を上げる (同じ番号。`package-lock.json` と `Cargo.lock` も合わせる)。
2. 変更点を利用者の言葉でまとめる (「ツリー: …」「盤: …」「.sbk: …」)。6 の Release の本文に書く (変更履歴のファイルは置かない)。
3. `npm ci && npm run typecheck && npm test && npm run build`。
4. Mac で `npm run desktop:build`、Windows で `npm run desktop:build:win`。バージョン情報の「ライセンスの一覧」に
   デスクトップ版のクレートの節があることを確かめる。Mac は `codesign -dv` で `Signature=adhoc` と出ることも確かめる。
   できたものを zip にし、SHA-256 を取る。

   ```sh
   shasum -a 256 KiriCanvas-<version>-mac.zip        # Mac
   certutil -hashfile KiriCanvas-<version>-win.zip SHA256   # Windows
   ```

5. ブラウザ版を公開するなら、`dist/` を置く。
6. GitHub Release を作り、ファイルと SHA-256、動作を確かめた環境 (OS・ShogiGUI の版)、既知の問題を書く。
7. タグ `v<version>`。

署名・公証 (Apple Developer ID、Windows のコード署名) はしていない。当面は SHA-256 の公開で代える。
Mac はアドホック署名だけする (`src-tauri/tauri.conf.json` の `bundle.macOS.signingIdentity` が `"-"`)。署名が無いと、ダウンロードした `.app` が Apple Silicon で「壊れている」と出て開けないことがあるため。
署名するようになったら [MANUAL.md の 2.2](MANUAL.md#22-デスクトップ版-mac--windows) を直す。
