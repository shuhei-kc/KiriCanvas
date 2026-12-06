import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, AddMove, DeleteMove, History } from "../src/core/book/commands";
import { bookToSbk } from "../src/core/book/toSbk";
import { encodeEval, encodeSbk } from "../src/core/sbk/codec";

function bookOf(...lines: string[][]): { book: Book; h: History } {
  const book = Book.create();
  const h = new History(book);
  for (const line of lines) h.run(new AddLine(book.roots[0], line));
  return { book, h };
}

/** 手順の先の局面 (無ければ -1) */
function stateOf(book: Book, moves: string[]): number {
  let st = book.roots[0];
  for (const m of moves) {
    const i = book.findMove(st, m);
    if (i < 0) return -1;
    st = book.nextOf(st, i);
  }
  return st;
}

const movesOf = (book: Book, st: number) => Array.from({ length: book.moveCount(st) }, (_, i) => book.usiOf(st, i));
const sfenAfter = (book: Book, moves: string[]) => book.sfenOf(stateOf(book, moves));

describe("手を消すと、その続きは消したものとして扱う", () => {
  it("指し直しても続きは戻らない (保存して開き直したときと同じ)。Undo では全部戻る", () => {
    const { book, h } = bookOf(["7g7f", "3c3d", "2g2f"], ["2g2f", "8c8d"]);
    const root = book.roots[0];
    const a = stateOf(book, ["7g7f"]);
    book.setEvalsRaw(a, [encodeEval({ value: 50, depth: 30, selDepth: 0, nodes: 0n, variation: "" })]);
    const sfenA = book.sfenOf(a);
    h.run(new DeleteMove(root, "7g7f"));
    expect(book.isDeleted(a)).toBe(true);
    // 局面を探しても見つからない
    expect(book.findStateBySfen(sfenA)).toBe(-1);
    // 指し直すと新しい空の局面
    h.run(new AddMove(root, "7g7f"));
    const a2 = stateOf(book, ["7g7f"]);
    expect(a2).not.toBe(a);
    expect(movesOf(book, a2)).toEqual([]);
    expect(book.evalsRaw(a2)).toEqual([]);
    // 保存して開き直したものと同じ
    const reopened = Book.fromSbkBytes(encodeSbk(bookToSbk(book).file));
    expect(movesOf(reopened, stateOf(reopened, ["7g7f"]))).toEqual([]);
    // Undo 2 回で、消す前のまま (同じ局面・続き・評価値)
    h.undo();
    h.undo();
    expect(stateOf(book, ["7g7f"])).toBe(a);
    expect(movesOf(book, a)).toEqual(["3c3d"]);
    expect(book.evalsRaw(a).length).toBe(1);
    expect(book.findStateBySfen(sfenA)).toBe(a);
    // やり直しても、増えた局面を使い回す (やり直すたびに局面が増えない)
    const count = book.stateCount;
    h.redo();
    h.redo();
    expect(stateOf(book, ["7g7f"])).toBe(a2);
    expect(book.stateCount).toBe(count);
    expect(movesOf(book, a2)).toEqual([]);
  });

  it("別の手順から辿れる局面は残る (続きもそのまま)", () => {
    // ▲7六歩 △3四歩 ▲2六歩 と ▲2六歩 △3四歩 ▲7六歩 は同じ局面に着く
    const { book, h } = bookOf(["7g7f", "3c3d", "2g2f", "8c8d"], ["2g2f", "3c3d", "7g7f"]);
    const root = book.roots[0];
    const a = stateOf(book, ["7g7f"]);
    const b = stateOf(book, ["7g7f", "3c3d"]);
    const c = stateOf(book, ["7g7f", "3c3d", "2g2f"]);
    expect(stateOf(book, ["2g2f", "3c3d", "7g7f"])).toBe(c);
    h.run(new DeleteMove(root, "7g7f"));
    expect([book.isDeleted(a), book.isDeleted(b), book.isDeleted(c)]).toEqual([true, true, false]);
    expect(movesOf(book, c)).toEqual(["8c8d"]);
    // 指し直して同じ手順で着くと、別の手順から辿れる局面に合流する (続きもある)
    h.run(new AddLine(root, ["7g7f", "3c3d", "2g2f"]));
    expect(stateOf(book, ["7g7f", "3c3d", "2g2f"])).toBe(c);
    expect(stateOf(book, ["7g7f", "3c3d"])).not.toBe(b);
    expect(sfenAfter(book, ["7g7f", "3c3d"])).toBe(book.sfenOf(b));
  });

  it("もう一度消して指し直しても、新しい空の局面", () => {
    const { book, h } = bookOf(["7g7f", "3c3d"]);
    const root = book.roots[0];
    h.run(new DeleteMove(root, "7g7f"));
    h.run(new AddLine(root, ["7g7f", "8c8d"]));
    const a2 = stateOf(book, ["7g7f"]);
    h.run(new DeleteMove(root, "7g7f"));
    h.run(new AddMove(root, "7g7f"));
    const a3 = stateOf(book, ["7g7f"]);
    expect(a3).not.toBe(a2);
    expect(movesOf(book, a3)).toEqual([]);
    expect(bookToSbk(book).report.stateCount).toBe(2);
  });
});
