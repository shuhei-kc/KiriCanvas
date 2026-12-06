// 強調コメントのある局面までの手順を、1 行 1 手順の USI で書き出す。

import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, AddRoot, History, SetBodies, SetComment, SetRule } from "../src/core/book/commands";
import { pathFromRoot, pathToUsi, resolvePath } from "../src/core/book/path";
import { computeBodies, nodeMoves, unfold } from "../src/core/book/unfold";
import { buildFromGames } from "../src/core/formats/gameSet";
import { collectUsiLines, exportUsiLines } from "../src/core/formats/usiLines";

function make(start?: string): { book: Book; h: History; root: number; at: (moves: string[]) => number } {
  const book = start ? Book.create(start) : Book.create();
  const h = new History(book);
  const root = book.roots[0];
  const at = (moves: string[]) => resolvePath(book, pathFromRoot(book, root, moves)).states.at(-1)!;
  return { book, h, root, at };
}

/** 開始局面が 1 つの定跡で、書いた行が「強調コメントのある局面の本体ノードまでの手順」を表示ノードの順に並べたものと同じ */
function expectBodyLines(book: Book): void {
  const root = book.roots[0];
  const view = unfold(book, root);
  const rootSfen = book.rootSfen.get(root)!;
  const want: string[] = [];
  for (let node = 0; node < view.size; node++) {
    const state = view.state[node];
    if (state < 0 || view.bodyNode[state] !== node || !book.comment(state)?.includes("**")) continue;
    want.push(pathToUsi({ rootSfen, moves: nodeMoves(book, view, node) }));
  }
  expect(collectUsiLines(book)).toEqual(want);
}

describe("手順の一覧 (1 行 1 手順の USI) の書き出し", () => {
  it("強調コメントのある局面だけを書く (末端かどうかは見ない)", () => {
    const { book, h, root, at } = make();
    h.run(new AddLine(root, ["7g7f", "3c3d", "2g2f", "8c8d"]));
    h.run(new AddLine(root, ["2g2f", "8c8d"]));
    h.run(new SetComment(at(["7g7f", "3c3d"]), "途中の局面 **課題**")); // 途中
    h.run(new SetComment(at(["7g7f", "3c3d", "2g2f", "8c8d"]), "**課題 2**\n補足")); // 末端
    h.run(new SetComment(at(["2g2f"]), "強調の無いコメント")); // 書かない
    expect(collectUsiLines(book)).toEqual(["position startpos moves 7g7f 3c3d", "position startpos moves 7g7f 3c3d 2g2f 8c8d"]);
    const r = exportUsiLines(book);
    expect(r.lines).toBe(2);
    expect(new TextDecoder().decode(r.bytes)).toBe("position startpos moves 7g7f 3c3d\nposition startpos moves 7g7f 3c3d 2g2f 8c8d\n");
  });

  it("強調コメントが無ければ何も書かない", () => {
    const { book, h, root, at } = make();
    h.run(new AddLine(root, ["7g7f", "3c3d"]));
    h.run(new SetComment(at(["7g7f"]), "ただのコメント"));
    const r = exportUsiLines(book);
    expect(r.lines).toBe(0);
    expect(r.bytes.length).toBe(0);
  });

  it("開始局面そのものと、平手でない開始局面", () => {
    const a = make();
    a.h.run(new SetComment(a.root, "**ここから**"));
    expect(collectUsiLines(a.book)).toEqual(["position startpos"]);

    const sfen = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2";
    const b = make(sfen);
    b.h.run(new AddLine(b.root, ["3c3d", "2g2f"]));
    b.h.run(new SetComment(b.at(["3c3d", "2g2f"]), "**課題**"));
    expect(collectUsiLines(b.book)).toEqual([`position sfen ${sfen} moves 3c3d 2g2f`]);
  });

  it("同じ局面に何通りかで着いても 1 行 (本体までの手順)", () => {
    const { book, h, root, at } = make();
    h.run(new AddLine(root, ["7g7f", "3c3d", "2g2f"]));
    h.run(new AddLine(root, ["2g2f", "3c3d", "7g7f"])); // 同じ局面に合流
    const merged = at(["2g2f", "3c3d", "7g7f"]);
    h.run(new SetComment(merged, "**合流**"));
    expect(collectUsiLines(book)).toEqual(["position startpos moves 7g7f 3c3d 2g2f"]);
    expectBodyLines(book);
  });

  it("本体を手で別の出現に移すと、移した先までの手順を書く", () => {
    const { book, h, root, at } = make();
    h.run(new AddLine(root, ["7g7f", "3c3d", "2g2f", "8c8d"]));
    h.run(new AddLine(root, ["2g2f", "3c3d", "7g7f"])); // 同じ局面に合流
    const merged = at(["2g2f", "3c3d", "7g7f"]);
    h.run(new SetComment(merged, "**合流**"));
    h.run(new SetComment(at(["2g2f", "3c3d", "7g7f", "8c8d"]), "**合流の先**"));
    h.run(new SetBodies([[merged, at(["2g2f", "3c3d"])]]));
    expect(collectUsiLines(book)).toEqual(["position startpos moves 2g2f 3c3d 7g7f", "position startpos moves 2g2f 3c3d 7g7f 8c8d"]);
    expectBodyLines(book);
    h.undo();
    expect(collectUsiLines(book)).toEqual(["position startpos moves 7g7f 3c3d 2g2f", "position startpos moves 7g7f 3c3d 2g2f 8c8d"]);
  });

  it("方針が「最も長い」なら最も長い出現までの手順。行の並びはツリーの上から", () => {
    const { book, h, root, at } = make();
    h.run(new AddLine(root, ["5i6h", "5a4b", "2g2f"])); // 2 手で着く
    h.run(new AddLine(root, ["5i5h", "5a5b", "5h6h", "5b4b"])); // 同じ局面に 4 手で着く
    const merged = at(["5i6h", "5a4b"]);
    expect(at(["5i5h", "5a5b", "5h6h", "5b4b"])).toBe(merged);
    h.run(new SetComment(at(["5i6h"]), "**a**"));
    h.run(new SetComment(merged, "**合流**"));
    h.run(new SetComment(at(["5i6h", "5a4b", "2g2f"]), "**合流の先**"));
    h.run(new SetComment(at(["5i5h"]), "**b**"));
    expect(collectUsiLines(book)).toEqual([
      "position startpos moves 5i6h",
      "position startpos moves 5i6h 5a4b",
      "position startpos moves 5i6h 5a4b 2g2f",
      "position startpos moves 5i5h",
    ]);
    expectBodyLines(book);

    const want = computeBodies(book, book.roots, "longest");
    const changes: Array<[number, number]> = [];
    for (let s = 0; s < book.stateCount; s++) if (want[s] >= 0 && want[s] !== book.bodyParent[s]) changes.push([s, want[s]]);
    h.run(new SetRule("longest"));
    h.run(new SetBodies(changes));
    expect(collectUsiLines(book)).toEqual([
      "position startpos moves 5i6h",
      "position startpos moves 5i5h",
      "position startpos moves 5i5h 5a5b 5h6h 5b4b",
      "position startpos moves 5i5h 5a5b 5h6h 5b4b 2g2f",
    ]);
    expectBodyLines(book);
  });

  it("いま見ているツリーを渡しても同じ", () => {
    const { book, h, root, at } = make();
    h.run(new AddLine(root, ["7g7f", "3c3d", "2g2f"]));
    h.run(new AddLine(root, ["2g2f", "3c3d", "7g7f"]));
    const merged = at(["2g2f", "3c3d", "7g7f"]);
    h.run(new SetComment(merged, "**合流**"));
    h.run(new SetComment(at(["2g2f"]), "**b**"));
    h.run(new SetBodies([[merged, at(["2g2f", "3c3d"])]]));
    const lines = collectUsiLines(book);
    expect(lines).toEqual(["position startpos moves 2g2f", "position startpos moves 2g2f 3c3d 7g7f"]);
    expect(collectUsiLines(book, unfold(book, root))).toEqual(lines);
  });

  it("開始局面が複数: 開始局面の順に各ツリーを書き、先のツリーで書いた局面は書かない", () => {
    const { book, h, root, at } = make();
    h.run(new AddLine(root, ["7g7f", "3c3d", "2g2f"]));
    const sfen = "lnsgkgsnl/1r5b1/ppppppppp/9/9/7P1/PPPPPPP1P/1B5R1/LNSGKGSNL w - 2"; // 平手から 2g2f
    const add = new AddRoot(sfen);
    h.run(add);
    const second = add.state;
    h.run(new AddLine(second, ["3c3d", "7g7f"])); // 1 つ目のツリーの局面に着く
    const merged = at(["7g7f", "3c3d", "2g2f"]);
    expect(book.nextOf(book.nextOf(second, 0), 0)).toBe(merged);
    h.run(new SetComment(merged, "**両方から着く**"));
    h.run(new SetComment(book.nextOf(second, 0), "**2 つ目だけ**"));
    const lines = collectUsiLines(book);
    expect(lines).toEqual(["position startpos moves 7g7f 3c3d 2g2f", `position sfen ${book.rootSfen.get(second)} moves 3c3d`]);
    // 2 つ目のツリーを見ているときも同じ
    expect(collectUsiLines(book, unfold(book, second))).toEqual(lines);
  });

  it("書いたものは「開く…」の読み込み (1 行 1 局の USI) でそのまま読める", () => {
    const { book, h, root, at } = make();
    h.run(new AddLine(root, ["7g7f", "3c3d", "2g2f"]));
    h.run(new AddLine(root, ["7g7f", "8c8d"]));
    h.run(new SetComment(at(["7g7f", "3c3d", "2g2f"]), "**a**"));
    h.run(new SetComment(at(["7g7f", "8c8d"]), "**b**"));
    const text = new TextDecoder().decode(exportUsiLines(book).bytes);
    const back = buildFromGames(text);
    expect(back.games).toBe(2);
    expect(back.skipped).toBe(0);
    expect(back.illegal).toBe(0);
    const b = back.book;
    const r0 = b.roots[0];
    const after76 = b.nextOf(r0, b.findMove(r0, "7g7f"));
    expect(b.findMove(after76, "3c3d")).toBeGreaterThanOrEqual(0);
    expect(b.findMove(after76, "8c8d")).toBeGreaterThanOrEqual(0);
  });
});
