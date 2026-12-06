# ShogiGUI との互換性確認手順 (Windows)

KiriCanvas は `.sbk` を主な保存形式にしている。ShogiGUI と往復できるかを、確認キット (`tools/sbk-kit.ts`) で作ったファイルで確かめる。
ShogiGUI が入っている Windows 機で行う。

## 確かめたいこと (優先順)

1. **KiriCanvas で編集した .sbk を ShogiGUI で開くと、定跡手・重み・評価記号・コメント・評価値が期待どおりに出るか。**
   特に、KiriCanvas が新しく作った局面 (ハッシュ値が 0) でも定跡手が出るか。
2. **ShogiGUI で保存し直したファイルを KiriCanvas が読むと、中身が一致するか。**
3. **ShogiGUI はハッシュ (BoardKey / HandKey) を読み込み時に計算し直すか。**
   ハッシュを 0 にしたファイルを保存し直すと元の値が入るなら、計算し直している。
4. **ShogiGUI で編集した内容が、.sbk のどのフィールドにどう入るか。**
5. **KiriCanvas の独自フィールド (本体の位置・本体の方針) を書いたファイルを ShogiGUI が読めるか。**
   保存し直したときに独自フィールドが残るか (消えるなら、ShogiGUI を通すと本体の位置は既定の「最も短い出現」に戻る)。

## これまでに確かめたこと (ShogiGUI 0.0.8.3)

- 00・01: 開始局面・3 手目の定跡手が出る。ハッシュ 0 (01) でも、開始局面・3 手目・異なる 2 手順で着く合流局面で定跡手が出る。
  保存し直すと 00 は元と一致し、01 は全局面に正しいハッシュが入って元の定跡と一致する。
- 02〜05: すべて読み込め、別名で保存し直しても `verify`・`diff` で一致する。05 の独自フィールド (9000・9001) も残る。
- 03 (アプリの保存と同じ形): 定跡が使え、新しい局面もツリーで強調される (ハッシュが混ざった 02 では出ない)。コメントと評価値は記録のまま表示される。
- ShogiGUI のエンジン検討から「定跡に追加」した評価値は、**先手から見た値**で記録される。

**まだ確かめていない**: 02〜05 の重み・評価記号・2 つ目の開始局面の表示 (A) と、ShogiGUI で編集した内容の読み戻し (C)。

## 準備

- Node.js 22 以降
- ShogiGUI で保存した `.sbk` (同梱の `tests/fixtures/sample.sbk` は局面のハッシュが 0 なので、01・02 のハッシュの確かめには使えない。
  下のコマンドの `tests/fixtures/sample.sbk` を、ShogiGUI で保存した定跡のパスに替える)

```powershell
npm ci
npx tsx tools/sbk-kit.ts make tests/fixtures/sample.sbk kit-out/sample
```

`kit-out/sample/` に次のファイルができる。`kit-out/` は git の対象外。

| ファイル | 内容 |
| --- | --- |
| `00_identity.sbk` | 元のファイルを KiriCanvas で読んで書き戻したもの (元とバイト単位で同じ) |
| `01_zero_keys.sbk` | 全局面のハッシュを 0 にしたもの |
| `02_edited.sbk` | KiriCanvas で編集したもの。既存局面のハッシュは元のまま、新しい局面だけ 0 (いまのアプリはこの形では保存しない。混在の扱いを見るために残す) |
| `03_edited_zero_keys.sbk` | 02 と同じ編集で、全局面のハッシュを 0 にしたもの (いまのアプリの保存と同じ形) |
| `04_second_root.sbk` | ルート局面 (角落ちの開始局面) を 1 つ足したもの |
| `05_kiricanvas_fields.sbk` | KiriCanvas の独自フィールドを書いたもの: 合流局面 1 つの本体を既定でない出現へ移し (局面のフィールド 9001)、本体の方針を「最も長い出現」にした (トップのフィールド 9000) |
| `checklist.md` | ShogiGUI で見る局面と、期待する表示 |
| `manifest.json` | `verify` コマンド用の期待値 |

02 / 03 の編集内容: 開始局面から新しい手順を 4 手追加、重み (5 と 0)、評価記号 4 種、
局面コメント (改行・`**強調**`・半角全角)、評価値 (先手番の局面に +123、後手番の局面に -456)、
定跡手の並べ替え、合流している枝の削除、作者・説明。

> 手元の定跡でも同じことができる (`make <その.sbk> kit-out/private`)。
> ただし、出力の `checklist.md` と `manifest.json` には局面や指し手がそのまま入る。
> **リポジトリにコミットしない、報告にも中身を書かない** (一致したかどうかだけ報告する)。

## A. ShogiGUI での表示 (確認 1)

`checklist.md` の順に、各ファイルを ShogiGUI で定跡ファイルとして開き、
書かれた手順まで進めて定跡の表示を確かめる。手順は KIF を棋譜として貼り付けると早い。

特に見てほしい点:

- `E1-new-4`: 新しい局面でツリーの強調が出るか。混在の 02 では出ず、全局面 0 の 03 では出る (ShogiGUI は混在のファイルのハッシュを計算し直さないため)。
- `01_zero_keys.sbk` の `V1-transposition` / `V1-transposition-2`: 同じ局面に違う手順で着いても定跡手が出るか。
  出なければ、ShogiGUI はファイルのハッシュで局面を引いている (0 だと引けない)。
- `02_edited.sbk` / `03_edited_zero_keys.sbk` の `E1-new-*`: 新しく作った局面で定跡手が出るか。
- `E3-mark*`: 評価記号がどう表示されるか (記号・文字をそのまま記録)。
- `E4-comment*`: 改行がそのまま出るか、`**強調**` がどう見えるか。
- `E5-eval-a` / `E5-eval-b`: +123 と -456 がどう表示されるか。
  **先手から見た値として出るのか、その局面の手番側から見た値として出るのか**を記録する。
- `04_second_root.sbk`: 角落ち (上手が先に指す) の開始局面で定跡手が出るか。
- `05_kiricanvas_fields.sbk`: 開けるか (読み込みエラーにならないか)、開始局面と `V5-transposition` で定跡手が出るか。
  保存し直したら B の `verify` に加えて `dump` で独自フィールド (9000 / 9001) が残っているかを記録する。

## B. ShogiGUI で保存し直したファイル (確認 2・3)

各ファイルを ShogiGUI で開き、何も変えずに別名で保存する。名前は元の名前の後ろに
`.resaved` を付ける (例 `02_edited.resaved.sbk`)。保存できない場合はその旨を記録する。

```powershell
# 期待値との照合 (ファイル名の先頭で manifest の項目を選ぶ)
npx tsx tools/sbk-kit.ts verify kit-out/sample/manifest.json kit-out/sample/02_edited.resaved.sbk
npx tsx tools/sbk-kit.ts verify kit-out/sample/manifest.json kit-out/sample/03_edited_zero_keys.resaved.sbk

# 中身の違い (並び順も見る)
npx tsx tools/sbk-kit.ts diff kit-out/sample/02_edited.sbk kit-out/sample/02_edited.resaved.sbk --order

# ハッシュを計算し直したか: 元のファイルと比べてハッシュの違いが無ければ、計算し直している
npx tsx tools/sbk-kit.ts diff tests/fixtures/sample.sbk kit-out/sample/01_zero_keys.resaved.sbk --keys
npx tsx tools/sbk-kit.ts diff kit-out/sample/02_edited.sbk kit-out/sample/03_edited_zero_keys.resaved.sbk --keys
```

## C. ShogiGUI で編集したファイル (確認 4)

`00_identity.sbk` を ShogiGUI で開き、次の編集をして `10_shogigui_edits.sbk` として保存する。
どの局面で何をしたかをメモしておく。

1. ある局面にコメントを付ける (例「ShogiGUIで追加」)
2. ある指し手の重みを 7 にする
3. 評価記号 (絶対手・好手・疑問手・悪手など、選べるものすべて) を別々の手に付ける
4. 定跡にない手を 1 手追加する (新しい局面ができる)
5. 定跡手を 1 手削除する
6. できれば、エンジンの解析結果 (評価値) を定跡に登録する。**先手番の局面と後手番の局面の両方で**、
   ShogiGUI の画面に出ていた評価値 (符号つき) をメモする。符号がはっきり出るよう、
   **後手番で、先手が大きく良い局面** (例: 先手が飛車をただで取った直後) を選ぶ。ShogiGUI の画面が +(先手有利) で
   `dump` で記録が + なら「先手から見た値」(これまでの確認と同じ)。
   あわせて `dump` で、読み筋 (Variation) の書き方 (USI の手か日本語か) とエンジン名を見る。
   できれば詰みのある局面も 1 つ登録し、詰みの値がどう記録されるかを見る

```powershell
npx tsx tools/sbk-kit.ts diff kit-out/sample/00_identity.sbk kit-out/sample/10_shogigui_edits.sbk --order --keys --all
npx tsx tools/sbk-kit.ts dump kit-out/sample/10_shogigui_edits.sbk --nondefault
```

## 報告の形

- A: `checklist.md` の各項目について「一致 / 違う (どう表示されたか) / 表示されない」。スクリーンショットがあれば添える
- B: 各コマンドの出力 (そのまま貼る)
- C: どの局面で何をしたかのメモ、上の 2 つのコマンドの出力、評価値の画面表示のメモ
- ShogiGUI のバージョン

## コマンド一覧

```text
npx tsx tools/sbk-kit.ts make <元の.sbk> <出力フォルダ>
npx tsx tools/sbk-kit.ts verify <manifest.json> <確かめる.sbk>
npx tsx tools/sbk-kit.ts diff <a.sbk> <b.sbk> [--keys] [--order] [--all]
npx tsx tools/sbk-kit.ts dump <.sbk> [--usi "position startpos moves ..."] [--nondefault]
```
