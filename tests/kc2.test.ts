import { existsSync, readFileSync } from "node:fs";
import { Position } from "tsshogi";
import { describe, expect, it } from "vitest";
import { Board, HIRATE_SFEN } from "../src/core/shogi/board";
import { LocalPrecedentSource, kc2GameUrl, kc2Move16ToUsi } from "../src/platform/kc2";

// KC2 board.usi_to_move16 と同じ符号 (フィクスチャを作る側)
const sq = (s: string) => (Number(s[0]) - 1) * 9 + s.charCodeAt(1) - 97;
const m16 = (usi: string) =>
  usi[1] === "*" ? sq(usi.slice(2)) | ((81 + "PLNSGBR".indexOf(usi[0])) << 7) : sq(usi.slice(2, 4)) | (sq(usi.slice(0, 2)) << 7) | (usi.endsWith("+") ? 1 << 14 : 0);

describe("KC2 の move16", () => {
  it("移動・成り・打つ手", () => {
    for (const usi of ["7g7f", "8h2b+", "P*5e", "R*1a", "G*9i", "1i1a"]) expect(kc2Move16ToUsi(m16(usi))).toBe(usi);
  });
});

describe("対局ページの URL (KC2 query.py の game_url と同じ)", () => {
  it("floodgate・電竜戦・WCSC", () => {
    expect(kc2GameUrl("floodgate", "wdoor+floodgate-300-10F+a+b+20260704070000", "2026-07-04 07:00:00", 5)).toBe(
      "https://wdoor.c.u-tokyo.ac.jp/shogi/x/2026/07/04/wdoor+floodgate-300-10F+a+b+20260704070000.html",
    );
    expect(kc2GameUrl("denryusen", "dr5prd+buoy_x+a+b+20241201100000", "", 12)).toBe(
      "https://denryu-sen.jp/denryusen/dr5_production/dist/#/dr5prd+buoy_x+a+b+20241201100000/12",
    );
    expect(kc2GameUrl("denryusen", "dr1prd+x+a+b+1", "", 3)).toBe("https://denryu-sen.jp/denryusen/dr1_production/dist/denryusen_single.html#dr1prd+x+a+b+1");
    expect(kc2GameUrl("denryusen", "dr3hd1+x", "", 0)).toBe("https://denryu-sen.jp/denryusen/dr3_hardware1/dist/#/dr3hd1+x");
    expect(kc2GameUrl("wcsc", "wcsc36+U7_a_b+20260504160000", "", 0)).toBe("https://www.computer-shogi.org/live/wcsc36/html/wcsc36_U7_a_b_20260504160000.html");
    expect(kc2GameUrl("wcsc", "WCSC32_F7_YAN_TNK_1", "", 0)).toBe("http://live4.computer-shogi.org/wcsc32/kifu/WCSC32_F7_YAN_TNK_1.html");
    expect(kc2GameUrl("wcsc", "WCSC36-U7-nshogi-478shogi", "", 0)).toBeNull();
    expect(kc2GameUrl("other", "x", "", 0)).toBeNull();
    expect(kc2GameUrl("denryusen", "dr2tsec+x#指定局面", "", 0)).toBeNull();
  });
});

describe("LocalPrecedentSource", () => {
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const fake = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push([cmd, args]);
    if (cmd === "kc_candidates")
      return [
        { mv: m16("7g7f"), count: 3, blackWins: 2, whiteWins: 1, draws: 0 },
        { mv: 0, count: 1, blackWins: 0, whiteWins: 0, draws: 0 },
      ] as T;
    if (cmd === "kc_precedents") {
      const rows = Array.from({ length: args!.after ? 1 : 100 }, (_, i) => ({
        gameId: 10 + i,
        event: `wdoor+floodgate-300-10F+a+b+2026070407000${i % 10}`,
        source: "floodgate",
        startedAt: "2026-07-04 07:05:00",
        black: "a",
        white: "b",
        nextMove: i === 0 ? 0 : m16("7g7f"),
        result: [1, 2, 0, null][i % 4],
        endReason: "toryo",
        ply: 0,
        plyCount: 99,
        sortKey: 1000 - i,
      }));
      // 絞り込むと Rust 側は総数を返さず、時間がかかれば途中で止めて、最後に見た行から続ける
      const filtered = !!args!.q;
      const last = rows[rows.length - 1];
      return {
        rows: filtered ? rows.slice(0, 3) : rows,
        total: args!.after || filtered ? null : 101,
        oldest: args!.after ? null : "2017-01-01",
        newest: "2026-07-04",
        next: args!.after ? null : filtered ? [500, 7, 3] : [last.sortKey, last.gameId, last.ply],
        truncated: filtered && !args!.after,
      } as T;
    }
    if (cmd === "kc_game") return { initialSfen: null, moves: [m16("7g7f"), m16("3c3d"), m16("8h2b+")] } as T;
    throw new Error(cmd);
  };
  const src = new LocalPrecedentSource("Public", "/data/csa.db", fake);

  it("候補手: 終局 (move16 = 0) は手から外し、総数には入れる", async () => {
    const c = await src.candidates(`${HIRATE_SFEN} 1`);
    expect(c).toEqual({ sfen: HIRATE_SFEN, total: 4, candidates: [{ usi: "7g7f", count: 3, blackWins: 2, whiteWins: 1, draws: 0 }] });
    expect(calls[0]).toEqual(["kc_candidates", { path: "/data/csa.db", sfen: HIRATE_SFEN }]);
    expect(src.peekCandidates(HIRATE_SFEN)).toBe(c);
  });

  it("前例: 時刻・勝敗・URL を直し、続きは (sort_key, game_id, ply) で取る", async () => {
    const p = await src.precedents(HIRATE_SFEN, "newest", "");
    expect(p.total).toBe(101);
    expect(p.coverage).toEqual({ oldest: "2017-01-01", newest: "2026-07-04" });
    expect(p.games[0]).toMatchObject({ id: "kc2:10", date: "2026-07-04", time: "07:05", moveUsi: "", result: "black", source: "floodgate" });
    expect(p.games.slice(1, 4).map((g) => g.result)).toEqual(["white", "draw", ""]);
    expect(p.games[0].url).toMatch(/^https:\/\/wdoor\.c\.u-tokyo\.ac\.jp\/shogi\/x\/2026\/07\/04\//);
    expect(p.next).toEqual({ cursor: "901:109:0", rank: 100 });
    expect(calls[calls.length - 1][1]).toMatchObject({ q: null });
    const p2 = await src.precedents(HIRATE_SFEN, "newest", "", p.next);
    expect(calls[calls.length - 1][1]).toMatchObject({ newest: true, after: [901, 109, 0] });
    expect(p2.next).toBeNull();
    expect(src.peekPrecedents(HIRATE_SFEN, "newest", "")).toBe(p);
  });

  it("前例の絞り込み: 条件を渡し、条件ごとに覚える。打ち切ったら最後に見た行から続ける", async () => {
    const p = await src.precedents(HIRATE_SFEN, "newest", "b:Frieren");
    expect(calls[calls.length - 1][1]).toMatchObject({ q: "b:Frieren", after: null });
    expect(p).toMatchObject({ q: "b:Frieren", truncated: true, next: { cursor: "500:7:3", rank: 3 } });
    expect(p.games).toHaveLength(3);
    expect(p.total).toBeUndefined();
    expect(src.peekPrecedents(HIRATE_SFEN, "newest", "b:Frieren")).toBe(p);
    expect(src.peekPrecedents(HIRATE_SFEN, "newest", "w:Frieren")).toBeUndefined();
    const p2 = await src.precedents(HIRATE_SFEN, "newest", "b:Frieren", p.next);
    expect(calls[calls.length - 1][1]).toMatchObject({ q: "b:Frieren", after: [500, 7, 3] });
    expect(p2.truncated).toBeUndefined();
  });

  it("棋譜: 開始局面が無ければ平手", async () => {
    expect(await src.game("kc2:10")).toEqual({ initialSfen: HIRATE_SFEN, moves: ["7g7f", "3c3d", "8h2b+"] });
    await expect(src.game("db:1")).rejects.toThrow();
  });
});

// 手元の KiriCompass DB から作った期待値 (KC2 の Python で作る。中身は出力しない)
const expectPath = process.env.KIRICANVAS_KC2_EXPECT;
describe.skipIf(!expectPath || !existsSync(expectPath))("手元の KiriCompass DB との突き合わせ", () => {
  it("局面の文字列と対局ページの URL が KC2 と一致する", () => {
    const v = JSON.parse(readFileSync(expectPath!, "utf8")) as { cases: Array<{ sfen: string }>; urls: Array<[string, string, string, number, string | null]> };
    let sfenNg = 0;
    for (const c of v.cases) {
      // 画面の局面 (tsshogi / 軽量盤) を正規化した文字列が、KC2 の局面キーの元と同じ
      const viaBoard = Board.fromSfen(c.sfen).sfen();
      const viaTsshogi = Board.fromSfen(Position.newBySFEN(`${c.sfen} 1`)!.sfen).sfen();
      if (viaBoard !== c.sfen || viaTsshogi !== c.sfen) sfenNg++;
    }
    const urlNg = v.urls.filter(([s, e, t, p, url]) => kc2GameUrl(s, e, t, p) !== url).length;
    console.log(`局面 ${v.cases.length - sfenNg}/${v.cases.length}、URL ${v.urls.length - urlNg}/${v.urls.length} が一致`);
    expect(sfenNg).toBe(0);
    expect(urlNg).toBe(0);
  });
});
