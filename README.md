# KiriCanvas

将棋の定跡 (ShogiGUI の `.sbk`) を、同じ局面を 1 つにまとめた**横向きのツリー**で作る・直すアプリ。
盤で指し、前例 (実戦例) と閲覧定跡 (やねうら王形式の評価値) を見ながら手を選び、やねうら王の定跡に書き出す。

![KiriCanvas の画面 (同梱のサンプル定跡を開いたところ)](docs/images/screenshot.png)

## できること

- **同一局面の一括管理**: 別の手順で同じ局面に着いても 1 つの局面として扱う (合流)。重み・評価記号・コメント・評価値は局面ごと。
- **ツリーで編集**: 手の追加・並べ替え・削除・重み 0 (無効)・折りたたみ。すべて元に戻せる。100 万局面級の定跡でも、手を足すたびの描き直しは 0.1 秒前後。
- **棋譜 (履歴) と定跡を分ける**: KIF / KI2 / CSA / USI の貼り付け・コピー。実戦の手順を辿りながら、必要な手だけ定跡に反映する。
- **前例と閲覧定跡**: いまの局面の実戦例 (478shogi API、またはデスクトップ版で手元の [KiriCompass](https://github.com/shuhei-kc/KiriCompass) の前例 DB) と、
  やねうら王の `.db` / `.ybb` の評価値を候補手の表に並べる。盤に矢印も出す。
- **書き出し**: やねうら王の `.db` / `.ybb` (先手番だけ・後手番だけ・両方)。
- **ShogiGUI と往復できる `.sbk`**: 開いて保存しただけなら元とバイト単位で同じ。ShogiGUI の情報 (解析結果・対局数) を壊さない。
- 複数の定跡をタブで開ける。作業フォルダを決めれば、一覧から開く・まとめて書き出す。
- デスクトップ版では、USI エンジンでの検討 (試験的な機能) と、局面を自分のプログラムへ渡す外部ツールが使える。

## 動かし方

### デスクトップ版 (Mac / Windows)

配布物は [Releases](https://github.com/shuhei-kc/KiriCanvas/releases) に置く。`KiriCanvas.app` (Mac) と `kiricanvas.exe` (Windows)。

- **Mac**: 署名・公証をしていないため、初回は「開発元を確認できない」と出る。
  システム設定 → プライバシーとセキュリティ → 「このまま開く」 (macOS 15 以降。それより前は Finder で右クリック → 開く)。
- **Windows**: SmartScreen が出たら「詳細情報」→「実行」。WebView2 ランタイムが要る (Windows 10 / 11 にはふつう入っている)。
- 配布物の SHA-256 は Releases に書く。確かめ方は [SECURITY.md](docs/SECURITY.md#配布物の確かめ方)。

### ブラウザ版

`npm run build` で作った `dist/` を Web サーバーに置いて開く (相対パスで作るので、どこに置いてもよい。手元なら `npm run preview`)。
Chrome / Edge を勧める (上書き保存と作業フォルダが使える)。Safari / Firefox では保存がダウンロードになる。
定跡ファイルはブラウザの外へ送らない。

### 自分でビルドする

Node.js 22 以降。デスクトップ版は Rust 1.77 以降と、OS ごとの前提 ([Tauri の前提](https://v2.tauri.app/start/prerequisites/)) も要る。
手順と、依存パッケージの扱いの注意は [DEVELOPMENT.md](docs/DEVELOPMENT.md)。

```sh
npm ci                     # package-lock.json どおりに入れる (npm install は使わない)
npm run dev                # ブラウザで開く (表示された http://localhost:5173/ を開く)
npm run desktop            # デスクトップ版 (Tauri) を開発用に開く
npm run desktop:build      # Mac: src-tauri/target/release/bundle/macos/KiriCanvas.app
npm run desktop:build:win  # Windows: src-tauri/target/release/kiricanvas.exe (インストーラーなし)
```

## 使い方

[説明書 (MANUAL.md)](docs/MANUAL.md) に画面の構成・操作・ショートカット・ファイル形式・困ったときをまとめた。最初の 5 分は:

1. 「開く…」で `.sbk` を開く (無ければ、起動したときに開いている空の定跡でよい)。
2. ツリーを ←→↑↓ で歩く。盤で指すと手が足される。
3. 定跡パネル (右の帯を押すか B で開く) で重み・評価記号・コメント。Alt+↑↓ で候補の順。
4. Ctrl/⌘+S で保存。「保存」の横の ▾ →「書き出し…」でやねうら王の定跡へ。

## 対応形式

| 形式 | 開く | 保存 |
| --- | :-: | :-: |
| `.sbk` (ShogiGUI) | ○ | ○ |
| `.sfen` (1 行 1 局の USI 棋譜)、それらの `.zip` | ○ | → `.sbk` |
| `.db` / `.ybb` (やねうら王) | 閲覧定跡として | 書き出し |
| KIF / KI2 / CSA / USI | 貼り付け (棋譜) | コピー |

## 通信とプライバシー

- 前例は最初は引かない。前例の取り先で「478shogi API」を選ぶと説明が出て、了承した後だけ、`api.478shogi.com` に次を送る。
  - 局面が変わるたびに、**いまの局面の SFEN (盤面・持ち駒・手番。手数は付けない)** と並び順・件数の指定。対局者で絞り込んだときは、その条件。
  - 「続きを読む」のときは続きの位置、対局を棋譜に開くときはその対局の ID。
  - 局面が変わるたびに送るので、見ていった局面 (調べている手順) は相手から推し量れる。
  - 定跡の中身・ファイル名・利用者の識別子・Cookie は送らない。IP アドレス・User-Agent など、ブラウザや WebView がふつうに付ける情報は、通信なので相手に届く。
- デスクトップ版で前例の取り先を手元の KiriCompass DB にすれば、何も送らない。
- 利用統計・クラッシュ報告は送らない。ブラウザに覚えるのは画面の配置などの設定だけ。

詳細は [MANUAL.md の 9 章](docs/MANUAL.md#9-通信と保存されるもの)。

## 既知の制限

- デスクトップ版は署名・公証をしていない。インストーラー (dmg / msi) は無い。Linux での動作は確かめていない。
- ShogiGUI との互換性は 0.0.8.3 で、読み込み・保存し直し・ハッシュ 0 の局面・新しい局面の表示・コメント・評価値まで確かめた。
  重み・評価記号の見え方と、ShogiGUI で編集した内容の読み戻しは未確認 ([MANUAL.md の 8 章](docs/MANUAL.md#8-ファイル形式と互換性))。
- エンジン検討は試験的な機能 (デスクトップ版だけ)。検討の結果を定跡に記録することと、定跡の一括解析はまだ無い。
- 100 万局面級の定跡は、開くのに数秒かかる。やねうら王形式の書き出しも数秒かかる。
- 前例の 478shogi API の提供は、予告なく終了することがある。

## 不具合の報告

[Issues](https://github.com/shuhei-kc/KiriCanvas/issues) に、環境 (OS・ブラウザ版かデスクトップ版か・画面の倍率)、操作の手順、期待と実際を書いてほしい。
定跡の中身は書かなくてよい (局面は SFEN で、ファイルは局面数とおおよその大きさだけで足りることが多い)。
脆弱性は公開の Issue ではなく、[SECURITY.md](docs/SECURITY.md) の方法で知らせてほしい。

## 文書

| 文書 | 内容 |
| --- | --- |
| [MANUAL.md](docs/MANUAL.md) | 説明書 (画面・操作・ショートカット・形式・通信・困ったとき) |
| [SECURITY.md](docs/SECURITY.md) | 脆弱性の報告先、アプリが行うこと・行わないこと、配布物の確かめ方 |
| [DEVELOPMENT.md](docs/DEVELOPMENT.md) | 開発の始め方、依存パッケージの扱い、テスト、リリースの手順 |
| [SBK_FORMAT.md](docs/SBK_FORMAT.md) | `.sbk` の形式と、KiriCanvas での扱い |
| [SHOGIGUI_CHECK.md](docs/SHOGIGUI_CHECK.md) | ShogiGUI との互換性を確かめる手順 (Windows) |
| [ASSETS.md](docs/ASSETS.md) | 同梱の駒画像・フォント・サンプル定跡・依存パッケージのライセンス |

## ライセンス

MIT ([LICENSE](LICENSE))。同梱のフォント・駒画像・依存パッケージのライセンスは [ASSETS.md](docs/ASSETS.md)。
配布物に同梱しているソフトウェアとフォントのライセンスの本文は、アプリの「？」(バージョン情報) →「ライセンスの一覧」で見られる。

- 駒の文字: 佑字朴 (Yuji Boku) © The Yuji Project Authors, SIL Open Font License 1.1
- UI フォント: BIZ UDゴシック © The BIZ UDGothic Project Authors, SIL Open Font License 1.1
- `.sbk` の形式: BookConv の `book.proto` (CC0)、ShogiHome の `specs/sbk-format.md` (MIT) を参照
- やねうら王の定跡形式 (`.db` / `.ybb`、PackedSfen): やねうら王の形式と ShogiHome (MIT, Kubo Ryosuke) の実装を参考に独自に実装 (やねうら王・cshogi のコードは含まない)
- 指し手の処理: tsshogi (MIT)。画面: Vue 3、Vite、Tauri 2
