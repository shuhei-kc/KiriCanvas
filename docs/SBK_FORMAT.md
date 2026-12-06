# ShogiGUI 定跡ファイル (.sbk) の形式

ShogiGUI の定跡ファイル `.sbk` の形式と、KiriCanvas での扱い。ShogiGUI での確かめは 0.0.8.3 で行った。

## 参照したもの

- BookConv の `book.proto` (CC0) と、その C# ソース (`BookConv/Book/SBook.cs`、protobuf-net が生成した `book.cs`。リポジトリ [ai5/BookConv](https://github.com/ai5/BookConv)、master)。ShogiHome が `src/background/book/proto/sbk.proto` として写している
- ShogiHome の `specs/sbk-format.md` (MIT)
- ShogiGUI で作った実際の定跡ファイル (小さなものと、100 万局面級のもの)

KiriCanvas の実装は `src/core/sbk/`。確かめた実ファイルは、読み込んで書き戻すと**元とバイト単位で同じ**になる
(元のバイト列を使わずに全局面を書き直しても同じ)。全手を開始局面から再生して、全部合法だった。

## メッセージ構造

Protocol Buffers (proto2)。フィールド名は BookConv の定義。

```
SBook
  1  string  Author          作者 (空なら書かれない)
  2  string  Description     説明 (空なら書かれない)
  3  repeated SBookState BookStates

SBookState
  1  int32   Id              ShogiGUI の出力では 0 からの連番 = 配列の添字 (KiriCanvas はそうでないファイルも読み、保存で振り直す)
  2  uint64  BoardKey        盤面のハッシュ (手番・持駒に依存しない)
  3  uint32  HandKey         持駒と手番のハッシュ。bit0 = 手番 (0 先手, 1 後手)
  4  int32   Games           対局数
  5  int32   WonBlack        先手勝ち数
  6  int32   WonWhite        後手勝ち数
  7  string  Position        SFEN。ルート局面だけが持つ (例 "lnsgkgsnl/... b - 1")。複数ルートもある
  8  string  Comment         局面コメント
  9  repeated SBookMove Moves
  10 repeated SBookEval Evals エンジンの解析結果

SBookMove
  1  int32   Move            指し手 (下記)
  2  enum    Evaluation      指し手の評価記号 0 なし / 1 絶対手 / 2 好手 / 3 疑問手 / 4 悪手
  3  int32   Weight          重み
  4  int32   NextStateId     次局面の Id。-1 = 次局面なし

SBookEval
  1  int32   EvaluationValue 評価値
  2  int32   Depth
  3  int32   SelDepth
  4  int64   Nodes
  5  string  Variation       読み筋
  6  string  EngineName
```

- ShogiGUI (protobuf-net) は必須フィールドを 0 でも書く。KiriCanvas も同じ順・同じ形で書く。
- 数値の「評価値」は**局面ごと** (SBookEval) にあり、指し手ごとには評価記号しかない。

## 指し手 (int32)

| bit | 内容 |
| --- | --- |
| 0-3 | 移動元の段 (1-9)。打つ手は 0 |
| 4-7 | 移動元の筋 (1-9)。打つ手は 0 |
| 8-11 | 移動先の段 |
| 12-15 | 移動先の筋 |
| 19 | 成り |
| 20-23 | 取った駒の種類 (先後なし) |
| 24-28 | 動かした駒 (打つ手は打った駒)。下位 4bit が種類、bit 28 (`0x10`) が後手の駒 |
| 31 | 手番 (1 = 後手)。int32 としては後手の手が負になる |

駒の種類: 1 歩, 2 香, 3 桂, 4 銀, 5 金, 6 角, 7 飛, 8 玉, 9 と, 10 成香, 11 成桂, 12 成銀, 14 馬, 15 龍 (13 は未使用)。

| 値 | 意味 |
| --- | --- |
| `0x01002627` | ▲2六歩 (2g2f) |
| `0x91008483` | △8四歩 (8c8d) |
| `0x96687722` | △7七角成 (2b7g+)。取った駒 6 = 角、成り |
| `0x04e07788` | ▲同銀 (8h7g)。取った駒 14 = 馬 |

## ハッシュ (BoardKey / HandKey)

- 実ファイルでは、BoardKey は盤面だけで、HandKey は持駒と手番だけで決まる。
  同じ手 (取らない手) なら BoardKey の差分は常に同じで、XOR 型 (Zobrist) とみられる。
- ShogiGUI のハッシュ関数は公開されていない。**BookConv と ShogiHome は新しい局面を 0 で書いている**。
  KiriCanvas は、**新しい局面が 1 つでもあれば全局面を 0 で書く** (下の 2 つの確認から)。新しい局面が無ければ元の値のまま
  (開いて保存しただけなら元とバイト単位で同じ)。
- **ShogiGUI 0.0.8.3 はハッシュ 0 の局面を扱える** (確認キット ([SHOGIGUI_CHECK.md](SHOGIGUI_CHECK.md)) の 01)。
  全局面のハッシュを 0 にしたファイルでも、開始局面・3 手目、異なる 2 手順で着く合流局面で定跡手が出た。
  保存し直すと全局面に正しいハッシュが入り、元のファイルの値と一致した。
  計算するのが読み込み時か保存時かは分かっていない。
- **元の値と 0 が混ざったファイルは計算し直さない** (確認キットの 02: 保存し直しても新しい局面のハッシュは 0 のまま)。
  その 02 を開くと、ファイルにある新しい局面でツリーの強調が出なかった。全局面 0 の 03 では出た。

## KiriCanvas での扱い

- 読み込み: ルート (Position を持つ state) から指し手を再生して局面を作る。ハッシュは使わない。
  局面の同一判定は KiriCanvas 自身の 64bit ハッシュと SFEN の照合で行う。
- ルートから辿れない局面があっても、中身を知らないので保存時にそのまま残す。
- 書き込み: 変更していない局面は元のバイト列をそのまま使う (新しい局面があってハッシュを全部 0 にするときは書き直す)。
  知らないフィールドも保持して書き戻す。
- **独自フィールド** (既定と同じなら書かない。ShogiGUI 0.0.8.3 は読み飛ばし、保存し直しても残す)。
  本体 (同じ局面の子を並べる出現) の指定と方針を持つ ([MANUAL.md の 7 章](MANUAL.md#7-用語))。
  - SBook のフィールド 9000 (varint): 本体の方針。1 = 最も長い出現に合わせる。無し / 0 = 最も短い出現。
  - SBookState のフィールド 9001 (varint): 本体の指定 = 本体の親局面の Id。無ければ既定
    (開始局面の順に見た、最も短い出現の親)。指す局面からその局面への指し手が無い・指す局面が開始局面から辿れないときは、
    使えない指定として持ち、そのツリーでは方針どおりの出現を本体にする (範囲外の Id は読み捨てる)。
  - 9001 が**その局面自身の Id** = 指定なし (どの開始局面のツリーでも方針どおり)。書くのは、指定が無い・消えた局面を指している局面で、
    書かずにおくと開き直したときに既定の指定が付いて、どれかの開始局面のツリーの形が変わるとき (方針が「最も長い」、開始局面が複数) だけ。

## 評価値の視点

`SBookEval.EvaluationValue` は**先手から見た値**。ShogiGUI のエンジン検討から「定跡に追加」した値で確かめた
([ShogiGUI のマニュアルの評価値グラフ](https://shogigui.siganus.com/manuals/graph.html) の「プラスが先手有利」と同じ向き)。
BookConv・ShogiHome はこの値を解釈しない。KiriCanvas は記録のまま表示し、やねうら王形式に書き出すときは指す側から見た値に直す。

## まだ分からないこと

ShogiGUI での確認 ([SHOGIGUI_CHECK.md](SHOGIGUI_CHECK.md)) で確かめる。

1. KiriCanvas が新しく作った局面 (02 / 03) で、重み・評価記号を ShogiGUI が期待どおりに表示し、保存し直しても保つか
2. Games / WonBlack / WonWhite を ShogiGUI がいつ更新するか
3. 評価記号が ShogiGUI でどう表示されるか
4. ShogiGUI で編集した内容がどのフィールドにどう入るか

## BookConv のソースとの突き合わせ

`ai5/BookConv` (master) の `Book/book.proto`・`Book/SBook.cs`・`Book/book.cs`・`Book/ImportYaneuraOuBook.cs`・`Book/ExportYaneuraOUBook.cs` と、
ShogiHome の `specs/sbk-format.md`・`src/background/book/sbk.ts`・`sbk_move.ts` を読み、KiriCanvas の実装 (`src/core/sbk/`) と突き合わせた。

| 項目 | BookConv / ShogiHome | KiriCanvas | 一致 |
| --- | --- | --- | :-: |
| フィールド番号・型 | 上の表のとおり (proto2、`required` は 0 でも書く: protobuf-net `IsRequired = true`、整数は `TwosComplement`) | 同じ順・同じ形で書く。負数は 10 バイト | ○ |
| フィールド名の綴り | proto の実物は `Evalution` / `EvalutionValue` / `SBookMoveEvalution` (typo のまま)。ワイヤには出ないので互換性に影響なし | 文書は `Evaluation` と直して書いている | – |
| 指し手のビット | `SBook.cs`: FromDan 0 / FromSuji 4 / ToDan 8 / ToSuji 12 / Promotion 19 / CapturePiece 20 (mask 0xf、`capturePiece & PromotionMask` で先後を落とす) / Piece 24 (mask **0x1f**) / White 31。手番は `Move > 0 ? Black : White` | `move.ts` と同じ。`white: code < 0` | ○ |
| proto コメントの「24-29 piece」 | コードのマスクは 5 bit (24-28)。コメントの方が古い | 24-28 | ○ |
| 駒の番号 | `Piece` enum: 1 歩 … 8 玉。成駒はビット 3 (= 8) を立てる (9 と, 10 成香, 11 成桂, 12 成銀, 14 馬, 15 龍)、後手はビット 4 (= 0x10) を立てる | 同じ | ○ |
| BoardKey / HandKey | BookConv はどこでも代入しない (= 0 で書く)。ShogiHome も 0 (既存ファイルから写すときも全部 0 にそろえる。「混ざると ShogiGUI がハッシュ無しとして扱う」) | 新しい局面があれば全局面 0、無ければ元のまま | ○ |
| NextStateId | 無ければ -1。読むときは範囲外を無視 | -1。範囲外は読み込みエラー (SbkFormatError) にする | △ 下記 |
| Position | ルートだけ (次局面になった時点で空にする)。ShogiHome: `BookStates[0]` に無ければ平手の開始局面とみなす。**ルートを先頭に置かないと ShogiGUI が正しく読まない** (ShogiHome のコメント) | ルートにだけ書く。元ファイルの順を保ち、新しい局面 (2 つ目のルートを含む) は末尾に足す | △ 下記 |
| Games / WonBlack / WonWhite | 新しい局面は Games = 1、勝ち数 0。以後は更新しない (やねうら王との変換では失われる) | 新しい局面は Games = 1、勝ち数 0。既存の値は保つ | ○ |
| 指し手の重複 | 同じ Move 値の手は 1 つだけ | 同じ手は 1 つ (コマンド側で保証) | ○ |
| 評価値 (SBookEval) | **BookConv は読みも書きもしない。** やねうら王 `.db` の評価値・深さは C# の非シリアライズのフィールド (`SBookMove.Value` / `Depth`) に載せるだけで、`.sbk` には出ない。ShogiHome は記録のまま表示・保存する | 局面の `Evals` に書く。視点は先手から見た値 (上の「評価値の視点」) | – (BookConv・ShogiHome は視点を解釈しない) |
| 未知のフィールド | protobuf-net の生成クラスはすべて `IExtensible` で、**未知のフィールドを保持して書き戻す**。ShogiGUI が同じ生成コードなら、独自フィールド 9000 / 9001 が保存し直しても残った (確認キットの 05) ことと合う | 未知のフィールドをタグ込みで保持して書き戻す | ○ |

△ の 2 点は、実害は無いが知っておくこと:

1. **範囲外の NextStateId**: BookConv は黙って無視し、KiriCanvas は「壊れたファイル」として開かない。安全側だが、ShogiGUI 以外のツールが作った
   少し壊れたファイルを開けない可能性がある。開けないときの文面に「指し手の次局面が範囲外」と出るので、報告があれば無視に変える。
2. **ルートの順**: 2 つ目のルートを足すと末尾に置かれる。ShogiHome のコメントは「ルートが先頭にないと正しく読まない」だが、
   確認キットの `04_second_root.sbk` (2 つ目のルートが末尾) は ShogiGUI 0.0.8.3 で読み込めて保存し直しても一致した。
   ただし角落ちの開始局面で定跡手が出るか (A の 04) は未確認。出なければ、保存時にルートを先頭へ並べ替える (元のバイト列の流用は諦める)。
