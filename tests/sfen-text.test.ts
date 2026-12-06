import { describe, expect, it } from "vitest";
import { bareSfen } from "../src/core/formats/sfenText";
import { HIRATE_SFEN } from "../src/core/shogi/board";

const AFTER_76 = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w -";

describe("局面だけの SFEN を見分ける", () => {
  it("SFEN・sfen …・position sfen …・startpos", () => {
    expect(bareSfen(`${AFTER_76} 2`)).toBe(`${AFTER_76} 2`);
    expect(bareSfen(AFTER_76)).toBe(`${AFTER_76} 1`);
    expect(bareSfen(`  sfen ${AFTER_76} 2\n`)).toBe(`${AFTER_76} 2`);
    expect(bareSfen(`position sfen ${AFTER_76} 2 moves`)).toBe(`${AFTER_76} 2`);
    expect(bareSfen("startpos")).toBe(`${HIRATE_SFEN} 1`);
    expect(bareSfen("position startpos")).toBe(`${HIRATE_SFEN} 1`);
  });

  it("指し手の付いたもの・棋譜・読めないものは null", () => {
    expect(bareSfen("position startpos moves 7g7f")).toBeNull();
    expect(bareSfen(`sfen ${AFTER_76} 2 moves 3c3d`)).toBeNull();
    expect(bareSfen("手数----指手---------消費時間--\n   1 ７六歩(77)")).toBeNull();
    expect(bareSfen("lnsgkgsnl/1r5b1/ppppppppp w -")).toBeNull();
    expect(bareSfen("")).toBeNull();
  });
});
