import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, History } from "../src/core/book/commands";
import { NODE_MERGE } from "../src/core/book/unfold";
import { encodeEval } from "../src/core/sbk/codec";
import { Session } from "../src/ui/session";

/** 手順を足した定跡 (同じ局面に別の手順で着くと合流になる) */
function sessionOf(...lines: string[][]): Session {
  const book = Book.create();
  const h = new History(book);
  for (const line of lines) h.run(new AddLine(book.roots[0], line));
  return new Session(book, "test.sbk");
}

/** 手順の先の局面 */
function stateOf(s: Session, moves: string[]): number {
  let st = s.book.roots[0];
  for (const m of moves) {
    const i = Array.from({ length: s.book.moveCount(st) }, (_, k) => k).find((k) => s.book.usiOf(st, k) === m);
    if (i === undefined) throw new Error(m);
    st = s.book.nextOf(st, i);
  }
  return st;
}

const value = (s: Session, st: number) => (s.book.evalsRaw(st).length ? s.book.evalsRaw(st)[0] : null);

describe("このノード以下の評価値を消す", () => {
  it("そのノードと下に出ているノードの局面だけ消し、Undo 1 回で戻る", () => {
    const s = sessionOf(["7g7f", "3c3d", "2g2f"], ["7g7f", "8c8d"], ["2g2f", "8c8d"]);
    const all = [[], ["7g7f"], ["7g7f", "3c3d"], ["7g7f", "3c3d", "2g2f"], ["7g7f", "8c8d"], ["2g2f"], ["2g2f", "8c8d"]].map((m) => stateOf(s, m));
    all.forEach((st, i) => s.book.setEvalsRaw(st, [encodeEval({ value: i * 10, depth: 20, selDepth: 0, nodes: 0n, variation: "" })]));
    const before = all.map((st) => value(s, st));
    // ▲7六歩 のノード以下
    const node = s.view.bodyNode[stateOf(s, ["7g7f"])];
    expect(s.evalStatesBelow(node).length).toBe(4);
    expect(s.clearEvalsBelow(node)).toBe(4);
    expect(all.map((st) => value(s, st) !== null)).toEqual([true, false, false, false, false, true, true]);
    expect(s.history.peekUndo()?.label).toBe("評価値を消す");
    // 戻すと元のバイト列のまま
    s.undo();
    expect(all.map((st) => value(s, st))).toEqual(before);
    s.redo();
    expect(value(s, stateOf(s, ["7g7f", "8c8d"]))).toBeNull();
    // 評価値の無いノードでは何もしない (Undo の段も増やさない)
    const depth = s.history.saveMark().depth;
    expect(s.clearEvalsBelow(node)).toBe(0);
    expect(s.history.saveMark().depth).toBe(depth);
  });

  it("合流スタブはその局面まで (続きは辿らない)", () => {
    // ▲7六歩 △8四歩 ▲2六歩 と ▲2六歩 △8四歩 ▲7六歩 は同じ局面に着く
    const s = sessionOf(["2g2f", "8c8d", "7g7f", "3c3d"], ["7g7f", "8c8d", "2g2f"]);
    const merged = stateOf(s, ["7g7f", "8c8d", "2g2f"]);
    const after = stateOf(s, ["2g2f", "8c8d", "7g7f", "3c3d"]);
    for (const st of [merged, after]) s.book.setEvalsRaw(st, [encodeEval({ value: 1, depth: 1, selDepth: 0, nodes: 0n, variation: "" })]);
    const branch = s.view.bodyNode[stateOf(s, ["7g7f"])];
    // この枝では合流スタブ (同じ局面の本体は別の枝)
    let stub = -1;
    for (let n = 0; n < s.view.size; n++) if (s.view.kind[n] === NODE_MERGE && s.view.state[n] === merged) stub = n;
    expect(stub).toBeGreaterThanOrEqual(0);
    let a = stub;
    while (a >= 0 && a !== branch) a = s.view.parent[a];
    expect(a).toBe(branch);
    expect(s.evalStatesBelow(branch)).toEqual([merged]);
    s.clearEvalsBelow(branch);
    expect(value(s, merged)).toBeNull();
    expect(value(s, after)).not.toBeNull();
  });
});
