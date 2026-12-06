import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, History, ReplaceAllEvals, SetEvals } from "../src/core/book/commands";
import { bookToSbk } from "../src/core/book/toSbk";
import { ReferenceBook, openReferenceBook } from "../src/core/formats/referenceBook";
import type { BookProbe, RefMove } from "../src/core/formats/yaneBook";
import { decodeEval, encodeSbk } from "../src/core/sbk/codec";
import { EvalImport, evalImport, expandFromReference, pickExpansion, startEvalImport } from "../src/ui/referenceActions";
import { referenceBook, setReferenceBook } from "../src/ui/references";
import { Session, notify, ui } from "../src/ui/session";

const moves = (...list: Array<[string, number | null]>): RefMove[] => list.map(([usi, score]) => ({ usi, score, depth: 20 }));

/** 局面 (SFEN の先頭) → 手 の人工の閲覧定跡 */
class FakeProbe implements BookProbe {
  calls = 0;
  gate: Promise<void> | null = null;
  constructor(readonly table: Map<string, RefMove[]>) {}
  async probe(sfen: string): Promise<RefMove[] | null> {
    this.calls++;
    await this.gate;
    return this.table.get(sfen) ?? null;
  }
}

function sessionOf(...lines: string[][]): Session {
  const book = Book.create();
  const h = new History(book);
  for (const line of lines) h.run(new AddLine(book.roots[0], line));
  return new Session(book, "test.sbk");
}

const value = (s: Session, state: number) => {
  const raw = s.book.evalsRaw(state);
  return raw.length ? decodeEval(raw[0]) : null;
};

describe("数字キーの展開", () => {
  const list = moves(["7g7f", 80], ["2g2f", 40], ["5g5f", -30], ["9g9f", null]);

  it("最善から n × 100 以内を良い順に。0 は最善だけ", () => {
    expect(pickExpansion(list, "mover", "x b -", 0)).toEqual(["7g7f"]);
    expect(pickExpansion(list, "mover", "x b -", 1)).toEqual(["7g7f", "2g2f"]);
    expect(pickExpansion(list, "mover", "x b -", 9)).toEqual(["7g7f", "2g2f", "5g5f"]);
  });

  it(".sbk の記録値は先手から見た値なので、後手番は小さい方が良い", () => {
    expect(pickExpansion(list, "stored", "x w -", 0)).toEqual(["5g5f"]);
  });

  it("選んだ局面に足す。Undo 1 回で戻り、選択は動かない", async () => {
    const s = sessionOf();
    const sfen = s.book.sfenOf(s.root);
    setReferenceBook(new ReferenceBook("t.ybb", "ybb", new FakeProbe(new Map([[sfen, moves(["7g7f", 80], ["2g2f", 40], ["5g5f", -200])]]))));
    await expandFromReference(s, 1);
    expect(s.book.moveCount(s.root)).toBe(2);
    expect(s.moves).toEqual([]);
    await expandFromReference(s, 9);
    expect(s.book.moveCount(s.root)).toBe(3);
    s.undo();
    s.undo();
    expect(s.book.moveCount(s.root)).toBe(0);
    setReferenceBook(null);
  });
});

describe("全局面の評価値の置き換え", () => {
  it("消してから書き足した分も含めて、Undo 1 回で戻る。Redo で書いた分に戻る", () => {
    const book = Book.create();
    const h = new History(book);
    const root = book.roots[0];
    const add = h.run(new AddLine(root, ["7g7f", "3c3d"]));
    const [, a, b] = add.states;
    h.run(new SetEvals(a, [{ value: 5, depth: 1, selDepth: 0, nodes: 0n, variation: "" }]));
    const c = h.run(new ReplaceAllEvals());
    expect(book.evalsRaw(a)).toEqual([]);
    c.write(book, b, [{ value: 7, depth: 2, selDepth: 0, nodes: 0n, variation: "" }]);
    h.undo();
    expect(c.active).toBe(false);
    expect(decodeEval(book.evalsRaw(a)[0]).value).toBe(5);
    expect(book.evalsRaw(b)).toEqual([]);
    h.redo();
    expect(book.evalsRaw(a)).toEqual([]);
    expect(decodeEval(book.evalsRaw(b)[0]).value).toBe(7);
  });
});

describe("ツリーに反映", () => {
  function setup() {
    const s = sessionOf(["7g7f", "3c3d", "2g2f"], ["2g2f", "3c3d", "7g7f"]);
    const root = s.root;
    const a = s.book.nextOf(root, 0);
    const a2 = s.book.nextOf(a, 0);
    const merged = s.book.nextOf(a2, 0);
    const sfen = (st: number) => s.book.sfenOf(st);
    const probe = new FakeProbe(
      new Map([
        [sfen(root), moves(["7g7f", 40], ["2g2f", 30])],
        [sfen(a), moves(["3c3d", 25])],
        [sfen(a2), moves(["2g2f", 10])],
      ]),
    );
    const ref = new ReferenceBook("t.ybb", "ybb", probe);
    setReferenceBook(ref);
    return { s, root, a, a2, merged, probe, ref };
  }

  it("開いただけでは何も書かない。押すと全部消してから、入る手の値を先手から見た値で書く", async () => {
    const { s, a, a2, merged, ref } = setup();
    const b = s.book.nextOf(s.root, 1);
    s.run(new SetEvals(b, [{ value: 999, depth: 1, selDepth: 0, nodes: 0n, variation: "" }]));
    expect(value(s, a)).toBe(null);
    const job = new EvalImport(s, ref);
    await job.run();
    expect(value(s, a)).toMatchObject({ value: 40, depth: 20, engineName: "t.ybb" });
    // 後手番の局面の手は符号を反転
    expect(value(s, a2)?.value).toBe(-25);
    expect(value(s, merged)?.value).toBe(10);
    // 閲覧定跡にある値で置き換わる
    expect(value(s, b)?.value).toBe(30);
    expect(s.modified).toBe(true);
    s.undo();
    expect(value(s, a)).toBe(null);
    expect(value(s, b)?.value).toBe(999);
    setReferenceBook(null);
  });

  it("閲覧定跡に無い局面の値も残さない", async () => {
    const { s, a2, ref } = setup();
    const leaf = s.book.nextOf(s.book.nextOf(s.root, 1), 0);
    s.run(new SetEvals(leaf, [{ value: 1, depth: 1, selDepth: 0, nodes: 0n, variation: "" }]));
    await new EvalImport(s, ref).run();
    expect(value(s, leaf)).toBe(null);
    expect(value(s, a2)).not.toBe(null);
    setReferenceBook(null);
  });

  it("途中で局面を動かせる。Undo で止まり、それ以上書かない", async () => {
    const { s, a, probe, ref } = setup();
    let open!: () => void;
    probe.gate = new Promise((r) => (open = r));
    const job = new EvalImport(s, ref);
    const done = job.run();
    s.goToMoves(["7g7f"]);
    expect(s.moves).toEqual(["7g7f"]);
    s.undo();
    open();
    await done;
    expect(value(s, a)).toBe(null);
    setReferenceBook(null);
  });

  it("閉じたら止まる。押せるのは 1 つだけ", async () => {
    const { s, probe } = setup();
    let open!: () => void;
    probe.gate = new Promise((r) => (open = r));
    startEvalImport(s);
    const job = evalImport.value!;
    startEvalImport(s);
    expect(evalImport.value).toBe(job);
    setReferenceBook(null);
    open();
    await new Promise((r) => setTimeout(r, 20));
    expect(evalImport.value).toBe(null);
    expect(referenceBook.value).toBe(null);
    expect(ui.message).toContain("閉じた");
    notify("");
  });

  it("ファイルが書き換えられたら止める", async () => {
    const { s, a2, ref } = setup();
    const orig = ref.lookup.bind(ref);
    let n = 0;
    ref.lookup = async (k: string) => {
      const r = await orig(k);
      if (++n === 1) ref.generation++;
      return r;
    };
    await new EvalImport(s, ref).run();
    expect(value(s, a2)).toBe(null);
    expect(ui.message).toContain("書き換え");
    setReferenceBook(null);
  });
});

describe("閲覧定跡を開いている間に手を足す", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  function open(s: Session, table: Array<[number, RefMove[]]>) {
    setReferenceBook(new ReferenceBook("t.ybb", "ybb", new FakeProbe(new Map(table.map(([st, m]) => [s.book.sfenOf(st), m])))));
  }

  it("足した手の値だけ入れる。Undo は 1 回で手と一緒に消え、Redo で戻る", async () => {
    const s = sessionOf();
    open(s, [[s.root, moves(["7g7f", 40])]]);
    s.play("7g7f");
    await tick();
    const next = s.book.nextOf(s.root, 0);
    expect(value(s, next)).toMatchObject({ value: 40, depth: 20, engineName: "t.ybb" });
    expect(s.history.depth).toBe(1);
    s.undo();
    expect(s.book.moveCount(s.root)).toBe(0);
    expect(value(s, next)).toBe(null);
    s.redo();
    expect(value(s, next)?.value).toBe(40);
    setReferenceBook(null);
  });

  it("引いてある局面 (候補手の表に出ている) の手は、待たずにその場で入れる (評価値なしで 1 回描かれない)", async () => {
    const s = sessionOf();
    open(s, [[s.root, moves(["7g7f", 40], ["2g2f", 30])]]);
    await referenceBook.value!.lookup(s.book.sfenOf(s.root));
    const revision = ui.revision;
    s.play("7g7f");
    // 待っていない: 同じ操作の中で入っている
    expect(value(s, s.book.nextOf(s.root, 0))?.value).toBe(40);
    expect(ui.revision).toBeGreaterThan(revision);
    expect(s.history.depth).toBe(1);
    // 足した先の局面はまだ引いていない: そこから足した手は、引けてから入る
    s.play("3c3d");
    const after = s.book.nextOf(s.book.nextOf(s.root, 0), 0);
    expect(value(s, after)).toBe(null);
    setReferenceBook(null);
  });

  describe("その場で入れた後で、ファイルが書き換えられていないか見に行く", () => {
    /** 開始局面からの手と、指した先の評価値を持つ .sbk の中身 */
    function sbkBytes(...list: Array<[string, number]>): Uint8Array {
      const book = Book.create();
      const h = new History(book);
      for (const [usi, v] of list) {
        const add = h.run(new AddLine(book.roots[0], [usi]));
        h.run(new SetEvals(add.states[1], [{ value: v, depth: 20, selDepth: 0, nodes: 0n, variation: "" }]));
      }
      return encodeSbk(bookToSbk(book).file);
    }
    /** 書き換えられるファイル (印と中身を差し替えられる) */
    function fakeFile(bytes: Uint8Array) {
      const file = {
        bytes,
        version: 1,
        stamps: 0,
        stamp: async () => {
          file.stamps++;
          return `${file.bytes.length}:${file.version}`;
        },
        open: async () => new Blob([file.bytes as BlobPart]),
        rewrite(next: Uint8Array) {
          file.bytes = next;
          file.version++;
        },
      };
      return file;
    }
    const settle = async () => {
      for (let i = 0; i < 10; i++) await tick();
    };

    it("書き換えられていたら引き直して、入れた値を置き換える。Undo は 1 回のまま", async () => {
      const s = sessionOf();
      const file = fakeFile(sbkBytes(["7g7f", 40], ["2g2f", 30]));
      const ref = await openReferenceBook("t.sbk", file);
      setReferenceBook(ref);
      await ref.lookup(s.book.sfenOf(s.root));
      // 同じ局面にとどまったまま、閲覧定跡が書き換えられた (だれも見に行っていない)
      file.rewrite(sbkBytes(["7g7f", 70], ["2g2f", 30]));
      s.play("7g7f");
      const next = s.book.nextOf(s.root, 0);
      // その場では、引いてあった値 (ちらつかせない)
      expect(value(s, next)?.value).toBe(40);
      await settle();
      expect(value(s, next)).toMatchObject({ value: 70, depth: 20, engineName: "t.sbk" });
      expect(s.history.depth).toBe(1);
      s.undo();
      expect(s.book.moveCount(s.root)).toBe(0);
      expect(value(s, next)).toBe(null);
      s.redo();
      expect(value(s, next)?.value).toBe(70);
      setReferenceBook(null);
    });

    it("書き換えで手が無くなっていたら、入れた値を消す。その間に利用者が書いた値は変えない", async () => {
      const s = sessionOf();
      const file = fakeFile(sbkBytes(["7g7f", 40], ["2g2f", 30]));
      const ref = await openReferenceBook("t.sbk", file);
      setReferenceBook(ref);
      await ref.lookup(s.book.sfenOf(s.root));
      file.rewrite(sbkBytes(["2g2f", 30]));
      s.play("7g7f");
      const a = s.book.nextOf(s.root, 0);
      expect(value(s, a)?.value).toBe(40);
      await settle();
      expect(value(s, a)).toBe(null);

      // もう 1 度書き換えて手を足し、見に行っている間に利用者が値を書く
      await ref.lookup(s.book.sfenOf(s.root));
      file.rewrite(sbkBytes(["2g2f", 55]));
      s.goToMoves([]);
      s.play("2g2f");
      const b = s.book.nextOf(s.root, 1);
      expect(value(s, b)?.value).toBe(30);
      s.run(new SetEvals(b, [{ value: 999, depth: 1, selDepth: 0, nodes: 0n, variation: "" }]));
      await settle();
      expect(value(s, b)?.value).toBe(999);
      setReferenceBook(null);
    });

    it("書き換えられていなければ、印を 1 回見るだけで何もしない (描き直さない)", async () => {
      const s = sessionOf();
      const file = fakeFile(sbkBytes(["7g7f", 40]));
      const ref = await openReferenceBook("t.sbk", file);
      setReferenceBook(ref);
      await ref.lookup(s.book.sfenOf(s.root));
      const stamps = file.stamps;
      s.play("7g7f");
      const revision = ui.revision;
      const generation = ref.generation;
      await settle();
      expect(file.stamps).toBe(stamps + 1);
      expect(ref.generation).toBe(generation);
      expect(ui.revision).toBe(revision);
      expect(value(s, s.book.nextOf(s.root, 0))?.value).toBe(40);
      setReferenceBook(null);
    });
  });

  it("後手番の局面の手は先手から見た値にする。閲覧定跡に無い手は空のまま", async () => {
    const s = sessionOf(["7g7f"]);
    const a = s.book.nextOf(s.root, 0);
    open(s, [[a, moves(["3c3d", 25])]]);
    s.goToMoves(["7g7f"]);
    s.play("3c3d");
    await tick();
    expect(value(s, s.book.nextOf(a, 0))?.value).toBe(-25);
    s.goToMoves(["7g7f"]);
    s.play("8c8d");
    await tick();
    expect(value(s, s.book.nextOf(a, 1))).toBe(null);
    setReferenceBook(null);
  });

  it("開いていなければ入れない。合流して既にある局面の値は変えない", async () => {
    const s = sessionOf(["7g7f", "3c3d", "2g2f"], ["2g2f", "3c3d"]);
    s.goToMoves(["7g7f"]);
    const a = s.book.nextOf(s.root, 0);
    s.play("8c8d");
    await tick();
    expect(value(s, s.book.nextOf(a, 1))).toBe(null);
    const b2 = s.book.nextOf(s.book.nextOf(s.root, 1), 0);
    open(s, [[b2, moves(["7g7f", 99])]]);
    s.goToMoves(["2g2f", "3c3d"]);
    s.play("7g7f");
    await tick();
    expect(value(s, s.book.nextOf(b2, 0))).toBe(null);
    setReferenceBook(null);
  });

  it("定跡に反映した手順にも入る", async () => {
    const s = sessionOf();
    const after = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w -";
    setReferenceBook(new ReferenceBook("t.ybb", "ybb", new FakeProbe(new Map([[s.book.sfenOf(s.root), moves(["7g7f", 40])], [after, moves(["3c3d", 25])]]))));
    await s.loadRecord("position startpos moves 7g7f 3c3d", true, async () => false);
    s.reflectRecord();
    await tick();
    await tick();
    const a = s.book.nextOf(s.root, 0);
    expect(value(s, a)?.value).toBe(40);
    expect(value(s, s.book.nextOf(a, 0))?.value).toBe(-25);
    s.undo();
    expect(s.book.moveCount(s.root)).toBe(0);
    setReferenceBook(null);
  });
});
