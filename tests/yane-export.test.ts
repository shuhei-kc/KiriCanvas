// やねうら王形式への書き出し: 書いたものを読み込み側 (yaneBook.ts) で引いて確かめる。

import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, History, SetEvals, SetMoveProps } from "../src/core/book/commands";
import { pathFromRoot, resolvePath } from "../src/core/book/path";
import { PagedSource } from "../src/core/formats/byteSource";
import { YaneDbBook, YbbBook, yaneMove16ToUsi } from "../src/core/formats/yaneBook";
import { exportYaneuraOu, usiToYaneMove16 } from "../src/core/formats/yaneExport";
import { bookToSbk } from "../src/core/book/toSbk";
import { encodeSbk } from "../src/core/sbk/codec";
import { HIRATE_SFEN } from "../src/core/shogi/board";

const START = HIRATE_SFEN;
const AFTER_76 = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w -";

const evalOf = (value: number, depth: number) => ({ value, depth, selDepth: depth, nodes: 0n, variation: "" });

/** 開始局面: ▲7六歩 (重み 3)・▲2六歩 (重み 1)・▲5六歩 (重み 0 = 無効)。▲7六歩の後: △3四歩 */
function sample(): Book {
  const book = Book.create();
  const h = new History(book);
  const root = book.roots[0];
  h.run(new AddLine(root, ["7g7f", "3c3d", "2g2f"]));
  h.run(new AddLine(root, ["2g2f"]));
  h.run(new AddLine(root, ["5g5f"]));
  h.run(new SetMoveProps(root, "7g7f", { weight: 3 }));
  h.run(new SetMoveProps(root, "5g5f", { weight: 0 }));
  const at = (moves: string[]) => resolvePath(book, pathFromRoot(book, root, moves)).states.at(-1)!;
  // 解析結果は先手から見た値として記録してある (仮の約束)
  h.run(new SetEvals(at(["7g7f"]), [evalOf(120, 20)]));
  h.run(new SetEvals(at(["7g7f", "3c3d"]), [evalOf(80, 18)]));
  return book;
}

const open = async (bytes: Uint8Array, format: "db" | "ybb") => {
  const src = new PagedSource(new Blob([bytes as BlobPart]));
  return format === "db" ? YaneDbBook.open(src) : YbbBook.open(src);
};

describe("やねうら王形式への書き出し", () => {
  it("move16 の変換は読み込み側の逆", () => {
    for (const usi of ["7g7f", "8h2b+", "P*5e", "B*4d", "1a1b", "9i9h+", "R*1a"]) expect(yaneMove16ToUsi(usiToYaneMove16(usi))).toBe(usi);
  });

  for (const format of ["db", "ybb"] as const) {
    it(`${format}: 手・応手・出現数・評価値 (指す側から見た値) を書き、重み 0 の手は書かない`, async () => {
      const r = exportYaneuraOu(sample(), { side: "both", format });
      const book = await open(r.bytes, format);
      const start = await book.probe(START);
      expect(start?.map((m) => m.usi).sort()).toEqual(["2g2f", "7g7f"]);
      const m76 = start!.find((m) => m.usi === "7g7f")!;
      // ▲7六歩の後の局面の値 +120 (先手から見た値) → 先手が指す手なので +120
      expect(m76.score).toBe(120);
      expect(m76.depth).toBe(20);
      const after = await book.probe(AFTER_76);
      // △3四歩の後の値 +80 (先手から見た値) → 後手が指す手なので -80
      expect(after?.[0]).toMatchObject({ usi: "3c3d", score: -80, depth: 18 });
      expect(r.positions).toBe(3);
      // 深さの分からない手: ▲2六歩 (開始局面)・▲2六歩 (△3四歩の後)。▲7六歩・△3四歩は深さあり
      expect(r.depthUnknown).toBe(2);
      // 分からない手は既定の深さ 32
      const m26 = start!.find((m) => m.usi === "2g2f")!;
      expect(m26.depth).toBe(32);
    });
  }

  it("db: 出現数は重み、応手は指した先の第 1 候補、評価値が無ければ none、深さが分からなければ 32", () => {
    const text = new TextDecoder().decode(exportYaneuraOu(sample(), { side: "both", format: "db" }).bytes);
    expect(text.startsWith("#YANEURAOU-DB2016 1.00\n")).toBe(true);
    expect(text).toContain(`sfen ${START} 1\n`);
    expect(text).toContain("7g7f 3c3d 120 20 3\n");
    expect(text).toContain("2g2f none none 32 1\n");
    expect(text).not.toContain("5g5f");
    // 局面は手数を除いた SFEN の文字列順
    const sfens = text.split("\n").filter((l) => l.startsWith("sfen ")).map((l) => l.split(" ").slice(1, 4).join(" "));
    expect(sfens).toEqual([...sfens].sort());
  });

  it("深さの分からない手 (記録が無い・記録の深さが 0) の深さを選べる。すべて上書きもできる", async () => {
    const book = sample();
    const h = new History(book);
    const after26 = resolvePath(book, pathFromRoot(book, book.roots[0], ["2g2f"])).states.at(-1)!;
    h.run(new SetEvals(after26, [evalOf(-30, 0)]));
    const db = (o: object) => new TextDecoder().decode(exportYaneuraOu(book, { side: "both", format: "db", ...o }).bytes);
    // 記録の深さ 0 も分からない手として扱う (評価値は記録どおり)
    expect(db({ unknownDepth: 478 })).toContain("2g2f none -30 478 1\n");
    expect(db({ unknownDepth: 478 })).toContain("7g7f 3c3d 120 20 3\n");
    expect(db({ unknownDepth: 0 })).toContain("2g2f none none 0 1\n");
    // 上書き: 記録のある手も同じ深さ
    const over = db({ depthOverride: 478 });
    expect(over).toContain("7g7f 3c3d 120 478 3\n");
    expect(over).toContain("2g2f none -30 478 1\n");
    const ybb = await open(exportYaneuraOu(book, { side: "both", format: "ybb", depthOverride: 478 }).bytes, "ybb");
    expect((await ybb.probe(START))?.map((m) => m.depth)).toEqual([478, 478]);
  });

  it(".sbk に保存して開き直した評価値も書き出しに出る (深さ 0 の記録は深さの分からない手)", () => {
    const made = Book.create();
    const h = new History(made);
    const root = made.roots[0];
    h.run(new AddLine(root, ["7g7f", "3c3d"]));
    h.run(new AddLine(root, ["7g7f", "8c8d"]));
    h.run(new AddLine(root, ["2g2f"]));
    const at = (moves: string[]) => resolvePath(made, pathFromRoot(made, root, moves)).states.at(-1)!;
    h.run(new SetEvals(at(["7g7f"]), [evalOf(50, 0)]));
    h.run(new SetEvals(at(["7g7f", "3c3d"]), [evalOf(-1, 0)]));
    h.run(new SetEvals(at(["7g7f", "8c8d"]), [evalOf(40, 0)]));
    h.run(new SetEvals(at(["2g2f"]), [evalOf(-1, 0)]));
    const book = Book.fromSbkBytes(encodeSbk(bookToSbk(made).file));
    const text = new TextDecoder().decode(exportYaneuraOu(book, { side: "both", format: "db" }).bytes);
    // 先手の手は記録のまま、後手の手は符号を反転。深さは分からないので 32
    expect(text).toContain("7g7f 3c3d 50 32 1\n");
    expect(text).toContain("2g2f none -1 32 1\n");
    expect(text).toContain("3c3d none 1 32 1\n");
    expect(text).toContain("8c8d none -40 32 1\n");
  });

  it("手番を選ぶ: 先手だけ・後手だけ", async () => {
    const black = await open(exportYaneuraOu(sample(), { side: "black", format: "ybb" }).bytes, "ybb");
    expect(await black.probe(START)).not.toBeNull();
    expect(await black.probe(AFTER_76)).toBeNull();
    const white = await open(exportYaneuraOu(sample(), { side: "white", format: "db" }).bytes, "db");
    expect(await white.probe(START)).toBeNull();
    expect((await white.probe(AFTER_76))?.[0].usi).toBe("3c3d");
  });
});
