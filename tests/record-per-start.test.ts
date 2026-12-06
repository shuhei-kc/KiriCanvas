// 棋譜は開始局面ごとに 1 つ: 同じ開始局面なら、どのタブで見ていても同じ棋譜で、最後に触った状態が続く。

import { beforeEach, describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, History } from "../src/core/book/commands";
import { Session, newSession, session } from "../src/ui/session";
import { addTab, closeTab, selectTab, tabs } from "../src/ui/tabs";

/** 平手ではない開始局面 (後手番から。平手の定跡には無い局面) */
const OTHER = "lnsgkgsnl/1r7/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1";
/** 平手から 7g7f の局面 (平手の定跡の中にある) */
const AFTER_76 = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2";

function sessionOf(rootSfen: string | undefined, ...lines: string[][]): Session {
  const book = rootSfen ? Book.create(rootSfen) : Book.create();
  const h = new History(book);
  for (const line of lines) h.run(new AddLine(book.roots[0], line));
  return new Session(book, "test.sbk");
}

/** タブを開き直す (最初のタブを first にする) */
function openOnly(first: Session): void {
  tabs.value = [first];
  session.value = first;
}

const never = async () => false;
const CSA = "V2.2\nPI\n+\n+7776FU\n'*先手の初手\n-3334FU\n+2726FU\n%TORYO\n";
const KIF_BRANCH = `手合割：平手
手数----指手---------消費時間--
   1 ７六歩(77)
   2 ３四歩(33)
   3 ２六歩(27)

変化：2手
   2 ８四歩(83)
   3 ２六歩(27)
`;

describe("棋譜は開始局面ごとに 1 つ", () => {
  let a: Session;
  let b: Session;
  let c: Session;
  beforeEach(() => {
    // a・c は平手 (X)、b は別の開始局面 (Y)。前のテストの棋譜を残さないよう、X と Y の棋譜を空にしてから始める
    a = sessionOf(undefined, ["7g7f", "3c3d", "2g2f"]);
    b = sessionOf(OTHER, ["3c3d", "7g7f"]);
    c = sessionOf(undefined, ["7g7f", "8c8d"]);
    openOnly(a);
    addTab(b);
    b.clearRecord();
    addTab(c);
    c.clearRecord();
    selectTab(a);
  });

  it("X → Y → X とタブを移っても、X の棋譜は最後に触った状態が続く (移った先のタブの古い棋譜にならない)", () => {
    a.goToMoves(["7g7f", "3c3d", "2g2f"]);
    selectTab(c);
    expect(c.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    c.goToMoves(["7g7f", "8c8d"]); // c で X の棋譜を触る
    selectTab(a);
    a.goToMoves(["7g7f", "3c3d", "2g2f"]);
    a.seek(2);
    selectTab(b);
    expect(b.record.moves).toEqual([]);
    selectTab(c);
    expect(c.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(c.record.ply).toBe(2);
    // 変化もそのまま (c で指した 8c8d)
    expect(c.record.variations[0].children.map((n) => n.usi)).toEqual(["3c3d", "8c8d"]);
    // c の定跡に無い手があるので、ツリーは辿れる所まで
    expect(c.cursor.path).toEqual(["7g7f"]);
    expect(c.state).toBe(-1);
  });

  it("Y の棋譜も Y のもの: X のタブから戻ると続く", () => {
    selectTab(b);
    b.goToMoves(["3c3d", "7g7f"]);
    b.seek(1);
    selectTab(a);
    a.goToMoves(["7g7f"]);
    selectTab(b);
    expect(b.record.moves).toEqual(["3c3d", "7g7f"]);
    expect(b.record.ply).toBe(1);
    selectTab(a);
    expect(a.record.moves).toEqual(["7g7f"]);
  });

  it("読み込んだ棋譜のコメント・終局・貼り付けた分岐も、棋譜と一緒に動く", async () => {
    await a.loadRecord(CSA, false, never);
    expect(a.recordCommentOf(["7g7f"])).toBe("先手の初手");
    expect(a.recordEndOf(["7g7f", "3c3d", "2g2f"])).not.toBeNull();
    selectTab(b);
    expect(b.recordCommentOf(["7g7f"])).toBe("");
    selectTab(c);
    expect(c.recordCommentOf(["7g7f"])).toBe("先手の初手");
    expect(c.recordEndOf(["7g7f", "3c3d", "2g2f"])).toEqual(a.recordEndOf(["7g7f", "3c3d", "2g2f"]));
    // 貼り付けた分岐 (定跡に反映するときに一緒に足す)
    await c.loadRecord(KIF_BRANCH, true, never);
    expect(c.recordCommentOf(["7g7f"])).toBe("");
    selectTab(b);
    selectTab(a);
    expect(a.recordCommentOf(["7g7f"])).toBe("");
    expect(a.recordEndOf(["7g7f", "3c3d", "2g2f"])).toBeNull();
    a.reflectRecord();
    const after76 = a.book.nextOf(a.root, a.book.findMove(a.root, "7g7f"));
    expect(a.book.findMove(after76, "8c8d")).toBeGreaterThanOrEqual(0);
  });

  it("棋譜を消したことも続く", () => {
    a.goToMoves(["7g7f", "3c3d"]);
    selectTab(c);
    c.clearRecord();
    selectTab(b);
    selectTab(a);
    expect(a.record.moves).toEqual([]);
    expect(a.record.variations).toEqual([]);
  });

  it("タブを閉じても、その開始局面の棋譜は残る (あとで同じ開始局面のタブで続く)", () => {
    a.goToMoves(["7g7f", "3c3d"]);
    closeTab(c);
    closeTab(a); // 選んでいたタブを閉じる: 残った b (Y) へ
    expect(session.value).toBe(b);
    expect(b.record.moves).toEqual([]);
    const d = sessionOf(undefined, ["7g7f"]);
    addTab(d);
    expect(d.record.moves).toEqual(["7g7f", "3c3d"]);
    expect(d.record.ply).toBe(2);
    expect(d.cursor.path).toEqual(["7g7f"]);
  });

  it("開始局面が違うタブへ移ったとき、同じ局面があればその局面を選ぶ (その開始局面の棋譜の上で)", () => {
    // a (平手) の 7g7f の局面を開始局面にした定跡
    const y = sessionOf(AFTER_76, ["3c3d"]);
    addTab(y);
    y.clearRecord();
    selectTab(a);
    a.goToMoves(["7g7f", "3c3d", "2g2f"]);
    selectTab(y);
    y.goToMoves(["3c3d"]);
    selectTab(a);
    // y の局面 (7g7f 3c3d) が a にあるので、そこを選ぶ。a の棋譜は続いている (先の手も残る)
    expect(a.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(a.record.ply).toBe(2);
  });

  it("1 つの定跡の中で開始局面を切り替えても、それぞれの開始局面の棋譜に戻る (無ければ空から)", async () => {
    const book = Book.create();
    new History(book).run(new AddLine(book.roots[0], ["7g7f", "3c3d", "2g2f"]));
    // この定跡だけにある 2 つ目の開始局面 (ほかのテストで棋譜を作っていない局面)
    const second = book.addRootState("lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL b - 3");
    const s = new Session(book, "roots.sbk");
    addTab(s);
    await s.loadRecord(CSA, false, never);
    s.seek(2);
    s.setRoot(second);
    expect(s.record.moves).toEqual([]);
    expect(s.recordCommentOf(["7g7f"])).toBe("");
    expect(s.recordEndOf(["7g7f", "3c3d", "2g2f"])).toBeNull();
    s.right();
    expect(s.record.moves).toEqual(["2g2f"]);
    s.setRoot(book.roots[0]);
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.record.ply).toBe(2);
    expect(s.cursor.path).toEqual(["7g7f", "3c3d"]);
    expect(s.recordCommentOf(["7g7f"])).toBe("先手の初手");
    expect(s.recordEndOf(["7g7f", "3c3d", "2g2f"])).not.toBeNull();
    s.setRoot(second);
    expect(s.record.moves).toEqual(["2g2f"]);
    expect(s.record.ply).toBe(1);
    expect(s.cursor.path).toEqual(["2g2f"]);
    // ほかのタブで同じ開始局面を見ても同じ棋譜 (手数だけ違う SFEN でも同じ開始局面)
    const y = sessionOf("lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL b - 1", ["2g2f"]);
    addTab(y);
    expect(y.record.moves).toEqual(["2g2f"]);
    selectTab(a);
    expect(a.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
  });

  it("何もしていない空のタブを置き換えて定跡を開いても、同じ開始局面なら棋譜は続く", () => {
    const empty = newSession();
    openOnly(a);
    a.goToMoves(["7g7f", "3c3d"]);
    addTab(empty);
    expect(empty.record.moves).toEqual(["7g7f", "3c3d"]);
    addTab(c); // 空のタブを置き換える
    expect(tabs.value).toEqual([a, c]);
    expect(c.record.moves).toEqual(["7g7f", "3c3d"]);
  });
});
