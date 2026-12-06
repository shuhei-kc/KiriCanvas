import { describe, expect, it } from "vitest";
import { placeInside } from "../src/ui/layout";

describe("浮かせた欄を入れ物の中に寄せる", () => {
  const box = { x: 900, y: 500, w: 400, h: 300 };

  it("全体が見えるように寄せる (大きさは変えない)", () => {
    expect(placeInside(box, { w: 1000, h: 700 }, true)).toEqual({ x: 600, y: 400 });
    // 収まっていれば動かさない
    expect(placeInside({ ...box, x: 100, y: 50 }, { w: 1000, h: 700 }, true)).toEqual({ x: 100, y: 50 });
    // 入れ物より大きければ左上をそろえる
    expect(placeInside(box, { w: 300, h: 200 }, true)).toEqual({ x: 0, y: 0 });
  });

  it("端からはみ出させて置いた箱は、掴める所 (幅 120・高さ 40) を残すだけ", () => {
    expect(placeInside(box, { w: 1000, h: 700 }, false)).toEqual({ x: 880, y: 500 });
    expect(placeInside(box, { w: 600, h: 400 }, false)).toEqual({ x: 480, y: 360 });
  });
});
