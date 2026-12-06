import { openAsBlob } from "node:fs";
import { mkdtemp, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, SetEvals } from "../src/core/book/commands";
import { bookToSbk } from "../src/core/book/toSbk";
import { PagedSource } from "../src/core/formats/byteSource";
import { comparePacked, packSfen } from "../src/core/formats/packedSfen";
import { ReferenceBook, type ReferenceFile, openReferenceBook } from "../src/core/formats/referenceBook";
import { YaneDbBook, YbbBook, yaneMove16ToUsi } from "../src/core/formats/yaneBook";
import { decodeEval, encodeSbk } from "../src/core/sbk/codec";
import { HIRATE_SFEN, flipSfen } from "../src/core/shogi/board";
import { SAMPLE_SBK, readIfExists } from "./helpers";

const START = HIRATE_SFEN;
const AFTER_76 = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w -";

// やねうら王の move16 (テストのフィクスチャを作る側。読む側の yaneMove16ToUsi とは別に書く)
const sq = (s: string) => (Number(s[0]) - 1) * 9 + s.charCodeAt(1) - 97;
const move16 = (usi: string) =>
  usi[1] === "*"
    ? 0x4000 | (" PLNSBRG".indexOf(usi[0]) << 7) | sq(usi.slice(2))
    : (sq(usi.slice(0, 2)) << 7) | sq(usi.slice(2, 4)) | (usi.endsWith("+") ? 0x8000 : 0);

type Entry = { sfen: string; moves: Array<[usi: string, score: number, depth: number]> };

/** 人工の .ybb (ShogiHome storeYbbBook と同じ並び)。 */
function ybb(entries: Entry[], depth = true): Uint8Array {
  const sorted = entries.map((e) => ({ ...e, packed: packSfen(e.sfen) })).sort((a, b) => comparePacked(a.packed, b.packed));
  const size = depth ? 6 : 4;
  const base = 32 + sorted.length * 44;
  const bytes = new Uint8Array(base + entries.reduce((n, e) => n + e.moves.length * size, 0));
  bytes.set(new TextEncoder().encode("YANE-BINBOOK-V1\0"));
  const v = new DataView(bytes.buffer);
  v.setBigUint64(16, BigInt(sorted.length), true);
  v.setBigUint64(24, depth ? 1n : 0n, true);
  let off = 0;
  sorted.forEach((e, i) => {
    const at = 32 + i * 44;
    bytes.set(e.packed, at);
    v.setBigUint64(at + 32, BigInt(off), true);
    v.setUint16(at + 40, 1, true);
    v.setUint16(at + 42, e.moves.length, true);
    for (const [usi, score, d] of e.moves) {
      v.setUint16(base + off, move16(usi), true);
      v.setInt16(base + off + 2, score, true);
      if (depth) v.setUint16(base + off + 4, d, true);
      off += size;
    }
  });
  return bytes;
}

/** 人工のやねうら王 .db (局面の文字列順)。 */
function yaneDb(entries: Entry[], { crlf = false, bom = false } = {}): Uint8Array {
  const nl = crlf ? "\r\n" : "\n";
  const lines = ["#YANEURAOU-DB2016 1.00"];
  for (const e of [...entries].sort((a, b) => (a.sfen < b.sfen ? -1 : 1))) {
    lines.push(`sfen ${e.sfen} 17`);
    lines.push("#局面のコメント");
    for (const [usi, score, depth] of e.moves) lines.push(`${usi} none ${score} ${depth} 3`);
  }
  return new TextEncoder().encode((bom ? "﻿" : "") + lines.join(nl) + nl);
}

const blob = (bytes: Uint8Array) => new Blob([bytes as BlobPart]);

describe("PackedSfen", () => {
  it("旧 KiriCompass の ybb_book.py の出力と一致する (成駒・持駒・駒落ち・玉だけ)", () => {
    // 旧版 Python 実装で作った固定値 (公開の人工局面のみ)
    const cases: Array<[string, string]> = [
      [START, "58a451220ceb67227e9653221caf447824c22b119e53221ceb6f223e9651220c"],
      ["lnsgkgsnl/1r5b1/p1ppppppp/1p7/9/2P4P1/PP1PPPP1P/1B5R1/LNSGKGSNL w -", "59a451220ceb67127e9653221caf447824c22b119e53121cebaf243e9651220c"],
      ["4k4/9/9/3+B5/9/5+r3/9/9/4K4 b RGSNLPbg2s2n2l3p", "5824000000807f00f0050000008050c6f9908cb1d639ef5392244992a4d4d6de"],
      ["9/9/9/9/4k4/9/9/9/4K4 w -", "59280000000000000000008024499224499294524aadb5b6d65a7beffd7afd7e"],
    ];
    for (const [sfen, hex] of cases) expect(Buffer.from(packSfen(sfen)).toString("hex")).toBe(hex);
  });
});

describe("やねうら王 move16", () => {
  it("移動・成り・打つ手を USI にする", () => {
    for (const usi of ["7g7f", "8h2b+", "P*5e", "G*1a", "R*9i", "1a1b"]) expect(yaneMove16ToUsi(move16(usi))).toBe(usi);
    expect(yaneMove16ToUsi(0x7f)).toBeNull();
  });
});

describe(".ybb", () => {
  const entries: Entry[] = [
    { sfen: START, moves: [["2g2f", 45, 28], ["7g7f", -20, 20]] },
    { sfen: AFTER_76, moves: [["8c8d", 30, 24], ["3c3d", 12, 0]] },
  ];

  it("評価値と深さを読む。深さ 0 と深さの無い形式は null", async () => {
    const book = await YbbBook.open(new PagedSource(blob(ybb(entries))));
    expect(await book.probe(START)).toEqual([
      { usi: "2g2f", score: 45, depth: 28 },
      { usi: "7g7f", score: -20, depth: 20 },
    ]);
    expect((await book.probe(AFTER_76))![1]).toEqual({ usi: "3c3d", score: 12, depth: null });
    const flat = await YbbBook.open(new PagedSource(blob(ybb(entries, false))));
    expect(await flat.probe(START)).toEqual([
      { usi: "2g2f", score: 45, depth: null },
      { usi: "7g7f", score: -20, depth: null },
    ]);
    expect(await book.probe("lnsgkgsnl/1r5b1/ppppppppp/9/9/7P1/PPPPPPP1P/1B5R1/LNSGKGSNL w -")).toBeNull();
  });

  it("多数の局面でも全部は読まない (読むのはヘッダーと二分探索のページだけ)", async () => {
    // 2 万局面: 平手から歩を 1 枚ずつ動かした局面の代わりに、持駒の枚数違いの人工局面を並べる
    const many: Entry[] = [];
    for (let i = 0; i < 20000; i++) {
      const p = (i % 9) + 1;
      const l = Math.floor(i / 9) % 4;
      const s = Math.floor(i / 36) % 4;
      const n = Math.floor(i / 144) % 4;
      const g = Math.floor(i / 576) % 4;
      const b = Math.floor(i / 2304) % 3;
      const r = Math.floor(i / 6912) % 3;
      const hand = [r && `${r > 1 ? r : ""}R`, b && `${b > 1 ? b : ""}B`, g && `${g > 1 ? g : ""}G`, s && `${s > 1 ? s : ""}S`, n && `${n > 1 ? n : ""}N`, l && `${l > 1 ? l : ""}L`, `${p > 1 ? p : ""}P`]
        .filter(Boolean)
        .join("");
      many.push({ sfen: `4k4/9/9/9/9/9/9/9/4K4 b ${hand}`, moves: [["5i5h", i, 10]] });
    }
    const bytes = ybb(many);
    const src = new PagedSource(blob(bytes));
    const book = await YbbBook.open(src);
    expect(await book.probe(many[12345].sfen)).toEqual([{ usi: "5i5h", score: 12345, depth: 10 }]);
    expect(src.stats.bytes).toBeLessThan(bytes.length / 2);
  });

  it("壊れたファイルは開けない", async () => {
    await expect(YbbBook.open(new PagedSource(blob(new Uint8Array(40))))).rejects.toThrow();
    const broken = ybb(entries).slice(0, 60);
    await expect(YbbBook.open(new PagedSource(blob(broken)))).rejects.toThrow();
  });
});

describe("やねうら王 .db (テキスト)", () => {
  const entries: Entry[] = [
    { sfen: START, moves: [["2g2f", 45, 28], ["7g7f", -20, 20]] },
    { sfen: AFTER_76, moves: [["8c8d", 30, 24]] },
    { sfen: "4k4/9/9/9/9/9/9/9/4K4 b B", moves: [["B*5e", 0, 1]] },
    { sfen: "4k4/9/9/9/9/9/9/9/4K4 b BP", moves: [["P*5e", 7, 2]] },
  ];

  it("局面を二分探索で引く (CRLF・BOM・持駒の前方一致も)", async () => {
    for (const opts of [{}, { crlf: true }, { bom: true, crlf: true }]) {
      const book = await YaneDbBook.open(new PagedSource(blob(yaneDb(entries, opts)), 64));
      for (const e of entries) {
        expect(await book.probe(e.sfen)).toEqual(e.moves.map(([usi, score, depth]) => ({ usi, score, depth })));
      }
      expect(await book.probe("4k4/9/9/9/9/9/9/9/4K4 b P")).toBeNull();
      expect(await book.probe("4k4/9/9/9/9/9/9/9/4K4 w -")).toBeNull();
    }
  });

  it("評価値・深さが none なら null", async () => {
    const text = `#YANEURAOU-DB2016 1.00\nsfen ${START} 1\n7g7f none none none 1\n`;
    const book = await YaneDbBook.open(new PagedSource(blob(new TextEncoder().encode(text))));
    expect(await book.probe(START)).toEqual([{ usi: "7g7f", score: null, depth: null }]);
  });

  it("SQLite などほかの .db は開けない", async () => {
    await expect(YaneDbBook.open(new PagedSource(blob(new TextEncoder().encode("SQLite format 3\0"))))).rejects.toThrow(/やねうら王/);
  });
});

describe("閲覧定跡", () => {
  it("直接の局面に手があれば反転は引かない。無いときだけ反転して手を戻す", async () => {
    const mirrored = flipSfen(AFTER_76); // 先手番の局面
    const onlyFlipped = await openReferenceBook("a.ybb", blob(ybb([{ sfen: mirrored, moves: [["7g7f", -80, 24]] }])));
    expect(await onlyFlipped.lookup(`${AFTER_76} 2`)).toEqual({ moves: [{ usi: "3c3d", score: -80, depth: 24 }], flipped: true });
    const both = await openReferenceBook(
      "b.db",
      blob(yaneDb([{ sfen: AFTER_76, moves: [["8c8d", 12, 30]] }, { sfen: mirrored, moves: [["7g7f", -80, 24]] }])),
    );
    expect(await both.lookup(AFTER_76)).toEqual({ moves: [{ usi: "8c8d", score: 12, depth: 30 }], flipped: false });
    expect(await both.lookup(START)).toBeNull();
    // 一度引いた局面は同期で返る
    expect(both.peek(AFTER_76)?.moves[0].usi).toBe("8c8d");
    expect(both.peek(START)).toBeNull();
    expect(both.peek(mirrored)).toBeUndefined();
  });

  it("同じ局面を同時に引いても読むのは 1 回", async () => {
    const book = await openReferenceBook("c.ybb", blob(ybb([{ sfen: START, moves: [["2g2f", 1, 1]] }])));
    const [a, b] = await Promise.all([book.lookup(START), book.lookup(`${START} 1`)]);
    expect(a).toBe(b);
  });

  it(".sbk は到達局面の最初の解析 (ツリーと同じ) を出し、反転は引かない", async () => {
    const book = Book.create();
    const root = book.roots[0];
    new AddLine(root, ["2g2f", "8c8d"]).apply(book);
    new AddLine(root, ["7g7f"]).apply(book);
    const s26 = book.nextOf(root, book.findMove(root, "2g2f"));
    const ev = (value: number, depth: number) => ({ value, depth, selDepth: depth, nodes: 0n, variation: "" });
    new SetEvals(s26, [ev(30, 10), ev(55, 24), ev(40, 18)]).apply(book);
    const bytes = encodeSbk(bookToSbk(book).file);
    const ref = await openReferenceBook("d.sbk", blob(bytes));
    expect(ref.scoreView).toBe("stored");
    expect(await ref.lookup(START)).toEqual({
      moves: [
        { usi: "2g2f", score: 30, depth: 10 },
        { usi: "7g7f", score: null, depth: null },
      ],
      flipped: false,
    });
    expect(await ref.lookup(flipSfen(AFTER_76))).toBeNull();
  });

  it(".sbk を読むだけの形 (BookLookup) で引いた結果は、Book で引いた結果と同じ", () => {
    // サンプルの定跡のいくつかの局面に解析を付けて保存したもの
    const edit = Book.fromSbkBytes(readIfExists(SAMPLE_SBK)!);
    let k = 0;
    edit.forEachPosition((state) => {
      if (k++ % 3 === 0) return;
      const n = 1 + (k % 2);
      new SetEvals(
        state,
        Array.from({ length: n }, (_, j) => ({ value: (k * 37 + j) % 4001 - 2000, depth: (k + j) % 40, selDepth: 0, nodes: BigInt(k), variation: "7g7f 3c3d", engineName: "e" })),
      ).apply(edit);
    });
    const bytes = encodeSbk(bookToSbk(edit).file);
    const book = Book.fromSbkBytes(bytes);
    const lookup = Book.fromSbkBytes(bytes).toLookup();
    expect(lookup.stateCount).toBe(book.stateCount);
    let seen = 0;
    let withEval = 0;
    book.forEachPosition((state, board) => {
      const sfen = board.sfen();
      const s = lookup.findStateBySfen(sfen);
      expect(s).toBe(book.findStateBySfen(sfen));
      expect(s).toBe(state);
      expect(lookup.moveCount(s)).toBe(book.moveCount(state));
      for (let i = 0; i < book.moveCount(state); i++) {
        expect(lookup.nextOf(s, i)).toBe(book.nextOf(state, i));
        expect(lookup.usiOf(s, i)).toBe(book.usiOf(state, i));
      }
      const raw = book.evalsRaw(state);
      const want = raw.length ? decodeEval(raw[0]) : null;
      expect(lookup.firstEval(s)).toEqual(want ? { value: want.value, depth: want.depth } : null);
      if (want) withEval++;
      seen++;
    });
    // サンプルの全局面を引き、その 3 分の 2 ほどに解析がある
    expect(seen).toBe(book.stateCount);
    expect(withEval).toBeGreaterThan(seen / 2);
    expect(lookup.findStateBySfen("4k4/9/9/9/9/9/9/9/4K4 b -")).toBe(-1);
    expect(lookup.moveCount(-1)).toBe(0);
    expect(lookup.firstEval(-1)).toBeNull();
    // 編集した定跡は、読むだけの形にできない (足した手が入らないので)
    new AddLine(edit.roots[0], ["1g1f", "1c1d", "1f1e"]).apply(edit);
    expect(() => edit.toLookup()).toThrow();
    expect(() => Book.create().toLookup()).toThrow();
  });

  it("対応していない形式は開けない", async () => {
    await expect(openReferenceBook("x.bin", blob(new Uint8Array(4)))).rejects.toThrow(/\.ybb/);
  });
});

describe("閲覧定跡のファイルの書き換え (旧版と同じく更新時刻と大きさを見て開き直す)", () => {
  const A: Entry[] = [{ sfen: START, moves: [["2g2f", 45, 28]] }];
  const B: Entry[] = [{ sfen: START, moves: [["7g7f", -7, 33]] }];

  /** 書き換えられるファイル */
  function changing(bytes: Uint8Array) {
    const f = {
      bytes,
      stamp: 1,
      opens: 0,
      write(b: Uint8Array) {
        f.bytes = b;
        f.stamp++;
      },
      file: {
        stamp: async () => `s${f.stamp}`,
        open: async () => {
          f.opens++;
          return blob(f.bytes);
        },
      },
    };
    return f;
  }

  it("書き換わったら開き直し、前の結果を捨てて新しい中身を引く", async () => {
    const f = changing(ybb(A));
    const book = await openReferenceBook("a.ybb", f.file);
    book.checkInterval = 0;
    let changed = 0;
    book.onChanged = () => changed++;
    expect((await book.lookup(START))?.moves[0].usi).toBe("2g2f");
    expect(await book.refresh()).toBe(false);
    f.write(ybb(B));
    expect(await book.refresh()).toBe(true);
    expect(changed).toBe(1);
    expect(book.generation).toBe(1);
    expect(book.peek(START)).toBeUndefined();
    expect((await book.lookup(START))?.moves).toEqual([{ usi: "7g7f", score: -7, depth: 33 }]);
    expect(await book.refresh()).toBe(false);
  });

  it("引くときにも確かめる (キャッシュ済みの局面でも古い値を返さない)", async () => {
    const f = changing(ybb(A));
    const book = await openReferenceBook("a.ybb", f.file);
    book.checkInterval = 0;
    await book.lookup(START);
    f.write(ybb(B));
    expect((await book.lookup(START))?.moves[0].usi).toBe("7g7f");
  });

  it("書き込み中で壊れていたら読めないと返し、同じ印では繰り返さない。書き終われば戻る", async () => {
    const f = changing(ybb(A));
    const book = await openReferenceBook("a.ybb", f.file);
    book.checkInterval = 0;
    let changed = 0;
    book.onChanged = () => changed++;
    f.write(ybb(B).slice(0, 40));
    await expect(book.lookup(START)).rejects.toThrow();
    const opens = f.opens;
    for (let i = 0; i < 5; i++) await expect(book.lookup(START)).rejects.toThrow();
    expect(f.opens).toBe(opens);
    expect(changed).toBe(1);
    f.write(ybb(B));
    expect((await book.lookup(START))?.moves[0].usi).toBe("7g7f");
    expect(changed).toBe(2);
  });

  it("「再試行」は同じ印でも開き直す", async () => {
    const f = changing(ybb(B).slice(0, 40));
    f.bytes = ybb(A);
    const book = await openReferenceBook("a.ybb", f.file);
    const opens = f.opens;
    await book.retry();
    expect(f.opens).toBe(opens + 1);
  });

  it("読んでいる途中で書き換わっても、開き直して引き直す", async () => {
    const f = changing(ybb(A));
    const book = await openReferenceBook("a.ybb", f.file);
    book.checkInterval = 60_000; // 確かめる間隔の内でも
    const inner = (book as unknown as { book: { probe(s: string): Promise<unknown> } }).book;
    const original = inner.probe.bind(inner);
    let first = true;
    inner.probe = async (s) => {
      if (first) {
        first = false;
        f.write(ybb(B));
        throw new DOMException("changed", "NotReadableError");
      }
      return original(s);
    };
    expect((await book.lookup(START))?.moves[0].usi).toBe("7g7f");
  });

  it("開き直せないファイル (ふつうのファイル選択) は、開き直すよう伝える", async () => {
    const stale = {
      size: 4096,
      slice: () => ({ arrayBuffer: async () => { throw new DOMException("changed", "NotReadableError"); } }),
    };
    const book = new ReferenceBook("a.ybb", "ybb", await YbbBook.open(new PagedSource(blob(ybb(A)))));
    (book as unknown as { book: unknown }).book = { probe: async () => { await stale.slice().arrayBuffer(); return null; } };
    await expect(book.lookup(START)).rejects.toThrow(/開き直して/);
  });

  it("実際のファイルを置き換え・上書きしても追える", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kiricanvas-"));
    try {
      const path = join(dir, "book.ybb");
      await writeFile(path, ybb(A));
      const file: ReferenceFile = {
        stamp: async () => {
          const s = await stat(path);
          return `${s.size}:${s.mtimeMs}`;
        },
        open: () => openAsBlob(path),
      };
      const book = await openReferenceBook("book.ybb", file);
      book.checkInterval = 0;
      expect((await book.lookup(START))?.moves[0].usi).toBe("2g2f");
      // 実際の書き換えは前の書き込みから時間が経っている。テストでは続けて書くので、更新時刻をずらしてそれを再現する
      // (Linux などでは更新時刻の刻みが数 ms あり、同じ大きさのファイルを同じ刻みの中で置き換えると見分けられない)
      const later = async (seconds: number) => {
        const t = new Date(Date.now() + seconds * 1000);
        await utimes(path, t, t);
      };
      // 別名で作って置き換える (定跡ツールの書き出しと同じ)
      await writeFile(join(dir, "tmp"), ybb(B));
      await rename(join(dir, "tmp"), path);
      await later(1);
      expect((await book.lookup(START))?.moves[0].usi).toBe("7g7f");
      // その場で上書きする (大きさも変える)
      await writeFile(path, ybb([...A, { sfen: AFTER_76, moves: [["8c8d", 1, 2]] }]));
      await later(2);
      expect((await book.lookup(START))?.moves[0].usi).toBe("2g2f");
      expect((await book.lookup(AFTER_76))?.moves[0].usi).toBe("8c8d");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
