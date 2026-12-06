import { describe, expect, it } from "vitest";
import { Position } from "tsshogi";
import { decodeSbk } from "../src/core/sbk/codec";
import { applySbkMove, encodeSbkMove, sbkMoveToUsi } from "../src/core/sbk/move";
import { Board, boardKeyHi, boardKeyLo, flipSfen, flipUsi } from "../src/core/shogi/board";
import { SAMPLE_SBK, readIfExists } from "./helpers";

describe("局面ハッシュ", () => {
  it("上位 32bit が下位 32bit から決まらない (実質 32bit にならない)", () => {
    // 乱数表の値をランダムに XOR した 30 万通りで、下位 32bit は衝突しても 64bit 全体では衝突しない
    let seed = 12345;
    const rand = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % (32 * 81));
    const lows = new Set<number>();
    const pairs = new Set<string>();
    let lowCollisions = 0;
    let pairCollisions = 0;
    for (let n = 0; n < 300_000; n++) {
      let lo = 0;
      let hi = 0;
      for (let k = 0; k < 40; k++) {
        const r = rand();
        lo ^= boardKeyLo(r % 32, Math.floor(r / 32));
        hi ^= boardKeyHi(r % 32, Math.floor(r / 32));
      }
      const key = `${lo >>> 0}:${hi >>> 0}`;
      if (lows.has(lo >>> 0)) lowCollisions++;
      if (pairs.has(key)) pairCollisions++;
      lows.add(lo >>> 0);
      pairs.add(key);
    }
    expect(lowCollisions).toBeGreaterThan(0);
    expect(pairCollisions).toBe(0);
  });

  it("差分更新したハッシュが盤面から計算し直した値と一致する", () => {
    const b = Board.hirate();
    const moves = ["7g7f", "3c3d", "8h2b+", "3a2b", "B*4e", "B*6e"];
    for (const m of moves) {
      b.applyUsi(m);
      const lo = b.hashLo;
      const hi = b.hashHi;
      b.rehash();
      expect([b.hashLo, b.hashHi]).toEqual([lo, hi]);
    }
  });
});

describe("盤と .sbk の指し手", () => {
  const sample = readIfExists(SAMPLE_SBK);

  it.runIf(sample)("サンプルの全局面が tsshogi と同じ SFEN になり、指し手コードを作り直せる", () => {
    const f = decodeSbk(sample!);
    const boards = new Map<number, Board>([[0, Board.fromSfen(f.positions.get(0)!)]]);
    const queue = [0];
    let checked = 0;
    while (queue.length) {
      const s = queue.shift()!;
      const b = boards.get(s)!;
      for (let k = f.movesStart[s]; k < f.movesStart[s + 1]; k++) {
        const t = f.moveNext[k];
        if (boards.has(t)) continue;
        const nb = b.clone();
        const mover = nb.turn;
        const applied = applySbkMove(nb, f.moveCode[k]);
        expect(encodeSbkMove(applied, mover)).toBe(f.moveCode[k]);
        const ref = Position.newBySFEN(`${b.sfen()} 1`)!;
        const move = ref.createMoveByUSI(sbkMoveToUsi(f.moveCode[k]))!;
        expect(ref.isValidMove(move)).toBe(true);
        ref.doMove(move);
        expect(nb.sfen()).toBe(ref.sfen.split(" ").slice(0, 3).join(" "));
        boards.set(t, nb);
        queue.push(t);
        checked++;
      }
    }
    // 開始局面以外の全局面
    expect(checked).toBe(93);
  });

  it("undo で元に戻る", () => {
    const b = Board.hirate();
    const before = b.sfen();
    const applied = [b.applyUsi("7g7f"), b.applyUsi("3c3d"), b.applyUsi("8h2b+"), b.applyUsi("3a2b"), b.applyUsi("B*5e")];
    for (const a of applied.reverse()) b.undo(a);
    expect(b.sfen()).toBe(before);
  });

  it("先後反転", () => {
    // ▲７六歩 の局面 (後手番) を反転すると △３四歩 の局面 (先手番) になる
    const sfen = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2";
    expect(flipSfen(sfen)).toBe("lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -");
    expect(flipSfen("4k4/9/9/9/9/9/9/9/4K4 b 2Pr 1")).toBe("4k4/9/9/9/9/9/9/9/4K4 w R2p");
    expect(flipUsi("7g7f")).toBe("3c3d");
    expect(flipUsi("P*5e")).toBe("P*5e");
    expect(flipUsi("8h2b+")).toBe("2b8h+");
  });
});
