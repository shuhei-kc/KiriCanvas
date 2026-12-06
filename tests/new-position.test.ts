// 局面を指定して新規: 貼り付けた局面を開始局面にした定跡を作り、保存して開き直しても同じ開始局面になること。
import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { bareSfen } from "../src/core/formats/sfenText";
import { newSession } from "../src/ui/session";

// 角落ち (上手 = 後手番から)
const HANDICAP = "lnsgkgsnl/1r7/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1";

describe("局面を指定して新規", () => {
  it("何も渡さなければ平手の初期局面から", () => {
    expect(newSession().rootSfen).toBe("lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1");
  });

  it("貼り付けた形 (position sfen … / sfen … / 手数なし) を局面として読む", () => {
    expect(bareSfen(`position sfen ${HANDICAP}`)).toBe(HANDICAP);
    expect(bareSfen(`sfen ${HANDICAP.replace(/ 1$/, "")}`)).toBe(HANDICAP);
    expect(bareSfen(`position sfen ${HANDICAP} moves 3c3d`)).toBeNull();
    expect(bareSfen("これは局面ではない")).toBeNull();
  });

  it("その局面が開始局面になり、手を足して保存・開き直しても同じ", () => {
    const s = newSession(bareSfen(`position sfen ${HANDICAP}`)!);
    expect(s.rootSfen).toBe(HANDICAP);
    expect(s.book.stateCount).toBe(1);
    s.play("3c3d");
    const back = Book.fromSbkBytes(s.toSbkBytes());
    expect(back.roots.length).toBe(1);
    expect(back.rootSfen.get(back.roots[0])).toBe(HANDICAP);
    expect(back.moveCount(back.roots[0])).toBe(1);
  });
});
