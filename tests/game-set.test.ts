// 連続対局から定跡を作る (ルート 10% 則、出現数 = 重み)

import { describe, expect, it } from "vitest";
import { buildFromGames, parseGameLine } from "../src/core/formats/gameSet";

const rep = (line: string, n: number) => Array.from({ length: n }, () => line);

describe("連続対局から定跡を作る", () => {
  it("行の形式: startpos / position startpos / position sfen", () => {
    expect(parseGameLine("startpos moves 7g7f 3c3d")?.moves).toEqual(["7g7f", "3c3d"]);
    expect(parseGameLine("position startpos moves 2g2f")?.moves).toEqual(["2g2f"]);
    const g = parseGameLine("position sfen lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1 moves 7g7f");
    expect(g?.sfen).toBe("lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1");
    expect(parseGameLine("# comment")).toBeNull();
  });

  it("手はすべて足し、出現数を重みにする", () => {
    const text = [
      ...rep("startpos moves 7g7f 3c3d 2g2f", 6),
      ...rep("startpos moves 7g7f 8c8d 2g2f", 3),
      "startpos moves 2g2f 8c8d",
    ].join("\n");
    const r = buildFromGames(text);
    expect(r.games).toBe(10);
    const b = r.book;
    const root = b.roots[0];
    const w = (s: number, usi: string) => b.weightOf(s, b.findMove(s, usi));
    expect(w(root, "7g7f")).toBe(9);
    expect(w(root, "2g2f")).toBe(1);
    const after76 = b.nextOf(root, b.findMove(root, "7g7f"));
    expect(w(after76, "3c3d")).toBe(6);
    expect(w(after76, "8c8d")).toBe(3);
  });

  it("ルートの対局の 10% 未満しか通らない局面は畳んで見せる (手は残す)", () => {
    const text = [...rep("startpos moves 7g7f 3c3d 2g2f", 18), "startpos moves 7g7f 8c8d 2g2f 4a3b", "startpos moves 5g5f 3c3d"].join("\n");
    const r = buildFromGames(text);
    expect(r.threshold).toBe(2); // 20 局 × 10%
    const b = r.book;
    const root = b.roots[0];
    const at = (moves: string[]) => moves.reduce((s, m) => b.nextOf(s, b.findMove(s, m)), root);
    // 手はすべてある
    expect(b.findMove(root, "5g5f")).toBeGreaterThanOrEqual(0);
    expect(b.findMove(at(["7g7f"]), "8c8d")).toBeGreaterThanOrEqual(0);
    // 1 局しか通らない局面 (先に手があるもの) は畳む。19 局が通る ▲7六歩の局面は開く
    expect(r.closed.sort()).toEqual([at(["5g5f"]), at(["7g7f", "8c8d"]), at(["7g7f", "8c8d", "2g2f"])].sort());
    expect(r.closed).not.toContain(at(["7g7f"]));
  });

  it("指せない手が出たら、その対局はそこまで", () => {
    const r = buildFromGames("startpos moves 7g7f 7g7f\nstartpos moves 7g7f 3c3d");
    expect(r.illegal).toBe(1);
    expect(r.book.weightOf(r.book.roots[0], 0)).toBe(2);
  });

  it("合流した局面は 1 つにまとまり、開始局面が違う行は使わない", () => {
    const text = [
      ...rep("startpos moves 7g7f 3c3d 2g2f", 5),
      ...rep("startpos moves 2g2f 3c3d 7g7f", 5),
      "position sfen lnsgkgsnl/1r7/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1 moves 3c3d",
    ].join("\n");
    const r = buildFromGames(text);
    expect(r.games).toBe(10);
    expect(r.skipped).toBe(1);
    const b = r.book;
    const root = b.roots[0];
    const walk = (moves: string[]) => moves.reduce((s, m) => b.nextOf(s, b.findMove(s, m)), root);
    expect(walk(["7g7f", "3c3d", "2g2f"])).toBe(walk(["2g2f", "3c3d", "7g7f"]));
  });
});
