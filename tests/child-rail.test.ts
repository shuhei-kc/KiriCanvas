import { describe, expect, it } from "vitest";
import { type RailInput, childRail, insertionIndex } from "../src/ui/childRail";

/** 子 (番号 = 本物の行) を、見える行の範囲 [top, bottom] で並べる */
function rail(rows: number[], top: number, bottom: number, extra: Partial<RailInput> = {}) {
  const taken = new Set(rows);
  return childRail({
    kids: rows,
    rowOf: (n) => n,
    isVisible: (n) => n >= top && n <= bottom,
    occupied: (r) => taken.has(r),
    parentRow: rows[0],
    topRow: top,
    bottomRow: bottom,
    ...extra,
  });
}

describe("候補レール", () => {
  it("見えている子は本物、画面外の子は見えている子のすぐ下の空いた行に候補順で", () => {
    const r = rail([0, 3, 40, 50], 0, 20);
    expect(r.map((s) => [s.row, s.ghost])).toEqual([
      [0, false],
      [3, false],
      [4, true],
      [5, true],
    ]);
  });

  it("上にはみ出た子は、見えている子のすぐ上に候補順で", () => {
    const r = rail([0, 1, 30, 31], 25, 40);
    expect(r.map((s) => [s.row, s.ghost])).toEqual([
      [28, true],
      [29, true],
      [30, false],
      [31, false],
    ]);
  });

  it("途中に本物のノードがある行は飛ばす", () => {
    const taken = new Set([0, 1, 2, 100, 101]);
    const r = rail([0, 100, 101], 0, 20, { occupied: (x) => taken.has(x) });
    expect(r.map((s) => s.row)).toEqual([0, 3, 4]);
  });

  it("画面に入りきらなければ画面の外まで続く (行は常に上から下へ増える)", () => {
    const r = rail([0, 100, 101, 102, 103], 0, 2);
    expect(r.map((s) => s.row)).toEqual([0, 1, 2, 3, 4]);
    expect(r.every((s, i) => i === 0 || s.row > r[i - 1].row)).toBe(true);
  });

  it("子が 1 つも見えないときは親の横から。下にはみ出すなら収まるよう上へ寄せる", () => {
    expect(rail([50, 51, 52], 0, 20, { parentRow: 5, isVisible: () => false }).map((s) => s.row)).toEqual([5, 6, 7]);
    expect(rail([50, 51, 52], 0, 20, { parentRow: 19, isVisible: () => false }).map((s) => s.row)).toEqual([18, 19, 20]);
  });
});

describe("入る場所", () => {
  it("動かしているノードの中心が、どの子の中心より下か", () => {
    expect(insertionIndex([10, 20, 30], 5)).toBe(0);
    expect(insertionIndex([10, 20, 30], 15)).toBe(1);
    expect(insertionIndex([10, 20, 30], 35)).toBe(3);
  });
});
