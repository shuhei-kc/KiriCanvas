// 本体 (子を並べる出現) の決め方: 指定が使えない局面は方針どおりの出現、開始局面 (ツリー) ごとに決める、
// 保存して開き直しても、どの開始局面のツリーも同じ形。

import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, AddMove, DeleteMove, History, SetBodies, SetRule } from "../src/core/book/commands";
import { bookToSbk } from "../src/core/book/toSbk";
import { NODE_BODY, NODE_LOOP, NODE_MERGE, type TreeView, bodyWarnings, unfold } from "../src/core/book/unfold";
import { decodeSbk, encodeSbk } from "../src/core/sbk/codec";
import { EXT_BODY_PARENT, readVarintField, varintField } from "../src/core/sbk/ext";
import { Session } from "../src/ui/session";
import { legalMoves, rng } from "./random";

/** 手順の先の局面 */
function at(book: Book, root: number, moves: string[]): number {
  let st = root;
  for (const m of moves) {
    const i = book.findMove(st, m);
    if (i < 0) throw new Error(`手が無い: ${m}`);
    st = book.nextOf(st, i);
  }
  return st;
}

/** 表示で、局面の本体が付いている親局面 (表示されていなければ -2) */
function bodyParentIn(view: TreeView, state: number): number {
  const b = view.bodyNode[state];
  if (b < 0) return -2;
  const p = view.parent[b];
  return p < 0 ? -1 : view.state[p];
}

/** ツリーの形 (候補順に辿る。局面は SFEN で書くので、保存して番号が変わっても比べられる) */
function treeShape(book: Book, root: number): string[] {
  const view = unfold(book, root);
  const children: number[][] = Array.from({ length: view.size }, () => []);
  for (let i = 1; i < view.size; i++) children[view.parent[i]].push(i);
  const out: string[] = [];
  const walk = (n: number) => {
    const p = view.parent[n];
    const usi = p >= 0 ? book.usiOf(view.state[p], view.moveIndex[n]) : "";
    out.push(`${view.depth[n]} ${view.kind[n]} ${usi} ${view.state[n] >= 0 ? book.sfenOf(view.state[n]) : "-"}`);
    for (const c of children[n]) walk(c);
  };
  walk(0);
  return out;
}

/** すべての開始局面のツリーの形 (開始局面の SFEN ごと) */
function allShapes(book: Book): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of book.roots) out[book.sfenOf(r)] = treeShape(book, r);
  return out;
}

function reopen(book: Book): Book {
  return Book.fromSbkBytes(encodeSbk(bookToSbk(book).file));
}

/** Session のツリーの形と配置 (ノード番号に依らない書き方) */
function sessionShape(s: Session): string[] {
  const out: string[] = [];
  const walk = (n: number, depth: number) => {
    const v = s.view;
    out.push(`${depth} ${v.kind[n]} ${v.state[n]} ${v.moveIndex[n]} @${s.layout.col[n]},${s.layout.row[n]}`);
    for (let c = s.links.firstChild[n]; c >= 0; c = s.links.nextSibling[c]) walk(c, depth + 1);
  };
  walk(0, 0);
  return out;
}

function expectSameAsFresh(s: Session): void {
  const t = new Session(s.book, "fresh.sbk");
  if (t.root !== s.root) t.setRoot(s.root);
  expect(sessionShape(s)).toEqual(sessionShape(t));
  expect(s.view.fallback).toBe(t.view.fallback);
  expect([...s.view.fallbackStates].sort()).toEqual([...t.view.fallbackStates].sort());
}

// 同じ局面 Q (▲７六歩 △３四歩) に着く 3 つの手順。SHORT は 2 手、LONG と FAR は 6 手
const SHORT = ["7g7f", "3c3d"];
const LONG = ["7g7f", "5a4b", "2h3h", "3c3d", "3h2h", "4b5a"];
const FAR = ["5i5h", "5a5b", "7g7f", "3c3d", "5h5i", "5b5a"];
// Q の次 (▲２六歩) の局面 R に、別の手順で着く (3 手)
const SIDE = ["2g2f", "3c3d", "7g7f"];

/**
 * FAR で Q を作り (本体は FAR の出現)、Q の下に R を作り (本体は Q の下)、SIDE・LONG・SHORT を足した定跡。
 * 開始局面の候補は FAR・SIDE・▲７六歩 の順。▲７六歩 の下は、shortFirst なら SHORT・LONG の順、そうでなければ LONG・SHORT の順
 */
function threeWays(shortFirst: boolean) {
  const book = Book.create();
  const h = new History(book);
  const root = book.roots[0];
  h.run(new AddLine(root, FAR));
  const q = at(book, root, FAR);
  h.run(new AddMove(q, "2g2f"));
  const r = at(book, root, [...FAR, "2g2f"]);
  h.run(new AddLine(root, SIDE));
  for (const line of shortFirst ? [SHORT, LONG] : [LONG, SHORT]) h.run(new AddLine(root, line));
  return { book, h, root, q, r };
}

describe("本体の枝を消すと、方針どおりの出現が本体になる (消す操作の中で指定を書き換える)", () => {
  it("最も短い出現へ移る (深さ優先で最初の出現ではない)。元に戻すと戻り、やり直すと同じ結果", () => {
    const { book, h, root, q, r } = threeWays(false);
    const before = treeShape(book, root);
    let view = unfold(book, root);
    expect(bodyParentIn(view, q)).toBe(at(book, root, FAR.slice(0, 5)));
    expect(view.fallback).toBe(0);

    // FAR の最後の手 (Q の本体の枝) を消す。深さ優先で最初に出会うのは LONG の出現 (6 手)、最も短いのは SHORT (2 手)
    h.run(new DeleteMove(at(book, root, FAR.slice(0, 5)), "5b5a"));
    view = unfold(book, root);
    expect(bodyParentIn(view, q)).toBe(at(book, root, ["7g7f"]));
    expect(view.depth[view.bodyNode[q]]).toBe(2);
    // 指定を書き換えたので、使えない指定は残らない
    expect(view.fallback).toBe(0);
    expect(book.bodyParent[q]).toBe(at(book, root, ["7g7f"]));
    // Q の本体は方針どおりなので、Q の警告は出ない
    expect(bodyWarnings(view, "shortest").map((w) => w.state)).not.toContain(q);
    // R の指定 (Q の下) は使えるので、R は Q の下のまま (方針どおりなら SIDE の出現だが、勝手に動かさない)
    expect(bodyParentIn(view, r)).toBe(q);
    const after = treeShape(book, root);

    // 元に戻すと指定も戻る。やり直すと同じ結果
    h.undo();
    expect(treeShape(book, root)).toEqual(before);
    expect(book.bodyParent[q]).toBe(at(book, root, FAR.slice(0, 5)));
    expect(unfold(book, root).fallback).toBe(0);
    h.redo();
    expect(treeShape(book, root)).toEqual(after);
    expect(book.bodyParent[q]).toBe(at(book, root, ["7g7f"]));

    // 消した手を足し直しても、本体は戻らない (元に戻す、でだけ戻る)
    h.run(new AddMove(at(book, root, FAR.slice(0, 5)), "5b5a"));
    view = unfold(book, root);
    expect(bodyParentIn(view, q)).toBe(at(book, root, ["7g7f"]));
    expect(view.fallback).toBe(0);
  });

  it("本体のある枝を根元から消しても同じ (指定の親が、消した続きに入る)", () => {
    for (const rule of ["shortest", "longest"] as const) {
      const { book, h, root, q, r } = threeWays(rule === "longest");
      if (rule === "longest") h.run(new SetRule("longest"));
      const before = treeShape(book, root);
      const oldParent = book.bodyParent[q];
      h.run(new DeleteMove(root, "5i5h"));
      expect(book.isDeleted(oldParent)).toBe(true);
      const view = unfold(book, root);
      expect(view.fallback).toBe(0);
      expect(view.depth[view.bodyNode[q]]).toBe(rule === "longest" ? 6 : 2);
      expect(book.bodyParent[q]).toBe(at(book, root, rule === "longest" ? LONG.slice(0, 5) : ["7g7f"]));
      expect(bodyParentIn(view, r)).toBe(q);
      const after = treeShape(book, root);
      h.undo();
      expect(treeShape(book, root)).toEqual(before);
      expect(book.bodyParent[q]).toBe(oldParent);
      h.redo();
      expect(treeShape(book, root)).toEqual(after);
    }
  });

  it("消した後に短い手順を足しても、本体は動かない", () => {
    const HOLD = ["2h1h", "5a6b", "7g7f", "3c3d", "1h2h", "6b5a"];
    const ROOK = ["2h3h", "5a4b", "7g7f", "3c3d", "3h2h", "4b5a"];
    const s = new Session(Book.create(), "test.sbk");
    const root = s.root;
    for (const line of [HOLD, ROOK, ["7g7f"]]) s.run(new AddLine(root, line));
    const q = at(s.book, root, HOLD);
    s.run(new DeleteMove(at(s.book, root, HOLD.slice(0, 5)), "6b5a"));
    const rook = at(s.book, root, ROOK.slice(0, 5));
    expect(bodyParentIn(s.view, q)).toBe(rook);
    expect(s.view.fallback).toBe(0);
    const rebuilds = s.stats.rebuilds;
    // 2 手で着く手を足す: 合流スタブが付き、警告に出るだけ (増分で直せる)
    s.run(new AddMove(at(s.book, root, ["7g7f"]), "3c3d"));
    expect(bodyParentIn(s.view, q)).toBe(rook);
    expect(s.warnings.map((w) => w.state)).toEqual([q]);
    expect(s.stats.rebuilds).toBe(rebuilds);
    expectSameAsFresh(s);
  });

  it("方針が「最も長い」なら、最も長い出現へ移る。その後に方針を変えても動かない", () => {
    const { book, h, root, q } = threeWays(true);
    h.run(new SetRule("longest"));
    const before = treeShape(book, root);
    // 深さ優先で最初に出会うのは SHORT の出現 (2 手)、最も長いのは LONG (6 手)
    h.run(new DeleteMove(at(book, root, FAR.slice(0, 5)), "5b5a"));
    const view = unfold(book, root);
    expect(bodyParentIn(view, q)).toBe(at(book, root, LONG.slice(0, 5)));
    expect(view.depth[view.bodyNode[q]]).toBe(6);
    expect(bodyWarnings(view, "longest").map((w) => w.state)).not.toContain(q);
    h.run(new SetRule("shortest"));
    expect(unfold(book, root).depth[unfold(book, root).bodyNode[q]]).toBe(6);
    expect(bodyWarnings(unfold(book, root), "shortest").map((w) => w.state)).toContain(q);
    h.undo();
    h.undo();
    expect(treeShape(book, root)).toEqual(before);
  });

  it("画面 (Session) でも同じ。増分で直した表示は、開き直したときと同じ", () => {
    const { book, root, q } = threeWays(false);
    const s = new Session(book, "test.sbk");
    const initial = sessionShape(s);
    const farParent = at(book, root, FAR.slice(0, 5));
    s.run(new DeleteMove(farParent, "5b5a"));
    expect(bodyParentIn(s.view, q)).toBe(at(book, root, ["7g7f"]));
    expect(s.warnings.map((w) => w.state)).not.toContain(q);
    expectSameAsFresh(s);
    expect(s.view.fallback).toBe(0);
    s.run(new AddMove(q, "8c8d"));
    expectSameAsFresh(s);
    s.run(new AddMove(at(book, root, ["2g2f"]), "8c8d"));
    expectSameAsFresh(s);
    // 既にある局面への手 (合流): ▲２六歩 △８四歩 ▲７六歩 と ▲７六歩 △８四歩 ▲２六歩
    s.run(new AddLine(root, ["2g2f", "8c8d", "7g7f"]));
    s.run(new AddLine(root, ["7g7f", "8c8d", "2g2f"]));
    expectSameAsFresh(s);
    s.setRule("longest");
    expect(s.view.depth[s.view.bodyNode[q]]).toBe(2);
    expectSameAsFresh(s);
    s.undo();
    expectSameAsFresh(s);
    for (let i = 0; i < 5; i++) {
      s.undo();
      expectSameAsFresh(s);
    }
    // 消した手を戻すと、本体は元の出現へ戻る
    expect(sessionShape(s)).toEqual(initial);
    expect(s.view.fallback).toBe(0);
    s.redo();
    expect(bodyParentIn(s.view, q)).toBe(at(book, root, ["7g7f"]));
    expectSameAsFresh(s);
  });
});

describe("本体の指定が使えない局面は、そのツリーでの方針どおりの出現が本体 (展開のとき)", () => {
  it("指定なし (自分自身) の局面は方針についてくる。方針を変えると移る", () => {
    const { book, h, root, q } = threeWays(false);
    h.run(new SetBodies([[q, q]]));
    let view = unfold(book, root);
    expect(view.fallbackStates).toEqual([q]);
    // 深さ優先で最初に出会うのは FAR の出現 (6 手)、最も短いのは SHORT (2 手)
    expect(view.depth[view.bodyNode[q]]).toBe(2);
    expect(bodyParentIn(view, q)).toBe(at(book, root, ["7g7f"]));
    const s = new Session(book, "test.sbk");
    s.setRule("longest");
    expect(s.view.depth[s.view.bodyNode[q]]).toBe(6);
    expectSameAsFresh(s);
    s.undo();
    expect(s.view.depth[s.view.bodyNode[q]]).toBe(2);
    expectSameAsFresh(s);
    view = unfold(book, root);
    expect(view.fallbackStates).toEqual([q]);
  });

  it("取り消した手で作ってあった局面に別の手順で着いても、開き直したときと同じ", () => {
    const s = new Session(Book.create(), "test.sbk");
    const root = s.root;
    s.run(new AddLine(root, ["7g7f", "3c3d"]));
    s.run(new AddMove(at(s.book, root, ["7g7f", "3c3d"]), "2g2f"));
    s.undo();
    // 取り消した ▲２六歩 の先の局面に、別の手順で着く (本体の指定は取り消した手のまま)
    s.run(new AddLine(root, ["2g2f", "3c3d"]));
    s.run(new AddMove(at(s.book, root, ["2g2f", "3c3d"]), "7g7f"));
    expectSameAsFresh(s);
    s.run(new AddLine(root, ["7g7f", "8c8d", "2g2f"]));
    s.run(new AddLine(root, ["2g2f", "8c8d", "7g7f"]));
    expectSameAsFresh(s);
    s.undo();
    expectSameAsFresh(s);
    s.undo();
    s.undo();
    expectSameAsFresh(s);
  });

  it("指定の使えない局面があるとき、合流する手を足して方針どおりの出現が変わるなら、表示も変わる (取り消しでも)", () => {
    // Q (▲７六歩 △３四歩) に 6 手で着く手順を 3 つ。VIA は 5 手目に A (▲７六歩 だけ指した局面) を通る
    const HOLD = ["2h1h", "5a6b", "7g7f", "3c3d", "1h2h", "6b5a"];
    const ROOK = ["2h3h", "5a4b", "7g7f", "3c3d", "3h2h", "4b5a"];
    const VIA = ["5i5h", "5a5b", "7g7f", "5b5a", "5h5i", "3c3d"];
    const s = new Session(Book.create(), "test.sbk");
    const root = s.root;
    for (const line of [HOLD, ROOK, VIA]) s.run(new AddLine(root, line));
    const q = at(s.book, root, HOLD);
    const a = at(s.book, root, VIA.slice(0, 5));
    // Q の本体の枝 (HOLD) を消し、Q を指定なしにする: 残りはどちらも 6 手なので、候補順で上の ROOK の出現が本体
    s.run(new DeleteMove(at(s.book, root, HOLD.slice(0, 5)), "6b5a"));
    s.run(new SetBodies([[q, q]]));
    expect(s.view.fallbackStates).toEqual([q]);
    expect(bodyParentIn(s.view, q)).toBe(at(s.book, root, ROOK.slice(0, 5)));
    const before = sessionShape(s);
    // 開始局面から A へ 1 手で着く手を足す (A への合流): Q の最も短い出現は A の下 (2 手) になる
    s.run(new AddMove(root, "7g7f"));
    expect(at(s.book, root, ["7g7f"])).toBe(a);
    expect(bodyParentIn(s.view, q)).toBe(a);
    expectSameAsFresh(s);
    s.undo();
    expect(sessionShape(s)).toEqual(before);
    expectSameAsFresh(s);
  });

  it("指定の使えない局面へ、方針どおりの出現になる手を足す・取り消す", () => {
    const HOLD = ["2h1h", "5a6b", "7g7f", "3c3d", "1h2h", "6b5a"];
    const ROOK = ["2h3h", "5a4b", "7g7f", "3c3d", "3h2h", "4b5a"];
    const s = new Session(Book.create(), "test.sbk");
    const root = s.root;
    for (const line of [HOLD, ROOK, ["7g7f"]]) s.run(new AddLine(root, line));
    const q = at(s.book, root, HOLD);
    const a = at(s.book, root, ["7g7f"]);
    s.run(new DeleteMove(at(s.book, root, HOLD.slice(0, 5)), "6b5a"));
    s.run(new SetBodies([[q, q]]));
    expect(bodyParentIn(s.view, q)).toBe(at(s.book, root, ROOK.slice(0, 5)));
    const before = sessionShape(s);
    // 2 手で着く手を足すと、そこが最も短い出現 (ツリーの最後のノードが Q の本体になる)
    s.run(new AddMove(a, "3c3d"));
    expect(bodyParentIn(s.view, q)).toBe(a);
    expectSameAsFresh(s);
    s.undo();
    expect(bodyParentIn(s.view, q)).toBe(at(s.book, root, ROOK.slice(0, 5)));
    expect(sessionShape(s)).toEqual(before);
    expectSameAsFresh(s);
  });

  it("指定どおりに置くと循環する局面は、方針どおりの出現にする (どの局面も 1 か所に本体が付く)", () => {
    // 玉と飛車の往復で、手順が輪になる定跡
    const book = Book.create();
    const h = new History(book);
    const root = book.roots[0];
    h.run(new AddLine(root, ["5i5h", "5a5b", "2h3h", "5b5a", "5h5i"]));
    h.run(new AddLine(root, ["2h3h", "5a5b", "5i5h"]));
    const s3 = at(book, root, ["2h3h"]);
    const v = at(book, root, ["2h3h", "5a5b"]);
    const u = at(book, root, ["5i5h", "5a5b"]);
    const m = at(book, root, ["5i5h", "5a5b", "2h3h"]);
    const m2 = at(book, root, ["5i5h", "5a5b", "2h3h", "5b5a"]);
    expect(at(book, root, ["2h3h", "5a5b", "5i5h"])).toBe(m);
    expect(at(book, root, ["5i5h", "5a5b", "2h3h", "5b5a", "5h5i"])).toBe(s3);
    // 指定を輪にする: S3 ← M2 ← M ← V ← S3
    const wanted = book.bodyParent.slice();
    expect(wanted[s3]).toBe(m2);
    expect(wanted[v]).toBe(s3);
    wanted[m] = v;
    const view = unfold(book, root, wanted);
    for (const st of [s3, v, u, m, m2]) expect(view.bodyNode[st]).toBeGreaterThan(0);
    // 輪の上の局面は方針 (最も短い) どおり
    expect(bodyParentIn(view, s3)).toBe(root);
    expect(bodyParentIn(view, m)).toBe(u);
    expect(bodyParentIn(view, v)).toBe(s3);
    expect(bodyParentIn(view, m2)).toBe(m);
    // 本体は局面ごとに 1 つ、残りは合流か循環
    const bodies = new Map<number, number>();
    for (let i = 0; i < view.size; i++) {
      if (view.kind[i] === NODE_BODY) bodies.set(view.state[i], (bodies.get(view.state[i]) ?? 0) + 1);
      else expect([NODE_MERGE, NODE_LOOP]).toContain(view.kind[i]);
    }
    expect([...bodies.values()].every((c) => c === 1)).toBe(true);
    expect(bodies.size).toBe(book.stateCount);
  });
});

// ---- 開始局面が 2 つ ---------------------------------------------------------

/** 2 つ目の開始局面: 平手から ▲５八玉 と指した局面 (1 つ目のツリーには無い) */
const SECOND_ROOT = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B2K2R1/LNSG1GSNL w - 2";

/**
 * 開始局面が 2 つの定跡。
 * - S: 両方から辿れる局面 (△３四歩 だけ指した後手番)。親は、1 つ目のツリーに 2 つ (飛車を ３八 / １八 へ寄って戻る)、
 *   2 つ目のツリーに 1 つ (玉が戻る)。どの親も片方のツリーからしか辿れない。作ったのは 1 つ目のツリーの ３八 の側
 * - X: S の先で合流する局面 (両方のツリーにあり、親も両方から辿れる)
 * - Q: 1 つ目のツリーだけの合流、Z: 2 つ目のツリーだけの合流
 */
function twoRoots() {
  const book = Book.create();
  const h = new History(book);
  const r1 = book.roots[0];
  h.run(new AddLine(r1, ["2h3h", "3c3d", "3h2h"]));
  const s = at(book, r1, ["2h3h", "3c3d", "3h2h"]);
  h.run(new AddLine(r1, ["2h1h", "3c3d", "1h2h"]));
  h.run(new AddLine(s, ["8c8d", "7g7f", "4c4d"]));
  h.run(new AddLine(s, ["4c4d", "7g7f", "8c8d"]));
  const x = at(book, s, ["8c8d", "7g7f", "4c4d"]);
  h.run(new AddLine(r1, ["7g7f", "8c8d", "2g2f"]));
  h.run(new AddLine(r1, ["2g2f", "8c8d", "7g7f"]));
  const q = at(book, r1, ["7g7f", "8c8d", "2g2f"]);
  const r2 = book.addRootState(SECOND_ROOT);
  h.run(new AddLine(r2, ["3c3d", "5h5i"]));
  h.run(new AddLine(r2, ["3c3d", "7g7f", "8c8d"]));
  h.run(new AddLine(r2, ["8c8d", "7g7f", "3c3d"]));
  const z = at(book, r2, ["3c3d", "7g7f", "8c8d"]);
  expect(at(book, r2, ["3c3d", "5h5i"])).toBe(s);
  expect(at(book, s, ["4c4d", "7g7f", "8c8d"])).toBe(x);
  expect(at(book, r2, ["8c8d", "7g7f", "3c3d"])).toBe(z);
  return { book, h, r1, r2, s, x, q, z };
}

/** 表示の合流スタブのうち、局面 state のもの */
function stubsOf(view: TreeView, state: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < view.size; i++) if (view.kind[i] === NODE_MERGE && view.state[i] === state) out.push(i);
  return out;
}

describe("開始局面 (ツリー) ごとに本体を決める", () => {
  it("指定がそのツリーで使えなければ、そのツリーでの方針どおりの出現 (ほかのツリーは指定どおり)", () => {
    const { book, r1, r2, s, x } = twoRoots();
    const v1 = unfold(book, r1);
    const v2 = unfold(book, r2);
    // S の指定は 1 つ目のツリーの親。2 つ目のツリーからは辿れないので、そこでは方針どおり (玉が戻る出現)
    expect(bodyParentIn(v1, s)).toBe(at(book, r1, ["2h3h", "3c3d"]));
    expect(v1.fallback).toBe(0);
    expect(bodyParentIn(v2, s)).toBe(at(book, r2, ["3c3d"]));
    expect(v2.fallbackStates).toEqual([s]);
    // S の先 (指定の親が両方から辿れる) は、どちらのツリーでも指定どおり
    expect(bodyParentIn(v1, x)).toBe(bodyParentIn(v2, x));
  });

  it("2 つ目のツリーで「方針どおりに並べ直す」「ここを本体に」をしても、1 つ目のツリーは変わらない", () => {
    const { book, r1, r2, s, z } = twoRoots();
    const session = new Session(book, "roots.sbk");
    const first = treeShape(book, r1);
    session.setRoot(r2);
    // 方針どおりなので、動かすものは無い (1 つ目のツリーから見た本体と比べて S の指定を書き換えたりしない)
    expect(session.warnings).toEqual([]);
    expect(session.relayoutBodies()).toBe(0);
    expect(book.bodyParent[s]).toBe(at(book, r1, ["2h3h", "3c3d"]));
    expect(treeShape(book, r1)).toEqual(first);

    // 2 つ目のツリーだけの合流 Z を、もう一方の出現へ移す → 並べ直すと戻る
    const second = treeShape(book, r2);
    const stub = stubsOf(session.view, z);
    expect(stub).toHaveLength(1);
    session.makeBody(stub[0]);
    expect(bodyParentIn(session.view, z)).toBe(at(book, r2, ["8c8d", "7g7f"]));
    expect(treeShape(book, r1)).toEqual(first);
    expectSameAsFresh(session);
    expect(session.relayoutBodies()).toBe(1);
    expect(treeShape(book, r2)).toEqual(second);
    expect(treeShape(book, r1)).toEqual(first);
    // S は 2 つ目のツリーで方針どおりのまま
    expect(bodyParentIn(session.view, s)).toBe(at(book, r2, ["3c3d"]));
    session.undo();
    session.undo();
    expect(treeShape(book, r1)).toEqual(first);
    expect(treeShape(book, r2)).toEqual(second);
  });

  it("1 つ目のツリーで親を移しても、その親を辿れない 2 つ目のツリーは方針どおりのまま", () => {
    const { book, r1, r2, s } = twoRoots();
    const session = new Session(book, "roots.sbk");
    const second = treeShape(book, r2);
    const stub = stubsOf(session.view, s);
    expect(stub).toHaveLength(1);
    session.makeBody(stub[0]);
    expect(bodyParentIn(session.view, s)).toBe(at(book, r1, ["2h1h", "3c3d"]));
    expect(treeShape(book, r2)).toEqual(second);
  });

  it("両方のツリーにあり、親も両方から辿れる局面は、指定が 1 つなので両方で同じ出現になる (ほかの局面は変わらない)", () => {
    const { book, r1, r2, s, x } = twoRoots();
    const session = new Session(book, "roots.sbk");
    session.setRoot(r2);
    const stub = stubsOf(session.view, x);
    expect(stub).toHaveLength(1);
    const before1 = unfold(book, r1);
    const parents1 = Array.from({ length: book.stateCount }, (_, st) => bodyParentIn(before1, st));
    session.makeBody(stub[0]);
    const moved = at(book, s, ["4c4d", "7g7f"]);
    expect(bodyParentIn(session.view, x)).toBe(moved);
    const after1 = unfold(book, r1);
    for (let st = 0; st < book.stateCount; st++) {
      expect({ st, parent: bodyParentIn(after1, st) }).toEqual({ st, parent: st === x ? moved : parents1[st] });
    }
  });
});

describe("保存して開き直しても、どの開始局面のツリーも同じ形", () => {
  /** 開き直して同じ形で、開き直したものをそのまま保存すると同じバイト列 */
  function expectRoundTrip(book: Book): Book {
    const bytes = encodeSbk(bookToSbk(book).file);
    const back = Book.fromSbkBytes(bytes);
    expect(back.rule).toBe(book.rule);
    expect(allShapes(back)).toEqual(allShapes(book));
    expect(encodeSbk(bookToSbk(back).file)).toEqual(bytes);
    return back;
  }

  it("開始局面が 2 つ: そのまま・並べ直しの後・本体を移した後", () => {
    const { book, h, r1, r2, s, x, z } = twoRoots();
    // 既定 (全部の開始局面から見た最も短い出現) どおりなので、何も書かない
    expect(bookToSbk(book).report.bodyExt).toBe(0);
    expectRoundTrip(book);

    const session = new Session(book, "roots.sbk");
    session.setRoot(r2);
    session.makeBody(stubsOf(session.view, z)[0]);
    session.makeBody(stubsOf(session.view, x)[0]);
    expect(bookToSbk(book).report.bodyExt).toBe(2);
    expectRoundTrip(book);
    session.relayoutBodies();
    expectRoundTrip(book);

    // S を 1 つ目のツリーのもう一方の親へ: 2 つ目のツリーでは使えない指定を、そのまま書く
    h.run(new SetBodies([[s, at(book, r1, ["2h1h", "3c3d"])]]));
    const back = expectRoundTrip(book);
    const s2 = back.findStateBySfen(book.sfenOf(s));
    expect(back.sfenOf(back.bodyParent[s2])).toBe(book.sfenOf(at(book, r1, ["2h1h", "3c3d"])));

    // 方針を「最も長い」にしても同じ
    h.run(new SetRule("longest"));
    expectRoundTrip(book);
    void r2;
  });

  it("開始局面が 2 つ: 本体のある枝を根元から消した後 (指定は、先の開始局面から見た方針どおりの出現になる)", () => {
    for (const rule of ["shortest", "longest"] as const) {
      const { book, h, r1, r2, s } = twoRoots();
      if (rule === "longest") h.run(new SetRule("longest"));
      h.run(new DeleteMove(r1, "2h3h"));
      expect(book.bodyParent[s]).toBe(at(book, r1, ["2h1h", "3c3d"]));
      const v1 = unfold(book, r1);
      const v2 = unfold(book, r2);
      expect(v1.fallback).toBe(0);
      // 2 つ目のツリーからは指定の親を辿れないので、そこでは方針どおり
      expect(v2.fallbackStates).toEqual([s]);
      expect(bodyParentIn(v1, s)).toBe(at(book, r1, ["2h1h", "3c3d"]));
      expect(bodyParentIn(v2, s)).toBe(at(book, r2, ["3c3d"]));
      expectRoundTrip(book);
    }
  });

  it("開始局面が 2 つ: 指定なしの局面 (どのツリーでも方針どおり) がある", () => {
    for (const rule of ["shortest", "longest"] as const) {
      const { book, h, r1, r2, s } = twoRoots();
      if (rule === "longest") h.run(new SetRule("longest"));
      // 指定の親が消えた局面を作る (手を消す操作では残らないので、指定を直接外す)
      h.run(new SetBodies([[s, -1]]));
      const v1 = unfold(book, r1);
      const v2 = unfold(book, r2);
      expect(v1.fallbackStates).toEqual([s]);
      expect(v2.fallbackStates).toEqual([s]);
      // 1 つ目のツリーの 2 つの出現は同じ手数 (どちらになるかは方針の決め方しだい)
      expect([at(book, r1, ["2h3h", "3c3d"]), at(book, r1, ["2h1h", "3c3d"])]).toContain(bodyParentIn(v1, s));
      expect(bodyParentIn(v2, s)).toBe(at(book, r2, ["3c3d"]));
      const back = expectRoundTrip(book);
      // 開き直しても、どちらのツリーでも方針どおり (片方のツリーの出現を指定にしていない)
      const s2 = back.findStateBySfen(book.sfenOf(s));
      for (const r of back.roots) expect(unfold(back, r).fallbackStates).toEqual([s2]);
    }
  });

  it("本体の枝を消した後 (指定の親は残っている)。方針が「最も長い」でも", () => {
    for (const rule of ["shortest", "longest"] as const) {
      const { book, h, root, q } = threeWays(rule === "longest");
      if (rule === "longest") h.run(new SetRule("longest"));
      h.run(new DeleteMove(at(book, root, FAR.slice(0, 5)), "5b5a"));
      const back = expectRoundTrip(book);
      const q2 = back.findStateBySfen(book.sfenOf(q));
      const view = unfold(back, back.roots[0]);
      expect(view.depth[view.bodyNode[q2]]).toBe(rule === "longest" ? 6 : 2);
    }
  });

  it("指定なしの局面がある。方針が「最も長い」でも", () => {
    for (const rule of ["shortest", "longest"] as const) {
      const { book, h, root, q } = threeWays(rule === "longest");
      if (rule === "longest") h.run(new SetRule("longest"));
      h.run(new DeleteMove(root, "5i5h"));
      h.run(new SetBodies([[q, -1]]));
      const back = expectRoundTrip(book);
      const q2 = back.findStateBySfen(book.sfenOf(q));
      // 最も短い方針で開始局面が 1 つなら、既定の指定 = 方針どおりの出現なので、何も書かない。
      // 最も長い方針では、既定の指定 (最も短い出現) が付かないように「指定なし」(自分自身) を書く
      expect(back.loadedBody.get(q2)).toBe(rule === "shortest" ? undefined : q2);
      const view = unfold(back, back.roots[0]);
      expect(view.depth[view.bodyNode[q2]]).toBe(rule === "longest" ? 6 : 2);
    }
  });

  it("読み込んだ指定の親の番号が、局面を消して変わったときは、新しい番号で書く", () => {
    const book = Book.create();
    const h = new History(book);
    const root = book.roots[0];
    h.run(new AddLine(root, SHORT));
    h.run(new AddLine(root, ["9g9f"]));
    h.run(new AddLine(root, LONG));
    const q = at(book, root, SHORT);
    h.run(new SetBodies([[q, at(book, root, LONG.slice(0, 5))]]));
    const opened = expectRoundTrip(book);
    // Q より後・指定の親より前に作った局面を消す (Q の番号は変わらず、指定の親の番号だけが変わる)
    new History(opened).run(new DeleteMove(opened.roots[0], "9g9f"));
    const back = expectRoundTrip(opened);
    const view = unfold(back, back.roots[0]);
    expect(view.depth[view.bodyNode[back.findStateBySfen(book.sfenOf(q))]]).toBe(6);
  });

  it("既定と同じ指定が書かれているファイルも、開いて保存しただけなら元とバイト単位で同じ", () => {
    const { book, root } = threeWays(false);
    const file = decodeSbk(encodeSbk(bookToSbk(book).file));
    // ある局面の既定の指定 (最も短い出現の親) を、わざわざ書いたファイルを作る
    const loaded = Book.fromSbk(file);
    const q2 = loaded.findStateBySfen(book.sfenOf(at(book, root, ["7g7f", "5a4b"])));
    const canonical = loaded.bodyParent[q2];
    expect(file.stateUnknown.get(q2)).toBeUndefined();
    file.stateUnknown.set(q2, [varintField(EXT_BODY_PARENT, canonical)]);
    if (file.rawSource) file.rawSource[q2] = -1;
    const bytes = encodeSbk(file);
    const again = Book.fromSbkBytes(bytes);
    expect(again.loadedBody.get(q2)).toBe(canonical);
    const saved = bookToSbk(again);
    expect(saved.report.copied).toBe(saved.report.stateCount);
    expect(encodeSbk(saved.file)).toEqual(bytes);
    // 書かれていた指定は残っている
    expect(decodeSbk(encodeSbk(saved.file)).stateUnknown.get(q2)?.map((raw) => readVarintField(raw, EXT_BODY_PARENT))).toEqual([canonical]);
  });
});

/** 試す種の数 (BODY_SEEDS=300 などで、もっと長く確かめられる) */
const SEEDS = Number(process.env.BODY_SEEDS ?? 12);

describe("でたらめな操作を重ねても", () => {
  it("増分で直した表示は開き直したときと同じで、保存して開き直すとどの開始局面のツリーも同じ形", () => {
    let fallbacks = 0;
    let shared = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const random = rng(seed * 7919);
      const pick = (n: number) => Math.floor(random() * n);
      const book = Book.create();
      const s = new Session(book, "test.sbk");
      const r1 = s.root;
      // 2 つ目の開始局面: 1 つ目のツリーでよく通る局面の 1 つ (辿れることも、辿れないこともある)
      const first = legalMoves(book.sfenOf(r1));
      s.run(new AddMove(r1, first[1]));
      const mid = at(book, r1, [first[1]]);
      s.run(new AddMove(mid, legalMoves(book.sfenOf(mid))[2]));
      const r2 = book.addRootState(`${book.sfenOf(at(book, mid, [legalMoves(book.sfenOf(mid))[2]]))} 3`);
      s.undo();
      s.undo();
      expect(book.roots).toEqual([r1, r2]);
      for (let step = 0; step < 140; step++) {
        const note = `seed ${seed} step ${step}`;
        const dice = random();
        const nodes = (kind: number) => {
          const out: number[] = [];
          for (let n = 1; n < s.view.size; n++) if (s.view.kind[n] === kind && s.layout.col[n] >= 0) out.push(n);
          return out;
        };
        if (dice < 0.08 && s.history.canUndo) s.undo();
        else if (dice < 0.12 && s.history.canRedo) s.redo();
        else if (dice < 0.2) {
          // どこかの手を消す (本体の枝なら、ほかの出現が本体になる)
          const list = [...nodes(NODE_BODY), ...nodes(NODE_MERGE)];
          const e = list.length ? s.edgeOf(list[pick(list.length)]) : null;
          if (e) s.run(new DeleteMove(e.parent, e.usi));
        } else if (dice < 0.27) {
          const stubs = nodes(NODE_MERGE);
          if (stubs.length) s.makeBody(stubs[pick(stubs.length)]);
        } else if (dice < 0.3) s.relayoutBodies();
        else if (dice < 0.34) s.setRule(s.rule === "shortest" ? "longest" : "shortest");
        else if (dice < 0.4) s.setRoot(s.root === r1 ? r2 : r1);
        else {
          const bodies = [0, ...nodes(NODE_BODY)];
          s.goToNode(bodies[pick(bodies.length)]);
          const moves = legalMoves(s.sfen());
          if (moves.length) s.play(moves[pick(Math.min(4, moves.length))]);
        }
        const t = new Session(book, "fresh.sbk");
        if (t.root !== s.root) t.setRoot(s.root);
        expect({ note, shape: sessionShape(s) }).toEqual({ note, shape: sessionShape(t) });
        expect({ note, fallback: [...s.view.fallbackStates].sort() }).toEqual({ note, fallback: [...t.view.fallbackStates].sort() });
        expect({ note, warnings: s.warnings.map((w) => w.state) }).toEqual({ note, warnings: t.warnings.map((w) => w.state) });
        fallbacks += s.view.fallback;
        if (step % 5 === 4) {
          const bytes = encodeSbk(bookToSbk(book).file);
          const back = Book.fromSbkBytes(bytes);
          expect({ note, shapes: allShapes(back) }).toEqual({ note, shapes: allShapes(book) });
          expect({ note, same: encodeSbk(bookToSbk(back).file).length }).toEqual({ note, same: bytes.length });
          expect(encodeSbk(bookToSbk(back).file)).toEqual(bytes);
          const v1 = unfold(book, r1);
          if (v1.bodyNode[r2] >= 0 && book.moveCount(r2) > 0) shared++;
        }
      }
    }
    // 指定の使えない局面がある状態と、2 つ目の開始局面が 1 つ目のツリーにある状態を、実際に通っている
    expect(fallbacks).toBeGreaterThan(SEEDS);
    expect(shared).toBeGreaterThan(0);
  });
});
