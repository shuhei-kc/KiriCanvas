import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import {
  AddLine,
  AddMove,
  DeleteMove,
  History,
  ReorderMove,
  SetBodies,
  SetComment,
  SetMoveProps,
  SetRule,
} from "../src/core/book/commands";
import { pathFromRoot, pathToJapaneseMoves, pathToKIF, pathToSfen, pathToUsi, resolvePath } from "../src/core/book/path";
import { bookToSbk } from "../src/core/book/toSbk";
import {
  NODE_BODY,
  NODE_LOOP,
  NODE_MERGE,
  bodyWarnings,
  computeBodies,
  nodeMoves,
  unfold,
} from "../src/core/book/unfold";
import { findEdgePawnConflicts } from "../src/core/inspect/edgePawn";
import { TreeCursor } from "../src/core/book/cursor";
import { decodeSbk, encodeSbk } from "../src/core/sbk/codec";
import { sbkMoveToUsi } from "../src/core/sbk/move";

const A = ["7g7f", "3c3d", "2g2f"]; // ▲７六歩 △３四歩 ▲２六歩
const B = ["2g2f", "3c3d", "7g7f"]; // 同じ局面に別の手順で合流する

function build(...lines: string[][]) {
  const book = Book.create();
  const history = new History(book);
  const root = book.roots[0];
  const ends = lines.map((line) => history.run(new AddLine(root, line)).states.at(-1)!);
  return { book, history, root, ends };
}

describe("同一局面のまとめと手順", () => {
  it("別の手順で同じ局面に着いたら 1 つの局面になる", () => {
    const { book, ends } = build(A, B);
    expect(ends[0]).toBe(ends[1]);
    // 初期局面 + A の 3 局面 + B の途中 2 局面 (最後は合流)
    expect(book.stateCount).toBe(6);
  });

  it("続きは共有し、棋譜は実際に辿った手順を出す", () => {
    const { book, history, root, ends } = build(A, B);
    history.run(new AddMove(ends[0], "8c8d"));
    const viaB = pathFromRoot(book, root, [...B, "8c8d"]);
    expect(resolvePath(book, viaB).complete).toBe(true);
    expect(pathToUsi(viaB)).toBe("position startpos moves 2g2f 3c3d 7g7f 8c8d");
    expect(pathToJapaneseMoves(viaB)).toBe("▲２六歩 △３四歩 ▲７六歩 △８四歩");
    // 途中からの手順 (2 手目の局面から最後まで)
    expect(pathToUsi(viaB, 2)).toBe("position sfen lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/7P1/PPPPPPP1P/1B5R1/LNSGKGSNL b - 3 moves 7g7f 8c8d");
    expect(pathToSfen(viaB)).toBe("lnsgkgsnl/1r5b1/p1pppp1pp/1p4p2/9/2P4P1/PP1PPPP1P/1B5R1/LNSGKGSNL b - 5");
    expect(pathToKIF(viaB)).toContain("２六歩(27)");
  });

  it("消す前に辿れなくなる局面を数えても、消える局面は数えないときと同じ (読み込み時に辿れなかった局面の先は残す)", () => {
    // A と B は同じ局面に着く。保存した中身で B の入口 (ルートの 2g2f) の行き先を切ると、
    // B の途中の局面は「読み込み時に辿れなかった局面」になる (中身を知らないので保存でも残す)
    const { book, history, ends } = build(A, B);
    history.run(new AddMove(ends[0], "8c8d"));
    const file = bookToSbk(book).file;
    const fileRoot = [...file.positions.keys()][0];
    let cut = -1;
    for (let k = file.movesStart[fileRoot]; k < file.movesStart[fileRoot + 1]; k++) if (sbkMoveToUsi(file.moveCode[k]) === "2g2f") cut = k;
    expect(cut).toBeGreaterThanOrEqual(0);
    file.moveNext[cut] = -1;
    const loaded = Book.fromSbkBytes(encodeSbk(file));
    expect([...loaded.originalUnreachable].filter((x) => x === 1)).toHaveLength(2);
    const root = loaded.roots[0];
    const orphansOf = (c: DeleteMove) => [...(c as unknown as { orphans: number[] }).orphans].sort((a, b) => a - b);

    // 数えずに消す
    const plain = new DeleteMove(root, "7g7f");
    plain.apply(loaded);
    const want = orphansOf(plain);
    plain.revert(loaded);
    // 7g7f とその次だけが消える。合流した局面とその先は、辿れなかった局面から辿れるので残る
    expect(want).toHaveLength(2);

    // 数えてから消す (数えた結果を使い回す)。ルートから辿れなくなるのは 4 局面
    expect(loaded.unreachableIfRemoved(root, loaded.findMove(root, "7g7f"))).toBe(4);
    const probed = new DeleteMove(root, "7g7f");
    probed.apply(loaded);
    expect(orphansOf(probed)).toEqual(want);
    probed.revert(loaded);
    // 取り消してすぐやり直す (前に求めた結果を使い回す)
    probed.apply(loaded);
    expect(orphansOf(probed)).toEqual(want);
    expect(want.every((st) => loaded.isDeleted(st))).toBe(true);
    probed.revert(loaded);
    expect(want.some((st) => loaded.isDeleted(st))).toBe(false);

    // 数えたあとに別の書き換えを挟んだら、数えた結果は使わない (挟んだ手の先は残る)
    expect(loaded.unreachableIfRemoved(root, loaded.findMove(root, "7g7f"))).toBe(4);
    const s1 = loaded.nextOf(root, loaded.findMove(root, "7g7f"));
    const extra = new AddMove(root, "5g5f");
    extra.apply(loaded);
    const moved = new DeleteMove(root, "7g7f");
    moved.apply(loaded);
    expect(orphansOf(moved)).toEqual(want);
    expect(orphansOf(moved)).toContain(s1);
    expect(loaded.isDeleted(loaded.nextOf(root, loaded.findMove(root, "5g5f")))).toBe(false);
  });

  it("消したら辿れなくなる局面の数は、手の先だけを調べても、全体を辿っても同じ (循環があっても)", () => {
    // 7g7f 3c3d のあと、玉を上げて戻すと同じ局面に戻る (循環): Q2 → Q3 → Q4 → Q5 → Q2
    const { book, root } = build(["7g7f", "3c3d", "5i5h", "5a5b", "5h5i", "5b5a"]);
    const states = resolvePath(book, pathFromRoot(book, root, ["7g7f", "3c3d", "5i5h", "5a5b", "5h5i"])).states;
    const [q1, q2, , , q5] = states.slice(1);
    expect(book.nextOf(q5, book.findMove(q5, "5b5a"))).toBe(q2);
    const both = (state: number, usi: string) => {
      const i = book.findMove(state, usi);
      const full = book.unreachableIfRemoved(state, i);
      return { full, local: book.unreachableIfRemoved(state, i, { sourceReachable: true }) };
    };
    // 循環に入る手 (Q1 の 3c3d) を消す: 循環の 4 局面がまとめて辿れなくなる。手の先だけを調べて分かる
    const before = book.removalStats.local;
    expect(both(q1, "3c3d")).toEqual({ full: 4, local: 4 });
    expect(book.removalStats.local).toBe(before + 1);
    // 循環を閉じる手 (Q5 の 5b5a) を消す: 行き先の Q2 は Q1 から辿れるので、何も辿れなくならない。
    // 手の先に手の元があるので、先だけでは決めずに全体を辿る
    expect(both(q5, "5b5a")).toEqual({ full: 0, local: 0 });
    expect(book.removalStats.local).toBe(before + 1);
    // 葉 (Q5 に足した手) を消す: 1 局面
    new AddMove(q5, "1c1d").apply(book);
    expect(both(q5, "1c1d")).toEqual({ full: 1, local: 1 });
    expect(book.removalStats.local).toBe(before + 2);
  });

  it("取り消したあとに別の書き換えがあれば、やり直すときに消える局面を求め直す", () => {
    const { book, root, ends } = build(A, B);
    new AddMove(ends[0], "8c8d").apply(book);
    const orphansOf = (c: DeleteMove) => [...(c as unknown as { orphans: number[] }).orphans].sort((a, b) => a - b);
    const viaA = new DeleteMove(root, "7g7f");
    viaA.apply(book);
    // 合流した局面は B から辿れるので残る
    expect(orphansOf(viaA)).toHaveLength(2);
    viaA.revert(book);
    // B の入口を消してから、同じコマンドをやり直す: 今度は合流した局面とその先も消える
    new DeleteMove(root, "2g2f").apply(book);
    viaA.apply(book);
    expect(orphansOf(viaA)).toHaveLength(4);
    expect(book.isDeleted(ends[0])).toBe(true);
  });

  it("一方の枝を消しても、もう一方から使っている続きは残る", () => {
    const { book, history, root, ends } = build(A, B);
    history.run(new AddMove(ends[0], "8c8d"));
    const a2 = resolvePath(book, pathFromRoot(book, root, A.slice(0, 2))).states.at(-1)!;
    history.run(new DeleteMove(a2, "2g2f"));
    expect(resolvePath(book, pathFromRoot(book, root, [...A, "8c8d"])).complete).toBe(false);
    expect(resolvePath(book, pathFromRoot(book, root, [...B, "8c8d"])).complete).toBe(true);
    let saved = bookToSbk(book);
    expect(saved.report.dropped).toBe(0);

    // 両方消すと続きは辿れなくなり、保存時に取り除かれる
    const b2 = resolvePath(book, pathFromRoot(book, root, B.slice(0, 2))).states.at(-1)!;
    history.run(new DeleteMove(b2, "7g7f"));
    saved = bookToSbk(book);
    expect(saved.report.dropped).toBe(2);

    // Undo で戻る
    history.undo();
    history.undo();
    expect(resolvePath(book, pathFromRoot(book, root, [...A, "8c8d"])).complete).toBe(true);
    expect(bookToSbk(book).report.dropped).toBe(0);
    history.redo();
    expect(resolvePath(book, pathFromRoot(book, root, [...A, "8c8d"])).complete).toBe(false);
  });

  it("新しい局面があれば全局面のハッシュを 0 で書く (元の値と 0 を混ぜない)", () => {
    const { book, root } = build(A);
    const withKeys = bookToSbk(book).file;
    withKeys.boardKeyLo.fill(7);
    withKeys.handKey.fill(9);
    const base = Book.fromSbkBytes(encodeSbk(withKeys));
    // 新しい局面が無ければ、元の値のまま (開いて保存しただけなら同じバイト列)
    expect(encodeSbk(bookToSbk(base).file)).toEqual(encodeSbk(withKeys));
    expect(bookToSbk(base).report.zeroKeyed).toBe(0);

    const history = new History(base);
    history.run(new AddMove(root, "2g2f"));
    const saved = bookToSbk(base);
    expect(saved.report.zeroKeyed).toBe(saved.report.stateCount);
    expect([...saved.file.boardKeyLo, ...saved.file.handKey].every((v) => v === 0)).toBe(true);
    // 開き直しても手と局面は同じ
    const back = Book.fromSbkBytes(encodeSbk(saved.file));
    expect(back.moveCount(root)).toBe(base.moveCount(root));
    // 確認キットの 02 だけは混在のまま
    const mixed = bookToSbk(base, { mixedKeys: true }).file;
    expect(mixed.handKey[root]).toBe(9);
    expect(mixed.handKey[mixed.stateCount - 1]).toBe(0);
    // 取り消せば新しい局面は書かれず、元の値に戻る
    history.undo();
    expect(bookToSbk(base).report.zeroKeyed).toBe(0);
    expect(bookToSbk(base).file.handKey[root]).toBe(9);
  });

  it("重み・評価記号・並び・コメントを Undo できる", () => {
    const { book, history, root } = build(["7g7f"], ["2g2f"]);
    history.run(new SetMoveProps(root, "2g2f", { weight: 0, mark: 2 }));
    history.run(new ReorderMove(root, "2g2f", 0));
    const s = book.move(root, 0).next;
    history.run(new SetComment(s, "居飛車\n**本線**"));
    expect(book.usiOf(root, 0)).toBe("2g2f");
    expect(book.move(root, 0)).toMatchObject({ weight: 0, mark: 2 });
    expect(book.comment(s)).toBe("居飛車\n**本線**");
    history.undo();
    history.undo();
    history.undo();
    expect(book.usiOf(root, 0)).toBe("7g7f");
    expect(book.move(root, 1)).toMatchObject({ weight: 1, mark: 0 });
    expect(book.comment(s)).toBeUndefined();
    expect(history.modified).toBe(true);
  });

  it("保存済みの印: 中身を作った時点の状態だけを保存済みにする (書き込みを待つ間の編集は未保存のまま)", () => {
    const { history, root } = build(["7g7f"]);
    history.markSaved();
    expect(history.modified).toBe(false);
    // 保存する中身を作る → 書き込みを待つ間に編集 → 書き終わって保存済みにする
    const mark = history.saveMark();
    history.run(new AddMove(root, "2g2f"));
    history.markSaved(mark);
    expect(history.modified).toBe(true);
    // 取り消して、保存した状態に戻れば未保存ではない
    history.undo();
    expect(history.modified).toBe(false);
    // 保存した状態から取り消して別の編集をすると、段数が同じでも未保存
    history.markSaved();
    history.undo();
    history.run(new AddMove(root, "5g5f"));
    expect(history.modified).toBe(true);
    // Undo の段を増やさずに書いた分 (touch) も、印のあとなら未保存
    history.markSaved();
    const m2 = history.saveMark();
    history.touch();
    history.markSaved(m2);
    expect(history.modified).toBe(true);
  });

  it("合法でない手は足せない", () => {
    const { history, root } = build();
    expect(() => history.run(new AddMove(root, "7g7e"))).toThrow();
    expect(() => history.run(new AddMove(root, "8h2b+"))).toThrow(); // 角の利きが通っていない
  });
});

// 短い手順: ▲７六歩 △３四歩 (2 手)
// 長い手順: ▲７六歩 △４二玉 ▲３八飛 △３四歩 ▲２八飛 △５一玉 (6 手、同じ局面)
const SHORT = ["7g7f", "3c3d"];
const LONG = ["7g7f", "5a4b", "2h3h", "3c3d", "3h2h", "4b5a"];

/** 方針どおりの本体にそろえる (SetBodies で Undo できる形で)。 */
function alignTo(book: Book, history: History, rule: "shortest" | "longest") {
  const want = computeBodies(book, book.roots, rule);
  const changes: Array<[number, number]> = [];
  for (let s = 0; s < book.stateCount; s++) if (want[s] >= 0 && want[s] !== book.bodyParent[s]) changes.push([s, want[s]]);
  history.run(new SetBodies(changes));
  return changes.length;
}

describe("ツリー表示の本体", () => {
  it("最も長い / 最も短い出現に合わせられ、方針と違えば警告が出る", () => {
    const { book, history, root, ends } = build(SHORT, LONG);
    expect(ends[0]).toBe(ends[1]);
    history.run(new AddMove(ends[0], "2g2f"));
    const q = ends[0];

    // 作った順: SHORT で先に作ったので、本体は SHORT 側 (2 手目)
    let view = unfold(book, root);
    expect(view.depth[view.bodyNode[q]]).toBe(2);
    expect(bodyWarnings(view, "shortest")).toEqual([]);

    // 最も長い出現に合わせると本体は 6 手目へ。方針を変えただけでは本体は動かず、警告になる
    const warnings = bodyWarnings(view, "longest");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ state: q, bodyDepth: 2, preferredDepth: 6 });
    expect(alignTo(book, history, "longest")).toBe(1);
    view = unfold(book, root);
    expect(view.depth[view.bodyNode[q]]).toBe(6);
    expect(bodyWarnings(view, "longest")).toEqual([]);

    // Undo で元の位置に戻る
    history.undo();
    view = unfold(book, root);
    expect(view.depth[view.bodyNode[q]]).toBe(2);
  });

  it("合流スタブの手順は、スタブまでの実際の手順", () => {
    const { book, history, root, ends } = build(SHORT, LONG);
    history.run(new AddMove(ends[0], "2g2f"));
    alignTo(book, history, "longest");
    const view = unfold(book, root);
    const stubs = [...Array(view.size).keys()].filter((i) => view.kind[i] === NODE_MERGE);
    expect(stubs).toHaveLength(1);
    expect(nodeMoves(book, view, stubs[0])).toEqual(SHORT);
    const child = [...Array(view.size).keys()].find((i) => view.parent[i] === view.bodyNode[ends[0]])!;
    expect(nodeMoves(book, view, child)).toEqual([...LONG, "2g2f"]);
  });

  it("あとから短い手順を足しても本体は移らない", () => {
    const { book, history, root } = build(LONG);
    const q = book.findStateBySfen("lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL b -");
    history.run(new AddMove(q, "2g2f"));
    history.run(new AddLine(root, SHORT));
    const view = unfold(book, root);
    expect(view.depth[view.bodyNode[q]]).toBe(6);
    expect(bodyWarnings(view, "shortest")).toHaveLength(1);
  });

  it("祖先に戻る手は循環スタブになる", () => {
    const { book, root } = build(["5i5h", "5a5b", "5h5i", "5b5a"]);
    const view = unfold(book, root);
    const loops = [...Array(view.size).keys()].filter((i) => view.kind[i] === NODE_LOOP);
    expect(loops).toHaveLength(1);
    expect(view.state[loops[0]]).toBe(root);
    expect(view.kind[0]).toBe(NODE_BODY);
  });

  it("本体の指定が使えなければ (枝が無い) 方針どおりの出現にする", () => {
    const { book, root, ends } = build(SHORT, LONG);
    const q = ends[0];
    const wanted = book.bodyParent.slice();
    const parentOfQ = wanted[q];
    wanted[parentOfQ] = q; // 存在しない枝
    const view = unfold(book, root, wanted);
    expect(view.bodyNode[q]).toBeGreaterThan(0);
    expect(view.bodyNode[parentOfQ]).toBeGreaterThan(0);
    expect(view.fallbackStates).toEqual([parentOfQ]);
  });
});

describe("本体の位置を保存する", () => {
  /** 局面ごとの本体ノードまでの手順 (位置の比較用) */
  function placements(book: Book): Map<string, string> {
    const view = unfold(book, book.roots[0]);
    const out = new Map<string, string>();
    for (let s = 0; s < book.stateCount; s++) {
      const b = view.bodyNode[s];
      if (b >= 0) out.set(book.sfenOf(s), nodeMoves(book, view, b).join(" "));
    }
    return out;
  }

  it("本体を移して保存・Undo できる。既定どおりなら何も書かない", () => {
    const { book, history, root, ends } = build(SHORT, LONG);
    history.run(new AddMove(ends[0], "2g2f"));
    expect(bookToSbk(book).report.bodyExt).toBe(0);
    alignTo(book, history, "longest");
    history.run(new SetRule("longest"));
    const saved = bookToSbk(book);
    expect(saved.report.bodyExt).toBe(1);
    const back = Book.fromSbkBytes(encodeSbk(saved.file));
    expect(back.rule).toBe("longest");
    expect(placements(back)).toEqual(placements(book));
    history.undo();
    history.undo();
    expect(bookToSbk(book).report.bodyExt).toBe(0);
    expect(book.rule).toBe("shortest");
    void root;
  });
});

describe("端歩の違い", () => {
  const base = ["7g7f", "3c3d", "2g2f"];
  const withEdge = ["1g1f", "1c1d", ...base];

  it("突き合いの有無だけ違う局面で指し手が違うと報告する (端歩を突く手は数えない)", () => {
    const { book, history, ends } = build(base, withEdge);
    history.run(new AddMove(ends[0], "8c8d"));
    history.run(new AddMove(ends[1], "4a3b"));
    const conflicts = findEdgePawnConflicts(book);
    // 開始局面 (端歩を突く手 1g1f がある) と 1 筋突き合い後の局面は、端歩の手を除けば同じなので出ない
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ ownSide: true, turn: "w" });
    expect(conflicts[0].variants.map((v) => v.label).sort()).toEqual(["1筋:あり 9筋:なし", "1筋:なし 9筋:なし"]);
  });

  it("定跡の手番側の局面かどうかを区別し、手番側を先に並べる", () => {
    const { book, history, ends } = build(base, withEdge);
    history.run(new AddMove(ends[0], "8c8d"));
    history.run(new AddMove(ends[1], "4a3b"));
    expect(findEdgePawnConflicts(book, { bookSide: "b" }).map((c) => c.ownSide)).toEqual([false]);
    expect(findEdgePawnConflicts(book, { bookSide: "w" }).map((c) => c.ownSide)).toEqual([true]);
  });

  it("同じ指し手なら報告しない", () => {
    const { book, history, ends } = build(base, withEdge);
    history.run(new AddMove(ends[0], "8c8d"));
    history.run(new AddMove(ends[1], "8c8d"));
    expect(findEdgePawnConflicts(book)).toEqual([]);
  });
});

describe("合流の移動 (キー操作)", () => {
  // SHORT で入る出現は合流スタブ、本体は LONG 側 (最深)
  function setup() {
    const { book, history, root, ends } = build(SHORT, LONG);
    history.run(new AddMove(ends[0], "2g2f"));
    alignTo(book, history, "longest");
    const view = unfold(book, root);
    const stub = [...Array(view.size).keys()].find((i) => view.kind[i] === NODE_MERGE)!;
    const body = view.bodyNode[ends[0]];
    return { book, view, stub, body, q: ends[0], cursor: new TreeCursor(book, view) };
  }

  it("合流スタブをクリックすると本体へ移り、手順はスタブまでのまま", () => {
    const { cursor, stub, body } = setup();
    cursor.select(stub);
    expect(cursor.node).toBe(body);
    expect(cursor.path).toEqual(SHORT);
  });

  it("→ で合流に入っても本体へ移る", () => {
    const { cursor, body } = setup();
    cursor.right(); // ▲７六歩
    cursor.right(); // △３四歩 (第 1 候補 = 合流)
    expect(cursor.node).toBe(body);
    expect(cursor.path).toEqual(SHORT);
  });

  it("移った直後の ← でスタブに戻り、再び移らない。→ で続きへ進める", () => {
    const { book, view, cursor, stub, body, q } = setup();
    cursor.select(stub);
    expect(cursor.left()).toBe(true);
    expect(cursor.node).toBe(stub);
    expect(cursor.path).toEqual(SHORT);
    expect(cursor.state).toBe(q);
    expect(cursor.right()).toBe(true);
    expect(view.parent[cursor.node]).toBe(body);
    expect(cursor.path).toEqual([...SHORT, "2g2f"]);
    // ← は実際の手順を戻る: 本体 (同じ局面) → スタブの親の局面
    cursor.left();
    expect(cursor.node).toBe(body);
    expect(cursor.path).toEqual(SHORT);
    cursor.left();
    expect(cursor.path).toEqual(SHORT.slice(0, 1));
    expect(cursor.node).toBe(view.parent[stub]);
    expect(book.usiOf(view.state[0], view.moveIndex[cursor.node])).toBe("7g7f");
  });

  it("↑↓ で候補を見ているときはスタブで止まる", () => {
    const { view, cursor, stub } = setup();
    cursor.right(); // ▲７六歩
    cursor.right(); // 合流へ入って本体へ
    cursor.left(); // スタブに戻る
    expect(cursor.node).toBe(stub);
    expect(cursor.down()).toBe(true); // △４二玉 (LONG 側)
    expect(cursor.path).toEqual(["7g7f", "5a4b"]);
    expect(cursor.up()).toBe(true); // △３四歩 = スタブ。移らない
    expect(cursor.node).toBe(stub);
    expect(view.kind[cursor.node]).toBe(NODE_MERGE);
    expect(cursor.path).toEqual(SHORT);
  });
});

describe(".sbk との往復", () => {
  it("編集した定跡を保存して読み直せる", () => {
    const { book, history, root, ends } = build(A, B);
    history.run(new AddMove(ends[0], "8c8d"));
    history.run(new SetMoveProps(root, "2g2f", { weight: 3, mark: 1 }));
    history.run(new SetComment(ends[0], "合流"));
    const bytes = encodeSbk(bookToSbk(book).file);
    const back = Book.fromSbk(decodeSbk(bytes));
    expect(back.loadIssues).toEqual([]);
    const r = back.roots[0];
    expect(back.sfenOf(r)).toBe(book.sfenOf(root));
    const viaB = resolvePath(back, pathFromRoot(back, r, [...B, "8c8d"]));
    expect(viaB.complete).toBe(true);
    expect(back.comment(viaB.states[3])).toBe("合流");
    expect(back.move(r, back.findMove(r, "2g2f"))).toMatchObject({ weight: 3, mark: 1 });
    // 変更していないので、もう一度書いても同じバイト列
    expect(encodeSbk(bookToSbk(back).file)).toEqual(bytes);
  });
});
