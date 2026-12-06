// テスト用の小さな例の定跡 (ユーザーの定跡ではない)。
// 手順違いの合流、無効の手、割り込みコメントを 1 つずつ含める。

import { Book } from "../src/core/book/book";
import { AddLine, History, SetComment, SetMoveProps } from "../src/core/book/commands";
import { pathFromRoot, resolvePath } from "../src/core/book/path";

export function sampleBook(): Book {
  const book = Book.create();
  const h = new History(book);
  const root = book.roots[0];
  const kakugawari = ["2g2f", "8c8d", "2f2e", "8d8e", "7g7f", "4a3b", "8h7g", "3c3d", "7i8h", "2b7g+", "8h7g", "3a2b"];
  const lines = [
    [...kakugawari, "3i3h", "7a7b"],
    // 手順を変えて同じ局面に合流する
    ["7g7f", "8c8d", "2g2f", "4a3b", "2f2e", "8d8e", "8h7g", "3c3d", "7i8h", "2b7g+", "8h7g", "3a2b"],
    ["2g2f", "8c8d", "2f2e", "8d8e", "7g7f", "4a3b", "6i7h", "3c3d"],
    ["7g7f", "3c3d", "2g2f", "4c4d", "2f2e", "2b3c"],
    ["7g7f", "3c3d", "8h2b+", "3a2b"],
  ];
  for (const line of lines) h.run(new AddLine(root, line));
  const at = (moves: string[]) => resolvePath(book, pathFromRoot(book, root, moves)).states.at(-1)!;
  h.run(new SetComment(at(kakugawari), "角換わりの基本図 (例)\n**角換わり基本図**"));
  // 重み 0 = 無効の例
  h.run(new SetMoveProps(at(kakugawari.slice(0, 6)), "6i7h", { weight: 0 }));
  return book;
}
