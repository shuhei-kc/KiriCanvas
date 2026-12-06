// Session (画面の裏の状態) のテスト: 棋譜 = 履歴の振る舞いと、増分の表示更新が全部作り直したときと同じになること。

import { describe, expect, it } from "vitest";
import { computed, watch } from "vue";
import { Book } from "../src/core/book/book";
import { AddLine, History } from "../src/core/book/commands";
import { MoveRecord } from "../src/core/book/record";
import { NODE_BODY } from "../src/core/book/unfold";
import { POSITION_CACHE, Session, newSession, ui } from "../src/ui/session";
import { sampleBook } from "./sampleBook";

function sessionOf(...lines: string[][]): Session {
  const book = Book.create();
  const h = new History(book);
  for (const line of lines) h.run(new AddLine(book.roots[0], line));
  return new Session(book, "test.sbk");
}

/** ツリーを候補順に辿った形と配置 (ノード番号に依らない書き方) */
function shape(s: Session): string[] {
  const out: string[] = [];
  const walk = (n: number, depth: number) => {
    const v = s.view;
    out.push(`${depth} ${v.kind[n]} ${v.state[n]} ${v.moveIndex[n]} @${s.layout.col[n]},${s.layout.row[n]}`);
    for (let c = s.links.firstChild[n]; c >= 0; c = s.links.nextSibling[c]) walk(c, depth + 1);
  };
  walk(0, 0);
  return out;
}

/** 同じ定跡を開き直したときの形 */
function fresh(s: Session): string[] {
  const t = new Session(s.book, "fresh.sbk");
  for (const st of s.collapsed) t.collapsed.add(st);
  return shape(t);
}

describe("MoveRecord", () => {
  it("途中へ戻っても先を残し、違う手順に移ったときだけ置き換える", () => {
    const r = new MoveRecord();
    r.goTo(["a", "b", "c"]);
    r.goTo(["a"]);
    expect(r.moves).toEqual(["a", "b", "c"]);
    expect(r.ply).toBe(1);
    expect(r.next).toBe("b");
    r.goTo(["a", "b", "c", "d"]);
    expect(r.moves).toEqual(["a", "b", "c", "d"]);
    r.goTo(["a", "x"]);
    expect(r.moves).toEqual(["a", "x"]);
    expect(r.ply).toBe(2);
  });
});

describe("棋譜は履歴", () => {
  const main = ["7g7f", "3c3d", "2g2f", "4c4d"];
  const side = ["7g7f", "8c8d"];

  it("← で戻っても続きが消えない。→ (第 1 候補) が履歴の続きと同じなら履歴はそのまま", () => {
    const s = sessionOf(main, side);
    s.right();
    s.right(); // 3c3d (第 1 候補)
    s.right();
    s.right();
    expect(s.record.moves).toEqual(main);
    s.left();
    s.left();
    expect(s.record.moves).toEqual(main);
    expect(s.record.ply).toBe(2);
    expect(s.moves).toEqual(main.slice(0, 2));
    s.right();
    expect(s.moves).toEqual(main.slice(0, 3));
    expect(s.record.moves).toEqual(main);
  });

  it("→ は第 1 候補へ進む。履歴の続きと違えば、そこから先を置き換える (履歴は棋譜欄で辿る)", () => {
    const s = sessionOf(main, side);
    s.right();
    s.right(); // 3c3d
    s.down(); // 8c8d に切り替え: 履歴が置き換わる
    expect(s.record.moves).toEqual(side);
    s.left();
    expect(s.record.moves).toEqual(side);
    s.seek(2); // 棋譜欄で履歴の続きへ
    expect(s.moves).toEqual(side);
    s.left();
    s.right(); // 第 1 候補 3c3d
    expect(s.moves).toEqual(main.slice(0, 2));
    expect(s.record.moves).toEqual(main.slice(0, 2));
  });

  it("上の局面をクリックしても履歴は残る。棋譜欄で動かすとツリーがついてくる", () => {
    const s = sessionOf(main, side);
    for (let i = 0; i < 4; i++) s.right();
    const node1 = s.view.parent[s.view.parent[s.view.parent[s.cursor.node]]];
    s.select(node1);
    expect(s.record.moves).toEqual(main);
    expect(s.record.ply).toBe(1);
    s.seek(3);
    expect(s.cursor.path).toEqual(main.slice(0, 3));
    s.seek(0);
    expect(s.cursor.node).toBe(0);
    expect(s.record.moves).toEqual(main);
  });

  it("盤で履歴の次の手を指すと履歴は変わらず、別の手を指すと置き換わる", () => {
    const s = sessionOf(main, side);
    for (let i = 0; i < 4; i++) s.right();
    s.seek(1);
    s.play("3c3d");
    expect(s.record.moves).toEqual(main);
    expect(s.record.ply).toBe(2);
    s.seek(1);
    s.play("8c8d");
    expect(s.record.moves).toEqual(side);
  });

  it("定跡に無い手 (ツリーに追加しない設定) も履歴に残り、← と棋譜欄で行き来できる", () => {
    const s = sessionOf(main);
    ui.addToTree = false;
    try {
      s.right();
      s.play("8c8d");
      s.play("2g2f");
      expect(s.outOfBook).toBe(2);
      expect(s.state).toBe(-1);
      s.left();
      s.left();
      expect(s.outOfBook).toBe(0);
      expect(s.record.moves).toEqual(["7g7f", "8c8d", "2g2f"]);
      s.seek(2);
      expect(s.outOfBook).toBe(1);
      s.right(); // 定跡に無い局面では、ツリーの → は進まない
      expect(s.record.ply).toBe(2);
    } finally {
      ui.addToTree = true;
    }
  });

  it("選択中の手を消すと、その手前に位置だけ戻る。棋譜は切らず、消えた手から先は定跡に無い手として残る (変化も)", async () => {
    const s = sessionOf(main, side);
    for (let i = 0; i < 4; i++) s.right();
    s.goToRecordPath(side); // 変化を作る
    s.goToRecordPath(main);
    s.seek(2);
    const tree = JSON.stringify(s.record.variations);
    await s.deleteSelected(async () => true);
    expect(s.moves).toEqual(main.slice(0, 1));
    expect(s.record.moves).toEqual(main);
    expect(s.record.ply).toBe(1);
    expect(s.offBookMoves()).toEqual([false, true, true, true]);
    expect(JSON.stringify(s.record.variations)).toBe(tree);
    expect(s.offBookMoves(side)).toEqual([false, false]);
    expect(shape(s)).toEqual(fresh(s));
    // 元に戻すと、棋譜の手はまた定跡の手になる (棋譜も位置もそのまま)
    s.undo();
    expect(s.record.moves).toEqual(main);
    expect(s.record.ply).toBe(1);
    expect(s.offBookMoves()).toEqual([false, false, false, false]);
    expect(JSON.stringify(s.record.variations)).toBe(tree);
    expect(shape(s)).toEqual(fresh(s));
  });

  it("消えた手より先にいたら、消えた手の直前へ戻る。手前にいたら動かない", async () => {
    const s = sessionOf(main, side);
    for (let i = 0; i < 4; i++) s.right();
    // 3c3d (2 手目) のノードを、4 手目にいる間に消す
    const second = s.view.parent[s.view.parent[s.cursor.node]];
    await s.deleteNode(second, async () => true);
    expect(s.record.ply).toBe(1);
    expect(s.record.moves).toEqual(main);
    expect(s.state).toBeGreaterThanOrEqual(0);
    s.undo();
    s.seek(1);
    const again = s.links.firstChild[s.cursor.node];
    await s.deleteNode(again, async () => true);
    expect(s.record.ply).toBe(1);
    expect(s.record.moves).toEqual(main);
  });

  it("消したあと、棋譜の先へ進んで「定跡に反映」で定跡に戻せる", async () => {
    const s = sessionOf(main, side);
    for (let i = 0; i < 4; i++) s.right();
    s.seek(2);
    await s.deleteSelected(async () => true);
    expect(s.canReflect).toBe(false); // いまの位置 (消えた手の直前) までは定跡にある
    s.seek(4);
    expect(s.outsideBook).toBe(true);
    expect(s.canReflect).toBe(true);
    s.reflectRecord();
    expect(s.offBookMoves()).toEqual([false, false, false, false]);
    expect(s.cursor.path).toEqual(main);
    expect(shape(s)).toEqual(fresh(s));
  });

  it("足した手を取り消しても棋譜は切らない (取り消した手は定跡に無い手として残り、やり直すと定跡の手に戻る)", () => {
    const s = sessionOf(main);
    s.right();
    s.right();
    s.play("5g5f");
    s.play("8c8d");
    const line = ["7g7f", "3c3d", "5g5f", "8c8d"];
    s.undo();
    expect(s.record.moves).toEqual(line);
    expect(s.record.ply).toBe(3);
    expect(s.offBookMoves()).toEqual([false, false, false, true]);
    s.undo();
    expect(s.record.moves).toEqual(line);
    expect(s.record.ply).toBe(2);
    expect(s.moves).toEqual(line.slice(0, 2));
    expect(s.offBookMoves()).toEqual([false, false, true, true]);
    expect(shape(s)).toEqual(fresh(s));
    s.redo();
    s.redo();
    expect(s.record.moves).toEqual(line);
    expect(s.offBookMoves()).toEqual([false, false, false, false]);
    expect(shape(s)).toEqual(fresh(s));
  });

  it("選択中の手を消したあと、いまの局面を見ている所 (前例・候補手) に消した後の局面で知らせる", async () => {
    const s = sessionOf(main, side);
    for (let i = 0; i < 3; i++) s.right();
    // 前例・候補手と同じ見方: ui.revision が変わるたびに、その場で (sync) いまの局面を読む
    const seen: string[] = [];
    const stop = watch(
      computed(() => {
        void ui.revision;
        return s.sfen();
      }),
      (v) => seen.push(v),
      { flush: "sync" },
    );
    try {
      await s.deleteSelected(async () => true);
      expect(seen.at(-1)).toBe(s.sfen());
      s.undo();
      expect(seen.at(-1)).toBe(s.sfen());
      s.redo();
      expect(seen.at(-1)).toBe(s.sfen());
    } finally {
      stop();
    }
  });

  it("保存の書き込みを待つ間に手を足しても、保存済みにしない (保存したのは足す前の中身)", () => {
    const s = sessionOf(main);
    s.markSaved();
    // 開始局面 (先手番) を選んだまま保存する
    const mark = s.saveMark();
    const bytes = s.toSbkBytes();
    // 書き込みを待つ間に手を足す
    ui.addToTree = true;
    s.play("5g5f");
    s.markSaved(mark);
    expect(s.modified).toBe(true);
    // 保存した中身には、あとで足した手は入っていない
    expect(Book.fromSbkBytes(bytes).moveCount(Book.fromSbkBytes(bytes).roots[0])).toBe(1);
  });

  it("並べ替えても選択も履歴も変わらない", () => {
    const s = sessionOf(main, side);
    s.right();
    s.right();
    s.down(); // 8c8d
    const before = s.moves;
    s.reorderSelected("first");
    expect(s.moves).toEqual(before);
    expect(s.cursor.path).toEqual(before);
    expect(s.view.moveIndex[s.cursor.node]).toBe(0);
  });
});

describe("増分の表示更新は、開き直したときと同じ", () => {
  it("新しい局面・合流・循環になる手を足す", () => {
    const s = sessionOf(["7g7f", "3c3d", "2g2f"], ["2g2f", "3c3d"]);
    expect(shape(s)).toEqual(fresh(s));
    // 新しい局面
    s.right();
    s.right();
    s.play("8h2b+");
    expect(shape(s)).toEqual(fresh(s));
    // 合流 (2g2f 3c3d 7g7f は 7g7f 3c3d 2g2f と同じ局面)
    s.goToMoves(["2g2f", "3c3d"]);
    const size = s.view.size;
    s.play("7g7f");
    expect(s.view.size).toBe(size + 1);
    expect(shape(s)).toEqual(fresh(s));
    // 循環 (玉を動かして戻る)
    s.goToMoves(["7g7f", "3c3d"]);
    s.play("5i4h");
    s.play("5a4b");
    s.play("4h5i");
    s.play("4b5a");
    expect(shape(s)).toEqual(fresh(s));
    // ここまで全部作り直さずに済んでいる (最初の 1 回だけ)
    expect(s.stats.rebuilds).toBe(1);
    expect(s.stats.incremental).toBe(6);
  });

  it("取り消し・やり直し・成と不成の入れ替え", () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    s.right();
    s.right();
    s.play("8h2b+", "8h2b");
    const added = shape(s);
    s.togglePromotion();
    expect(s.moves).toEqual(["7g7f", "3c3d", "8h2b"]);
    // 指し直しなので、入れ替える前の手は棋譜に変化として残さない
    expect(JSON.stringify(s.record.variations)).not.toContain("8h2b+");
    expect(shape(s)).toEqual(fresh(s));
    s.togglePromotion();
    expect(s.moves).toEqual(["7g7f", "3c3d", "8h2b+"]);
    expect(shape(s)).toEqual(added);
    s.undo();
    expect(shape(s)).toEqual(fresh(s));
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
    s.redo();
    expect(shape(s)).toEqual(fresh(s));
    expect(s.stats.rebuilds).toBe(1);
  });

  it("並べ替え (本体ノードの子の繋ぎ直し) とその取り消し", () => {
    const s = new Session(sampleBook(), "sample.sbk");
    expect(s.view.fallback).toBe(0);
    s.right();
    s.down();
    s.reorderSelected("first");
    expect(shape(s)).toEqual(fresh(s));
    s.undo();
    expect(shape(s)).toEqual(fresh(s));
    expect(s.stats.rebuilds).toBe(1);
  });

  it("サンプル定跡で手を足していっても形が一致する", () => {
    const s = new Session(sampleBook(), "sample.sbk");
    for (let i = 0; i < 6; i++) s.right();
    s.play("6i7h");
    s.play("6a5b");
    expect(shape(s)).toEqual(fresh(s));
    // 本体が合流スタブより後ろにある局面へ合流する手
    s.goToMoves(["7g7f", "8c8d"]);
    s.play("2g2f");
    expect(shape(s)).toEqual(fresh(s));
    expect(s.view.kind[s.cursor.node] === NODE_BODY || s.cursor.arrival >= 0).toBe(true);
  });
});

describe("元に戻す・やり直すの一覧から選ぶ", () => {
  it("n 番目の操作までまとめて戻し、やり直す。表示は開き直したときと同じ", () => {
    const s = sessionOf(["7g7f"]);
    const has = (moves: string[]) => {
      let st = s.book.roots[0];
      for (const usi of moves) {
        const i = s.book.findMove(st, usi);
        if (i < 0) return false;
        st = s.book.nextOf(st, i);
      }
      return true;
    };
    const line = ["7g7f", "3c3d", "2g2f", "8c8d"];
    s.goToMoves(["7g7f"]);
    for (const usi of ["3c3d", "2g2f", "8c8d"]) s.play(usi);
    expect(s.history.undoList().map((c) => c.label)).toEqual(["指し手を追加 (8c8d)", "指し手を追加 (2g2f)", "指し手を追加 (3c3d)"]);
    s.undoSteps(2);
    expect(has(line.slice(0, 2))).toBe(true);
    expect(has(line.slice(0, 3))).toBe(false);
    expect(s.history.undoList().map((c) => c.label)).toEqual(["指し手を追加 (3c3d)"]);
    expect(s.history.redoList().map((c) => c.label)).toEqual(["指し手を追加 (2g2f)", "指し手を追加 (8c8d)"]);
    expect(ui.message).toBe("元に戻す: 2 件 (指し手を追加 (2g2f) まで)");
    expect(shape(s)).toEqual(fresh(s));
    s.redoSteps(2);
    expect(has(line)).toBe(true);
    expect(s.history.redoList()).toEqual([]);
    expect(shape(s)).toEqual(fresh(s));
    // 数が多すぎても、ある分だけ
    s.undoSteps(10);
    expect(s.history.canUndo).toBe(false);
    expect(has(["7g7f"])).toBe(true);
    expect(has(line.slice(0, 2))).toBe(false);
    expect(shape(s)).toEqual(fresh(s));
  });
});

describe("局面のキャッシュ (positionOfState)", () => {
  it("上限を超えても増えず、捨てたあとでも手の文字は同じ", () => {
    // 歩を 1 つずつ突く手順をいろいろな順で足して、上限より多い局面を作る (取る手が無いので、どの順でも指せる)
    const black = ["1g1f", "2g2f", "3g3f", "4g4f", "5g5f", "6g6f", "7g7f", "8g8f", "9g9f"];
    const white = ["1c1d", "2c2d", "3c3d", "4c4d", "5c5d", "6c6d", "7c7d", "8c8d", "9c9d"];
    let seed = 7;
    const pick = <T>(list: T[]): T => list.splice((seed = (seed * 1103515245 + 12345) >>> 0) % list.length, 1)[0];
    const book = Book.create();
    const h = new History(book);
    while (book.stateCount <= POSITION_CACHE + 500) {
      const b = [...black];
      const w = [...white];
      const line: string[] = [];
      for (let i = 0; i < 9; i++) line.push(pick(b), pick(w));
      h.run(new AddLine(book.roots[0], line, { validate: false }));
    }
    const s = new Session(book, "big.sbk");
    const cache = (x: Session) => (x as unknown as { positions: Map<number, unknown> }).positions;
    expect(s.view.size).toBeGreaterThan(POSITION_CACHE);
    const labels: string[] = [];
    for (let n = 0; n < s.view.size; n++) labels.push(s.label(n));
    expect(cache(s).size).toBe(POSITION_CACHE);
    // 別の順 (後ろから) で作っても同じ文字になる
    const t = new Session(book, "big.sbk");
    for (let n = t.view.size - 1; n >= 0; n--) expect(t.label(n)).toBe(labels[n]);
    expect(cache(t).size).toBe(POSITION_CACHE);
    // 捨てた局面をもう一度引いても、同じ局面が返る
    const first = s.view.state[1];
    expect(cache(s).has(first)).toBe(false);
    expect(s.positionOfState(first).sfen).toBe(t.positionOfState(first).sfen);
  });
});

describe("起動したとき", () => {
  it("まっさらな定跡 (開始局面だけ、変更なし)", () => {
    const s = newSession();
    expect(s.name).toBe("新しい定跡.sbk");
    expect(s.book.moveCount(s.root)).toBe(0);
    expect(s.book.comment(s.root)).toBeUndefined();
    expect(s.modified).toBe(false);
    expect(s.history.canUndo).toBe(false);
  });
});

describe("前例の対局を棋譜として開く", () => {
  it("履歴を対局の手順に替え、指定の手数の局面を選ぶ。定跡には足さない", () => {
    const s = sessionOf(["7g7f", "3c3d", "2g2f"]);
    const states = s.book.stateCount;
    s.openRecord(["7g7f", "3c3d", "8h2b+", "3a2b"], 2);
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "8h2b+", "3a2b"]);
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
    expect(s.outOfBook).toBe(0);
    expect(s.cursor.path).toEqual(["7g7f", "3c3d"]);
    // 棋譜の続きへ進むと、定跡に無い手として履歴を辿る
    s.seek(4);
    expect(s.outOfBook).toBe(2);
    expect(s.book.stateCount).toBe(states);
    expect(s.history.canUndo).toBe(false);
  });
});

describe("畳んだノード", () => {
  const main = ["7g7f", "3c3d", "2g2f", "4c4d"];
  const side = ["7g7f", "8c8d", "2g2f"];
  /** 選択ノードが表示されているか (畳んだ枝の中なら列が -1) */
  const shown = (s: Session) => s.layout.col[s.cursor.node] >= 0;

  it("畳んだノードを選んでも開かない。→ で中に入ると開く", () => {
    const s = sessionOf(main, side);
    s.right(); // ▲7六歩
    const n = s.cursor.node;
    s.toggleCollapse(s.view.state[n]);
    expect(s.layout.folded[n]).toBe(1);
    s.left();
    s.right(); // 畳んだノードを選ぶ
    expect(s.cursor.node).toBe(n);
    expect(s.layout.folded[n]).toBe(1);
    s.right(); // 中へ
    expect(s.moves).toEqual(main.slice(0, 2));
    expect(shown(s)).toBe(true);
    expect(s.collapsed.size).toBe(0);
  });

  it("棋譜欄で畳んだ枝の中へ移っても、選択が見える", () => {
    const s = sessionOf(main, side);
    for (let i = 0; i < 4; i++) s.right();
    s.seek(1);
    s.toggleCollapse(s.cursor.state);
    s.seek(3);
    expect(shown(s)).toBe(true);
    expect(s.collapsed.size).toBe(0);
  });

  it("選択より上のノードを畳むと、選択は畳んだノードへ戻り、棋譜の先は残る", () => {
    const s = sessionOf(main, side);
    for (let i = 0; i < 4; i++) s.right();
    const first = s.view.parent[s.view.parent[s.view.parent[s.cursor.node]]];
    s.toggleCollapse(s.view.state[first]);
    expect(s.cursor.node).toBe(first);
    expect(shown(s)).toBe(true);
    expect(s.record.moves).toEqual(main);
    expect(s.record.ply).toBe(1);
  });

  it("畳んだノードから盤で新しい手を指すと開き、表示は増分で直す", () => {
    const s = sessionOf(main);
    s.right();
    s.toggleCollapse(s.cursor.state);
    const rebuilds = s.stats.rebuilds;
    s.play("8c8d");
    expect(shown(s)).toBe(true);
    expect(s.collapsed.size).toBe(0);
    expect(s.stats.rebuilds).toBe(rebuilds);
    expect(shape(s)).toEqual(fresh(s));
  });
});

const KIF_BRANCH = `手合割：平手
手数----指手---------消費時間--
   1 ７六歩(77)
   2 ３四歩(33)
   3 ２六歩(27)

変化：2手
   2 ８四歩(83)
   3 ２六歩(27)
`;

describe("棋譜の貼り付けと定跡への反映", () => {
  const never = async () => false;

  it("貼り付けは棋譜にするだけで定跡を変えない。反映で足す", async () => {
    const s = sessionOf(["2g2f"]);
    await s.loadRecord(KIF_BRANCH, false, never);
    expect(s.book.moveCount(s.root)).toBe(1);
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.record.ply).toBe(3);
    expect(s.canReflect).toBe(true);
    expect(s.history.canUndo).toBe(false);
    s.reflectRecord();
    expect(s.book.findMove(s.root, "7g7f")).toBeGreaterThanOrEqual(0);
    expect(s.canReflect).toBe(false);
    expect(s.cursor.path).toEqual(["7g7f", "3c3d", "2g2f"]);
  });

  it("選んだ手までの間に定跡に無い手があるときだけ反映できる", async () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    await s.loadRecord(KIF_BRANCH, false, never);
    expect(s.canReflect).toBe(true);
    s.seek(2);
    expect(s.canReflect).toBe(false);
    s.seek(3);
    s.reflectRecord();
    s.seek(2);
    expect(s.book.moveCount(s.state)).toBe(1);
  });

  it("分岐は、選んだ手より手前で分かれたものを一緒に足す", async () => {
    const s = sessionOf();
    await s.loadRecord(KIF_BRANCH, true, never);
    s.seek(1);
    s.reflectRecord();
    // 1 手目までなら、2 手目で分かれた分岐は足さない
    expect(s.book.moveCount(s.root)).toBe(1);
    expect(s.book.moveCount(s.book.nextOf(s.root, 0))).toBe(0);
    s.seek(2);
    s.reflectRecord();
    const after = s.book.nextOf(s.root, 0);
    expect(s.book.moveCount(after)).toBe(2);
    expect(s.book.findMove(after, "8c8d")).toBeGreaterThanOrEqual(0);
  });

  it("棋譜のコメント (分岐も) を、棋譜がその手順を通っている間だけ読める。定跡には入れない", async () => {
    const s = sessionOf();
    const kif = `手合割：平手
*開始局面のコメント
手数----指手---------消費時間--
   1 ７六歩(77)
*角道を開ける
*2 行目
   2 ３四歩(33)
   3 ２六歩(27)
   4 投了
*まで

変化：2手
   2 ８四歩(83)
*居飛車
   3 ２六歩(27)
`;
    await s.loadRecord(kif, true, never);
    expect(s.recordCommentAt(0)).toBe("開始局面のコメント");
    expect(s.recordCommentAt(1)).toBe("角道を開ける\n2 行目");
    expect(s.recordCommentAt(2)).toBe("");
    // 投了のコメントは、その前の局面に
    expect(s.recordComment).toBe("まで");
    s.seek(1);
    expect(s.recordComment).toBe("角道を開ける\n2 行目");
    // 分岐の手順を指すと、分岐のコメントが出る
    s.play("8c8d");
    expect(s.recordComment).toBe("居飛車");
    // 棋譜に無い手順へ外れたら出ない
    s.seek(1);
    s.play("4c4d");
    expect(s.recordComment).toBe("");
    expect(s.book.comment(s.root) ?? "").toBe("");
  });

  it("CSA は ShogiHome と同じく '* の行をコメントとして読む (' だけの行は読み捨てる)", async () => {
    const s = sessionOf();
    await s.loadRecord("V2.2\nPI\n+\n+7776FU\n'*先手の初手\n'ファイルの注記\n-3334FU\n", false, never);
    expect(s.recordCommentAt(1)).toBe("先手の初手");
    expect(s.recordCommentAt(2)).toBe("");
  });

  it("本譜と変化: 違う手を指しても本譜は残り、変化として持つ。戻ると前に通った続きも戻る", async () => {
    const s = sessionOf();
    await s.loadRecord("position startpos moves 7g7f 3c3d 2g2f 8c8d", false, never);
    s.seek(2);
    s.play("6g6f");
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "6g6f"]);
    // 木: 本譜は 7g7f 3c3d 2g2f 8c8d のまま、3 手目に変化 6g6f
    const third = s.record.variations[0].children[0].children;
    expect(third.map((n) => n.usi)).toEqual(["2g2f", "6g6f"]);
    expect(s.record.onMainLine).toBe(false);
    // 本譜の 3 手目へ戻ると、本譜の続き (8c8d) も戻る
    s.goToRecordPath(["7g7f", "3c3d", "2g2f"]);
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "2g2f", "8c8d"]);
    expect(s.record.ply).toBe(3);
    expect(s.record.onMainLine).toBe(true);
  });

  it("この手順を本譜にする: 通る手がそれぞれの分かれ目で先頭になる", async () => {
    const s = sessionOf();
    await s.loadRecord("position startpos moves 7g7f 3c3d 2g2f", false, never);
    s.seek(1);
    s.play("8c8d");
    s.promoteRecord();
    expect(s.record.onMainLine).toBe(true);
    expect(s.record.variations[0].children.map((n) => n.usi)).toEqual(["8c8d", "3c3d"]);
  });

  it("棋譜を読み込むと本譜が替わる (棋譜の分岐は変化になる)", async () => {
    const s = sessionOf();
    await s.loadRecord("position startpos moves 7g7f 3c3d", false, never);
    s.seek(1);
    s.play("8c8d");
    await s.loadRecord(KIF_BRANCH, false, never);
    expect(s.record.variations.map((n) => n.usi)).toEqual(["7g7f"]);
    expect(s.record.variations[0].children.map((n) => n.usi)).toEqual(["3c3d", "8c8d"]);
    expect(s.record.onMainLine).toBe(true);
  });

  it("局面だけ (SFEN) を貼って移るのは読み込みではない (本譜を替えない)", async () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    await s.loadRecord("position startpos moves 7g7f 3c3d 2g2f", false, never);
    await s.loadRecord("lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL b - 3", false, never);
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.record.ply).toBe(2);
  });

  it("棋譜を消す: 本譜・変化・棋譜のコメントを捨てて開始局面へ。定跡はそのまま", async () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    await s.loadRecord("V2.2\nPI\n+\n+7776FU\n'*先手の初手\n-3334FU\n+2726FU\n", false, never);
    s.seek(1);
    s.play("8c8d");
    const before = s.book.moveCount(s.root);
    s.clearRecord();
    expect(s.record.moves).toEqual([]);
    expect(s.record.variations).toEqual([]);
    expect(s.record.ply).toBe(0);
    expect(s.moves).toEqual([]);
    expect(s.recordCommentOf(["7g7f"])).toBe("");
    expect(s.book.moveCount(s.root)).toBe(before);
    // 消したあとに指した手から、新しい本譜になる
    s.play("2g2f");
    expect(s.record.variations.map((n) => n.usi)).toEqual(["2g2f"]);
  });

  it("反映を取り消しても棋譜は残る", async () => {
    const s = sessionOf();
    await s.loadRecord(KIF_BRANCH, true, never);
    s.reflectRecord();
    s.undo();
    expect(s.book.moveCount(s.root)).toBe(0);
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.canReflect).toBe(true);
  });

  it("開始局面が途中の局面なら、そこまでの手順につなぐ", async () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    await s.loadRecord("position sfen lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL b - 3 moves 2g2f", true, never);
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.book.stateCount).toBe(3);
  });

  it("定跡に無い開始局面は、確かめてから定跡に足す", async () => {
    const s = sessionOf();
    const text = "position sfen lnsgkgsnl/1r7/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1 moves 3c3d";
    await s.loadRecord(text, true, never);
    expect(s.book.roots.length).toBe(1);
    await s.loadRecord(text, true, async () => true);
    expect(s.book.roots.length).toBe(2);
  });
});

describe("ほかの定跡との局面の突き合わせ", () => {
  it("ルートから辿れる局面だけを同じ局面と見る", () => {
    const a = sessionOf(["7g7f", "3c3d"]);
    const b = sessionOf(["7g7f"], ["2g2f"]);
    const shared = a.book.nextOf(a.root, 0);
    const only = a.book.nextOf(shared, 0);
    expect(b.hasPosition(a.book.hashesOf(shared))).toBe(true);
    expect(b.hasPosition(a.book.hashesOf(only))).toBe(false);
    b.reorderNodeTo(0, 0);
    b.select(b.cursor.treeLinks.firstChild[0]);
    void b.deleteSelected(async () => true);
    expect(b.hasPosition(a.book.hashesOf(shared))).toBe(false);
    b.undo();
    expect(b.hasPosition(a.book.hashesOf(shared))).toBe(true);
  });

  it("定跡を切り替えても棋譜はそのまま。無い手があれば、ツリーは辿れる所まで", () => {
    const a = sessionOf(["7g7f", "3c3d", "2g2f"]);
    a.goToMoves(["7g7f", "3c3d", "2g2f"]);
    a.seek(2);
    const b = sessionOf(["7g7f", "8c8d"]);
    b.takeRecordFrom(a);
    expect(b.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(b.record.ply).toBe(2);
    expect(b.cursor.path).toEqual(["7g7f"]);
    expect(b.state).toBe(-1);
    // 履歴の先も残っているので、戻した定跡で続きへ進める
    a.takeRecordFrom(b);
    a.seek(3);
    expect(a.state).toBeGreaterThanOrEqual(0);
    expect(a.record.ply).toBe(3);
  });

  it("開始局面が違う定跡では、同じ局面があれば選ぶ。無ければそのまま", () => {
    const a = sessionOf(["7g7f"]);
    const other = Book.create("lnsgkgsnl/1r7/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1");
    const b = new Session(other, "b.sbk");
    a.goToMoves(["7g7f"]);
    b.takeRecordFrom(a);
    expect(b.moves).toEqual([]);
  });
});

describe("棋譜が定跡から外れて合流する", () => {
  // 定跡は 7g7f 3c3d 2g2f の順。棋譜は手順を入れ替えて同じ局面へ着く
  const book = () => sessionOf(["7g7f", "3c3d", "2g2f", "8c8d"]);
  const off = (s: Session) => {
    ui.addToTree = false;
    s.play("2g2f");
    s.play("3c3d");
    expect(s.state).toBe(-1);
    s.play("7g7f");
    ui.addToTree = true;
  };

  it("定跡に無い手から同じ局面に着いたら定跡の局面になり、棋譜は実際の手順のまま", () => {
    const s = book();
    off(s);
    expect(s.record.current).toEqual(["2g2f", "3c3d", "7g7f"]);
    expect(s.outOfBook).toBe(0);
    expect(s.state).toBe(s.book.findStateBySfen(s.sfen()));
    expect(s.cursor.path).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.offBookMoves()).toEqual([true, true, true]);
  });

  it("合流した先へ進んでも棋譜は実際の手順に足される。手も足せる", () => {
    const s = book();
    off(s);
    s.right();
    expect(s.record.current).toEqual(["2g2f", "3c3d", "7g7f", "8c8d"]);
    expect(s.cursor.path).toEqual(["7g7f", "3c3d", "2g2f", "8c8d"]);
    expect(s.offBookMoves()).toEqual([true, true, true, false]);
    s.left();
    s.play("8c8d");
    expect(s.record.current).toEqual(["2g2f", "3c3d", "7g7f", "8c8d"]);
    s.left();
    s.play("1c1d");
    expect(s.record.current).toEqual(["2g2f", "3c3d", "7g7f", "1c1d"]);
    expect(s.book.moveCount(s.cursor.states[3])).toBe(2);
    expect(shape(s)).toEqual(fresh(s));
  });

  it("合流した局面から ← で実際の手順を戻る", () => {
    const s = book();
    off(s);
    s.left();
    expect(s.record.ply).toBe(2);
    expect(s.state).toBe(-1);
    expect(s.record.moves).toEqual(["2g2f", "3c3d", "7g7f"]);
    s.seek(3);
    expect(s.state).toBeGreaterThanOrEqual(0);
  });

  it("編集で作り直しても合流を保ち、棋譜を捨てない", () => {
    const s = book();
    off(s);
    s.play("1c1d");
    expect(s.book.moveCount(s.cursor.states[3])).toBe(2);
    s.undo();
    expect(s.record.moves.slice(0, 3)).toEqual(["2g2f", "3c3d", "7g7f"]);
    expect(s.book.moveCount(s.book.findStateBySfen(s.sfen()))).toBe(1);
  });

  it("合流した先の手を消しても棋譜は切らない。消えた手の直前へ位置だけ戻る", async () => {
    const s = sessionOf(["7g7f", "3c3d", "2g2f", "8c8d", "2f2e"]);
    off(s);
    s.right();
    s.right();
    const line = ["2g2f", "3c3d", "7g7f", "8c8d", "2f2e"];
    expect(s.record.moves).toEqual(line);
    await s.deleteSelected(async () => true); // 2f2e
    expect(s.record.moves).toEqual(line);
    expect(s.record.ply).toBe(4);
    expect(s.cursor.path).toEqual(["7g7f", "3c3d", "2g2f", "8c8d"]);
    expect(s.state).toBeGreaterThanOrEqual(0);
    expect(s.offBookMoves()).toEqual([true, true, true, false, true]);
    expect(shape(s)).toEqual(fresh(s));
    s.undo();
    expect(s.record.moves).toEqual(line);
    expect(s.record.ply).toBe(4);
    expect(s.offBookMoves()).toEqual([true, true, true, false, false]);
    // 合流した所の次の手 (8c8d) を、その 2 手先にいる間に消す: 合流した所へ戻る
    s.seek(5);
    await s.deleteNode(s.view.parent[s.cursor.node], async () => true);
    expect(s.record.moves).toEqual(line);
    expect(s.record.ply).toBe(3);
    expect(s.cursor.path).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.state).toBeGreaterThanOrEqual(0);
    expect(shape(s)).toEqual(fresh(s));
  });

  it("棋譜欄から合流した先の局面へ直接移っていても、消えた手の直前へ戻る", async () => {
    const s = sessionOf(["7g7f", "3c3d", "2g2f", "8c8d", "2f2e"]);
    const line = ["2g2f", "3c3d", "7g7f", "8c8d", "2f2e"];
    s.openRecord(line, 5);
    expect(s.state).toBeGreaterThanOrEqual(0);
    await s.deleteSelected(async () => true); // 2f2e
    expect(s.record.moves).toEqual(line);
    expect(s.record.ply).toBe(4);
    expect(s.state).toBeGreaterThanOrEqual(0);
    expect(s.offBookMoves()).toEqual([true, true, true, false, true]);
  });

  it("合流した所までの定跡の道を消すと、その先の局面ごと定跡から無くなる: 棋譜は切らず、合流した所へ位置だけ戻る", async () => {
    const s = sessionOf(["7g7f", "3c3d", "2g2f", "8c8d", "2f2e"]);
    off(s);
    s.right();
    s.right();
    const line = ["2g2f", "3c3d", "7g7f", "8c8d", "2f2e"];
    // 定跡の 2 手目 (3c3d) を消す
    const second = s.links.firstChild[s.links.firstChild[0]];
    await s.deleteNode(second, async () => true);
    expect(s.record.moves).toEqual(line);
    expect(s.offBookMoves()).toEqual([true, true, true, true, true]);
    expect(s.record.ply).toBe(3);
    expect(s.state).toBe(-1);
    s.undo();
    expect(s.record.moves).toEqual(line);
    expect(s.offBookMoves()).toEqual([true, true, true, false, false]);
    s.seek(5);
    expect(s.state).toBeGreaterThanOrEqual(0);
  });

  it("ツリーの別の手順を選んだら、棋譜はその手順になる", () => {
    const s = book();
    off(s);
    s.select(s.view.bodyNode[s.book.nextOf(s.root, 0)]);
    expect(s.record.current).toEqual(["7g7f"]);
  });

  it("定跡に反映すると、外れていた手も枝になる", () => {
    const s = book();
    off(s);
    expect(s.canReflect).toBe(true);
    s.reflectRecord();
    expect(s.cursor.path).toEqual(["2g2f", "3c3d", "7g7f"]);
    expect(s.offBookMoves()).toEqual([false, false, false]);
  });
});

describe("ノードのドラッグで並べ替える", () => {
  it("指定した番号へ動かし、全部作り直したときと同じ形になる", () => {
    const s = sessionOf(["7g7f"], ["2g2f"], ["5g5f"]);
    const first = s.cursor.treeLinks.firstChild[0];
    s.reorderNodeTo(first, 2);
    expect([0, 1, 2].map((i) => s.book.usiOf(s.root, i))).toEqual(["2g2f", "5g5f", "7g7f"]);
    expect(shape(s)).toEqual(fresh(s));
    s.undo();
    expect(s.book.usiOf(s.root, 0)).toBe("7g7f");
  });
});

describe("ほかの開始局面", () => {
  it("2 つ目の開始局面のツリーに切り替えられ、ノードの局面が開始局面かが分かる", () => {
    const book = Book.create();
    const h = new History(book);
    h.run(new AddLine(book.roots[0], ["7g7f", "3c3d", "2g2f"]));
    // 1 手目の後の局面を、2 つ目の開始局面にする
    const second = book.addRootState("lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2");
    const s = new Session(book, "roots.sbk");
    expect(s.rootsList().map((r) => r.name)).toEqual(["平手", "途中局面 (2 手目)"]);
    s.right();
    expect(s.cursor.state).toBe(second);
    expect(s.isOtherRoot(s.cursor.state)).toBe(true);
    s.setRoot(second);
    expect(s.root).toBe(second);
    expect(s.cursor.node).toBe(0);
    expect(s.record.length).toBe(0);
    expect(s.isOtherRoot(book.roots[0])).toBe(true);
    s.right();
    expect(s.moves).toEqual(["3c3d"]);
    // 開いて保存しても開始局面は両方残る
    const back = Book.fromSbkBytes(s.toSbkBytes());
    expect(back.roots.length).toBe(2);
  });
});

describe("定跡に無い局面にいる間", () => {
  it("ツリーでは何も選ばず、選択中の手への操作もしない", async () => {
    const s = sessionOf(["7g7f", "3c3d", "2g2f"]);
    ui.addToTree = false;
    try {
      s.right();
      s.right();
      s.play("8h2b+"); // 定跡に無い手
      expect(s.outsideBook).toBe(true);
      expect(s.selectedEdge()).not.toBeNull(); // 内部のカーソルは外れる前の局面のまま
      const moves = s.book.moveCount(s.book.roots[0]);
      await s.deleteSelected(async () => true);
      s.reorderSelected("up");
      expect(s.book.moveCount(s.book.roots[0])).toBe(moves);
      expect(s.history.canUndo).toBe(false);
      s.left();
      expect(s.outsideBook).toBe(false);
    } finally {
      ui.addToTree = true;
    }
  });
});

describe("数字キー: 候補手の上から n 手を足して最善へ", () => {
  const children = (s: Session) => {
    const st = s.state;
    return Array.from({ length: s.book.moveCount(st) }, (_, i) => s.book.usiOf(st, i));
  };

  it("定跡にある手は並びもそのまま、無い手を表の順で下に足し、最善の手へ進む (Undo 1 回で全部戻る)", () => {
    const s = sessionOf(["7g7f", "3c3d"], ["2g2f"]);
    const root = s.cursor.node;
    const depth = s.history.depth;
    expect(s.addCandidatesAndGo(["2g2f", "5g5f", "7g7f", "1g1f"], "候補手から追加")).toBe(2);
    expect(s.moves).toEqual(["2g2f"]);
    expect(s.follow).toEqual({ kind: "step", dir: 1, from: root });
    expect(s.history.depth).toBe(depth + 1);
    s.goToMoves([]);
    expect(children(s)).toEqual(["7g7f", "2g2f", "5g5f", "1g1f"]);
    expect(shape(s)).toEqual(fresh(s));
    s.undo();
    expect(children(s)).toEqual(["7g7f", "2g2f"]);
    expect(shape(s)).toEqual(fresh(s));
  });

  it("全部あれば足さずに最善の手へ進むだけ (Undo の段を増やさない)", () => {
    const s = sessionOf(["7g7f", "3c3d"], ["2g2f"]);
    const depth = s.history.depth;
    expect(s.addCandidatesAndGo(["2g2f", "7g7f"], "候補手から追加")).toBe(0);
    expect(s.moves).toEqual(["2g2f"]);
    expect(s.history.depth).toBe(depth);
  });

  it("葉から足すと最善 (先頭) の手へ進み、続けて押すと 1 手ずつ伸びる", () => {
    const s = sessionOf(["7g7f"]);
    s.goToMoves(["7g7f"]);
    expect(s.addCandidatesAndGo(["8c8d", "3c3d"], "候補手から追加")).toBe(2);
    expect(s.moves).toEqual(["7g7f", "8c8d"]);
    expect(s.addCandidatesAndGo(["2g2f"], "候補手から追加")).toBe(1);
    expect(s.moves).toEqual(["7g7f", "8c8d", "2g2f"]);
    expect(s.record.moves).toEqual(["7g7f", "8c8d", "2g2f"]);
    expect(shape(s)).toEqual(fresh(s));
  });

  it("畳んだノードから足すと開く", () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    s.goToMoves(["7g7f"]);
    s.toggleCollapseSelected();
    expect(s.addCandidatesAndGo(["3c3d", "8c8d"], "候補手から追加")).toBe(1);
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
    expect(s.collapsed.size).toBe(0);
    expect(shape(s)).toEqual(fresh(s));
  });
});

describe("X: 先後を入れ替えた局面へ", () => {
  // 先手が玉で 1 手損すると、2g2f 8c8d (先手番) の先後を入れ替えた局面 (同じ駒の配置で後手番) になる
  const ahead = ["2g2f", "8c8d"];
  const lost = ["2g2f", "8c8d", "5i4h", "5a4b", "4h5h", "4b5a", "5h5i"];

  it("ツリーにあれば選び、棋譜をそこまでの手順にする。もう一度押すと戻る", () => {
    const s = sessionOf(lost);
    s.goToMoves(ahead);
    s.showFlipped();
    expect(s.moves).toEqual(lost);
    expect(s.record.moves).toEqual(lost);
    expect(s.record.ply).toBe(lost.length);
    s.showFlipped();
    expect(s.moves).toEqual(ahead);
    // 局面へ移るだけ (本譜は替えない): いまの手順の途中なので位置だけ動き、先の手は残る
    expect(s.record.moves).toEqual(lost);
    expect(s.record.ply).toBe(ahead.length);
  });

  it("無ければ動かさずに知らせる", () => {
    const s = sessionOf(lost);
    s.goToMoves(["2g2f"]);
    s.showFlipped();
    expect(s.moves).toEqual(["2g2f"]);
    expect(ui.message).toBe("先後を入れ替えた局面はツリーにありません");
  });
});
