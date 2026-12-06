import { describe, expect, it } from "vitest";
import { arrowMoves, arrowNormal, arrowSlots, overlapping } from "../src/ui/boardArrows";
import type { CandidateRow } from "../src/ui/referenceRows";

const row = (usi: string, o: Partial<CandidateRow>): CandidateRow => ({
  usi,
  label: usi,
  inBook: false,
  disabled: false,
  inReference: false,
  score: null,
  sortScore: null,
  engine: null,
  depth: null,
  count: null,
  rate: null,
  winRate: null,
  ...o,
});

describe("矢印を出す手", () => {
  const rows = [
    row("a", { sortScore: 50, count: 90, rate: 90 }),
    row("b", { sortScore: 80, count: 9, rate: 9.9 }),
    row("c", { sortScore: 80, count: 10, rate: 10 }),
    row("d", { count: 30, rate: 30 }),
  ];

  it("評価値優先は評価値だけ。最善と同じ値の手だけ", () => {
    expect(arrowMoves(rows, "score").sort()).toEqual(["b", "c"]);
    expect(arrowMoves([row("x", { count: 5, rate: 100 })], "score")).toEqual([]);
  });

  it("前例数優先は選択率 10% 以上。前例の多い順", () => {
    expect(arrowMoves(rows, "count")).toEqual(["a", "d", "c"]);
  });
});

describe("重なった矢印のずらし方", () => {
  const seg = (x1: number, y1: number, x2: number, y2: number) => ({ x1, y1, x2, y2 });

  it("同じ線の上で重なるときだけ重なりと見る", () => {
    expect(overlapping(seg(0, 0, 0, 10), seg(0, 2, 0, 4))).toBe(true);
    expect(overlapping(seg(0, 0, 0, 10), seg(0, 10, 0, 2))).toBe(true);
    expect(overlapping(seg(0, 0, 0, 10), seg(0, 10, 0, 20))).toBe(false);
    expect(overlapping(seg(0, 0, 0, 10), seg(1, 0, 1, 10))).toBe(false);
    expect(overlapping(seg(0, 0, 10, 10), seg(0, 0, 10, 0))).toBe(false);
  });

  it("成・不成のように同じ線: 2 番目は片側、3 番目は逆側、4 番目は片側のさらに外", () => {
    const s = seg(0, 0, 0, 10);
    expect(arrowSlots([s, s])).toEqual([0, 1]);
    expect(arrowSlots([s, s, s, s, s])).toEqual([0, 1, -1, 2, -2]);
  });

  it("重ならない矢印はずらさない", () => {
    expect(arrowSlots([seg(0, 0, 0, 5), seg(3, 0, 3, 5), seg(0, 5, 0, 9)])).toEqual([0, 0, 0]);
  });

  it("同じ線の飛車の 2 マスと 4 マス、逆向きの手も重なりとして扱う", () => {
    expect(arrowSlots([seg(0, 0, 0, 4), seg(0, 0, 0, 2), seg(0, 3, 0, 1)])).toEqual([0, 1, -1]);
  });

  it("線の向きによらず、ずらす向きは同じ側", () => {
    expect(arrowNormal(seg(0, 0, 0, 10))).toEqual(arrowNormal(seg(0, 10, 0, 0)));
    expect(arrowNormal(seg(0, 0, 10, 0))).toEqual(arrowNormal(seg(10, 0, 0, 0)));
  });
});

describe("エンジン順の矢印", () => {
  it("エンジンの値 (指す側から見た値) だけで決める。値の無い手は出さない", () => {
    const rows = [
      row("7g7f", { engine: { text: "-30", sort: 30, depth: 20 }, count: 10 }),
      row("2g2f", { engine: { text: "-30", sort: 30, depth: 20 }, count: 50 }),
      row("6i7h", { engine: { text: "-10", sort: 10, depth: 20 }, count: 500 }),
      row("5g5f", { count: 900, sortScore: 999 }),
    ];
    expect(arrowMoves(rows, "engine")).toEqual(["2g2f", "7g7f"]);
    expect(arrowMoves([row("5g5f", { count: 900 })], "engine")).toEqual([]);
  });
});
