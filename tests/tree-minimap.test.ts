import { describe, expect, it } from "vitest";
import { MAX_ROWS_PER_PX, MAX_SCALE, MIN_BOX, mapBox, mapGeometry, mapToTree } from "../src/ui/treeMinimap";

// 本体の倍率 1 のときの大きさ (TreeRenderer と同じ)
const COL_W = 90;
const ROW_H = 25;
const size = (cols: number, rows: number) => ({ w: (cols - 1) * COL_W + 80, h: rows * ROW_H });
const MAX_W = 300;
const MAX_H = 400;

describe("ツリーの全体図の箱", () => {
  it("ツリーの形のまま縮める (縦長は細く高く、横長は低く広く)", () => {
    const tall = size(20, 2000);
    const a = mapBox(tall.w, tall.h, MAX_W, MAX_H, ROW_H);
    expect(a.height).toBe(MAX_H);
    expect(a.width).toBeLessThan(MAX_W / 2);
    expect(a.width / a.height).toBeCloseTo(tall.w / tall.h, 1);
    const wide = size(60, 20);
    const b = mapBox(wide.w, wide.h, MAX_W, MAX_H, ROW_H);
    expect(b.width).toBe(MAX_W);
    expect(b.height).toBeLessThan(MAX_H / 4);
    expect(b.width / b.height).toBeCloseTo(wide.w / wide.h, 0);
  });

  it("枠も本体の画面と同じ縦横比 (縦と横は同じ倍率)", () => {
    const t = size(100, 2000);
    const box = mapBox(t.w, t.h, MAX_W, MAX_H, ROW_H);
    const g = mapGeometry(t.w, t.h, box, { x: 0, y: 0 });
    expect(g).toMatchObject({ windowedX: false, windowedY: false });
    // 箱の真ん中 = ツリーの真ん中
    expect(mapToTree(g, box.width / 2, box.height / 2, t.w, t.h).x).toBeCloseTo(t.w / 2);
    expect(mapToTree(g, box.width / 2, box.height / 2, t.w, t.h).y).toBeCloseTo(t.h / 2);
    expect((900 * g.scale) / (600 * g.scale)).toBeCloseTo(1.5);
  });

  it("小さいツリーは引き伸ばしすぎず、押せる大きさは残す", () => {
    const t = size(6, 1);
    const box = mapBox(t.w, t.h, MAX_W, MAX_H, ROW_H);
    expect(box.scale).toBe(MAX_SCALE);
    expect(box.height).toBe(MIN_BOX);
    const g = mapGeometry(t.w, t.h, box, { x: 0, y: 0 });
    // ツリー (高さ 25 px → 3 px) は 16 px の箱の真ん中
    expect(g.top).toBeCloseTo(-(MIN_BOX / MAX_SCALE - t.h) / 2);
    expect(mapToTree(g, box.width / 2, MIN_BOX / 2, t.w, t.h).y).toBeCloseTo(t.h / 2);
    expect(mapToTree(g, 1000, 1000, t.w, t.h)).toEqual({ x: t.w, y: t.h });
  });

  it("大きいツリーは上限の大きさで、見ている所の周りだけ (1 px に 16 行まで。端では端に寄せる)", () => {
    const t = size(242, 200_000);
    const box = mapBox(t.w, t.h, MAX_W, MAX_H, ROW_H);
    expect(box.scale).toBeCloseTo(1 / (MAX_ROWS_PER_PX * ROW_H));
    expect(box.height).toBe(MAX_H);
    const g = mapGeometry(t.w, t.h, box, { x: 1000, y: 100_000 * ROW_H });
    expect(g.windowedY).toBe(true);
    expect(g.windowedX).toBe(false);
    expect(g.windowH / ROW_H).toBeCloseTo(MAX_H * MAX_ROWS_PER_PX);
    expect(g.top).toBeCloseTo(100_000 * ROW_H - g.windowH / 2);
    expect(mapToTree(g, 0, MAX_H / 2, t.w, t.h).y).toBeCloseTo(100_000 * ROW_H);
    expect(mapGeometry(t.w, t.h, box, { x: 0, y: 0 }).top).toBe(0);
    expect(mapGeometry(t.w, t.h, box, { x: 0, y: t.h }).top).toBeCloseTo(t.h - g.windowH);
  });

  it("横に大きいツリーは横も周りだけ", () => {
    const t = size(5000, 100);
    const box = mapBox(t.w, t.h, MAX_W, MAX_H, ROW_H);
    expect(box.width).toBe(MAX_W);
    const g = mapGeometry(t.w, t.h, box, { x: 200_000, y: 0 });
    expect(g.windowedX).toBe(true);
    expect(g.left).toBeCloseTo(200_000 - g.windowW / 2);
  });

  it("止めた範囲はそのまま使う (はみ出せば端に)", () => {
    const t = size(242, 200_000);
    const box = mapBox(t.w, t.h, MAX_W, MAX_H, ROW_H);
    const c = { x: 0, y: 100_000 * ROW_H };
    expect(mapGeometry(t.w, t.h, box, c, { left: 0, top: 5000 }).top).toBe(5000);
    expect(mapGeometry(t.w, t.h, box, c, { left: 0, top: -10 }).top).toBe(0);
    const g = mapGeometry(t.w, t.h, box, c, { left: 0, top: 1e12 });
    expect(g.top).toBeCloseTo(t.h - g.windowH);
  });
});
