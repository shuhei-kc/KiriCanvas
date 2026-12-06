# 同梱しているもののライセンス

KiriCanvas のソースは MIT ([LICENSE](../LICENSE))。同梱している画像・フォント・サンプル・依存パッケージの扱いは次のとおり。

| もの | 場所 | ライセンス |
| --- | --- | --- |
| 駒画像 | `src/assets/pieces/KC_pieces.png` | MIT (リポジトリと同じ)。駒の文字は佑字朴で作った |
| UI フォント (BIZ UDゴシック) | `src/assets/fonts/` | SIL Open Font License 1.1。本文は `public/licenses/OFL-BIZUDGothic.txt` |
| サンプルの定跡 | `tests/fixtures/sample.sbk` | MIT (リポジトリと同じ) |
| 依存パッケージ (npm・Rust) | 配布物の `licenses/LICENSES.txt` | それぞれのライセンス ([依存パッケージ](#依存パッケージ-同梱するソフトウェア)) |

## 駒画像 (KC_pieces.png)

フォント「佑字朴 (Yuji Boku)」で駒の文字を書いた画像。

- 2496×1432、RGBA。駒の外側は透過。8 列 × 4 行で 1 駒 312×358 px。

  | 行 | 内容 (左から) |
  | --- | --- |
  | 1 | 先手: 玉 飛 角 金 銀 桂 香 歩 |
  | 2 | 先手: 玉 (1 行目と同じ) 龍 馬 (空) 全 圭 杏 と |
  | 3 | 後手 (180° 回転): (空) 飛 角 金 銀 桂 香 歩 |
  | 4 | 後手 (180° 回転): (空) 龍 馬 (空) 全 圭 杏 と |

  後手玉のマスは空なので、先手玉を 180° 回して使う。
- 佑字朴は SIL Open Font License 1.1 (予約フォント名の指定なし。著作権表示 `Copyright 2021 The Yuji Project Authors`、作者 Kinuta Font Factory)。
  フォントで作った画像には OFL がかからないので (OFL FAQ 1.1〜1.1.2)、画像はリポジトリと同じ MIT で配る。フォント自体は同梱していない。
  クレジットとして次を表記する: 「駒の文字: 佑字朴 (Yuji Boku) © The Yuji Project Authors, SIL Open Font License 1.1」

## UI フォント (BIZ UDゴシック)

BIZ UDゴシック (Copyright 2022 The BIZ UDGothic Project Authors) を同梱している (SIL Open Font License 1.1)。
ライセンス本文は `public/licenses/OFL-BIZUDGothic.txt` (ビルドすると `licenses/` に入る)。

- 元: Google Fonts の `ofl/bizudgothic/BIZUDGothic-{Regular,Bold}.ttf`
- JIS X 0208 (第 1・第 2 水準)・かな・英数字と ▲△☗☖↪ などの記号にサブセット化し、woff2 にした
  (`src/assets/fonts/`)。作り方:
  `pyftsubset BIZUDGothic-Regular.ttf --text-file=chars.txt --flavor=woff2 --layout-features='*'`
  (`chars.txt` は Shift_JIS で表せる文字 + 上の記号)
- サブセット化した改変版も OFL のまま配る (予約フォント名の指定が無いので、名前は変えていない)。

## 依存パッケージ (同梱するソフトウェア)

配布物には、同梱した npm パッケージ・Rust のクレート・フォントのライセンスの本文を `licenses/LICENSES.txt` として入れる
(ビルドのときに `tools/third-party-licenses.ts` が作る。アプリでは「？」→「ライセンスの一覧」。作り方は [DEVELOPMENT.md](DEVELOPMENT.md#ライセンスの表示))。

- 画面 (JS): vue (@vue/*)・tsshogi・@tauri-apps/api と、ビルドの道具が差し込む補助コード (vite・rolldown・@vitejs/plugin-vue)。すべて MIT か MIT / Apache-2.0。
- デスクトップ版 (Rust): Tauri とその依存 (Windows・Mac とも約 200 のクレート)。MIT / Apache-2.0 が中心で、ほかに Unicode-3.0・BSD-3-Clause・Zlib など。
- **MPL-2.0**: cssparser・selectors・dtoa-short (Tauri の tauri-utils → dom_query 経由) と option-ext (dirs 経由) が、
  どの OS のデスクトップ版にも入る。MPL はファイル単位のコピーレフトで、KiriCanvas 自身のコードには及ばない。
  改変せずに使っているので、本文と、ソースの入手先 (crates.io とリポジトリ。一覧に書く) を添えれば足りる。
- GPL・LGPL・AGPL のものは入っていない。

ほかのプロジェクトのコードは取り込んでいない。形式を合わせるために参照したもの:

- `.sbk`: BookConv の `book.proto` (CC0)、ShogiHome の `specs/sbk-format.md` (MIT)。BookConv の C# のコードはライセンスが無いので使わない。
- やねうら王の定跡形式 (`.db` / `.ybb`、PackedSfen): やねうら王の形式と ShogiHome (MIT, Kubo Ryosuke) の実装を参考に独自に実装した。
  やねうら王・cshogi (どちらも GPL) のコードは含まない。KiriCompass DB の指し手 (move16) も形式を合わせただけ。

## サンプルの定跡

`tests/fixtures/sample.sbk` は、作者が用意した小さな定跡 (94 局面)。テストと互換性確認キットの入力に使う。
作者・説明・コメント・評価値の欄は空。リポジトリと同じ MIT で配る。

## 参考

- [Yuji の OFL.txt (配布元)](https://github.com/Kinutafontfactory/Yuji/blob/master/OFL.txt)
- [Yuji Boku の OFL.txt (Google Fonts)](https://github.com/google/fonts/blob/main/ofl/yujiboku/OFL.txt)
- [OFL FAQ](https://openfontlicense.org/ofl-faq/) (1.1〜1.1.2: フォントで作った画像)
- [BIZ UDGothic の OFL.txt (Google Fonts)](https://github.com/google/fonts/blob/main/ofl/bizudgothic/OFL.txt)
