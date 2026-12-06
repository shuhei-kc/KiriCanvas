// 強調コメント (局面コメントの **…**。ツリーに出る部分) のある局面までの手順を、1 行 1 手順の USI で書き出す。
// やねうら王のペタショック定跡で開始局面を並べる peta_start_sfens.txt と同じ形。
//
//   position startpos moves 7g7f 3c3d ...
//   position sfen <SFEN> moves ...
//
// 読み込み (gameSet.ts の 1 行 1 局の USI) と同じ形なので、書いたものは「開く…」でそのまま開ける。
// - 書くのは、局面コメントに **強調** のある局面 (inlineComment が空でない) だけ。開始局面から辿れるものに限る
// - 手順は、ツリーでその局面の本体 (続きが並んでいる出現 = コメントの出ている所) までの手順。
//   同じ局面に何通りかで着いても、書くのは本体の 1 行だけ
// - 行の並びはツリーの上から。折りたたみは表示だけなので、畳んだ所も書く
// - 開始局面が複数あるときは、開始局面の順に各ツリーを書く。先のツリーで書いた局面は、後のツリーでは書かない
//   (先の開始局面から辿れる局面の先は、すべて先の開始局面から辿れる。なので後のツリーで書く局面は、本体までの道も
//   先のツリーに無い局面だけを通り、飛ばしても残りの手順は変わらない)
// - コメントの中身は書かない (手順だけ)

import { Book } from "../book/book";
import { pathToUsi } from "../book/path";
import { NODE_BODY, type TreeView, unfold } from "../book/unfold";
import { inlineComment } from "../layout/treeLayout";

export interface UsiLinesResult {
  bytes: Uint8Array;
  /** 書いた手順の数 */
  lines: number;
}

/**
 * 強調コメントのある局面までの手順 (USI の position の行)。ツリーの順。
 * shown にいま見ているツリーを渡すと、その開始局面の分はそれを使う (ほかの開始局面のツリーは作る)。
 */
export function collectUsiLines(book: Book, shown?: TreeView): string[] {
  const done = new Uint8Array(book.stateCount);
  const out: string[] = [];
  for (const root of book.roots) {
    if (done[root]) continue;
    const view =
      shown && shown.root === root && shown.bodyNode.length >= book.stateCount ? shown : unfold(book, root, book.bodyParent);
    /** 局面 t の本体が、局面 s の下に並んでいるか */
    const bodyUnder = (s: number, t: number): boolean => {
      const node = view.bodyNode[t];
      if (node < 0 || view.kind[node] !== NODE_BODY) return false;
      const p = view.parent[node];
      return p >= 0 && view.state[p] === s;
    };
    done[root] = 1;
    const rootSfen = book.rootSfen.get(root)!;
    const moves: string[] = [];
    // 本体の枝だけを、手の並びの順に深さ優先で辿る (= ツリーの上から)。i < 0 は「この局面に着いたところ」
    const stack: Array<{ state: number; i: number }> = [{ state: root, i: -1 }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (top.i < 0) {
        top.i = 0;
        if (inlineComment(book.comment(top.state))) out.push(pathToUsi({ rootSfen, moves: [...moves] }));
      }
      if (top.i < book.moveCount(top.state)) {
        const i = top.i++;
        const t = book.nextOf(top.state, i);
        if (t < 0 || done[t] || !bodyUnder(top.state, t)) continue;
        done[t] = 1;
        moves.push(book.usiOf(top.state, i));
        stack.push({ state: t, i: -1 });
        continue;
      }
      stack.pop();
      if (stack.length) moves.pop();
    }
  }
  return out;
}

export function exportUsiLines(book: Book, shown?: TreeView): UsiLinesResult {
  const lines = collectUsiLines(book, shown);
  return { bytes: new TextEncoder().encode(lines.length ? lines.join("\n") + "\n" : ""), lines: lines.length };
}
