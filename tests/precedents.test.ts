import { describe, expect, it, vi } from "vitest";
import { ApiPrecedentSource, FlippedPrecedentSource, RateLimiter, parseCandidates, parseGameCsa, parsePrecedents, safeUrl } from "../src/platform/precedents";
import { HIRATE_SFEN, flipSfen, flipUsi } from "../src/core/shogi/board";

const S = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w -";

// 478shogi API の実際の応答と同じ形 (中身は人工)
const candidatesBody = {
  sfen: S,
  totalExamples: 30,
  candidates: [
    { usi: "8c8d", label: "△８四歩(83)", from: 19, to: 28, count: 20, blackWins: 9, whiteWins: 10, draws: 1 },
    { usi: "3c3d", label: "△３四歩(33)", from: 24, to: 33, count: 10, blackWins: 5, whiteWins: 5, draws: 0 },
  ],
  precedents: [],
};
const game = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `db:${n}`,
  date: "2026-11-05",
  black: `B${n}`,
  white: `W${n}`,
  move: "△８四歩(83)",
  moveUsi: "8c8d",
  result: "black",
  endReason: "toryo",
  ply: 1,
  plyCount: 99,
  source: "floodgate",
  url: `https://wdoor.c.u-tokyo.ac.jp/shogi/x/2026/11/05/wdoor+floodgate-300-10F+B${n}+W${n}+20261105230013.html`,
  ...extra,
});
const precedentsBody = {
  sfen: S,
  order: "newest",
  precedents: [game(1), game(2)],
  total: 30,
  dbOldest: "2017-01-01",
  dbNewest: "2026-11-05",
  nextCursor: "29898660:2",
  nextRank: 2,
};

function fakeFetch(handler: (url: URL) => unknown) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input));
    const body = handler(url);
    if (body instanceof Response) return body;
    return typeof body === "string" ? new Response(body) : Response.json(body);
  });
}

describe("前例 API の応答", () => {
  it("候補手と前例一覧を読む", () => {
    const c = parseCandidates(candidatesBody, `${S} 2`);
    expect(c).toEqual({
      sfen: S,
      total: 30,
      candidates: [
        { usi: "8c8d", count: 20, blackWins: 9, whiteWins: 10, draws: 1 },
        { usi: "3c3d", count: 10, blackWins: 5, whiteWins: 5, draws: 0 },
      ],
    });
    const p = parsePrecedents(precedentsBody, S, "newest");
    expect(p.total).toBe(30);
    expect(p.coverage).toEqual({ oldest: "2017-01-01", newest: "2026-11-05" });
    expect(p.next).toEqual({ cursor: "29898660:2", rank: 2 });
    expect(p.games[0]).toMatchObject({ id: "db:1", moveUsi: "8c8d", result: "black", ply: 1, source: "floodgate" });
  });

  it("別の局面の応答・壊れた応答は受け付けない (0 件とは扱わない)", () => {
    expect(() => parseCandidates({ ...candidatesBody, sfen: HIRATE_SFEN }, S)).toThrow(/局面/);
    expect(() => parseCandidates({ ...candidatesBody, candidates: [{ usi: "x", count: 1 }] }, S)).toThrow();
    expect(() => parsePrecedents({ ...precedentsBody, precedents: [{ id: "db:1" }] }, S, "newest")).toThrow();
    expect(() => parsePrecedents({ sfen: S }, S, "newest")).toThrow();
  });

  it("開始時刻は HH:MM だけ通す (無ければ持たない)", () => {
    const times = (list: unknown[]) => parsePrecedents({ ...precedentsBody, precedents: list }, S, "newest").games.map((g) => g.time);
    expect(times([game(1, { time: "16:10" }), game(2, { time: "09:05:30" }), game(3), game(4, { time: "25:00" }), game(5, { time: 1610 })])).toEqual([
      "16:10",
      "09:05",
      undefined,
      undefined,
      undefined,
    ]);
    expect("time" in parsePrecedents(precedentsBody, S, "newest").games[0]).toBe(false);
  });

  it("対局ページは http(s) だけ", () => {
    expect(safeUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(parsePrecedents({ ...precedentsBody, precedents: [game(1, { url: "javascript:x" })] }, S, "newest").games[0].url).toBeNull();
  });

  it("CSA の棋譜から開始局面と指し手を取る", () => {
    const csa = ["V2.2", "N+a", "N-b", "PI", "+", "+7776FU", "'** 57", "-3334FU", "+8822UM", "%TORYO"].join("\n");
    expect(parseGameCsa(csa)).toEqual({ initialSfen: HIRATE_SFEN, moves: ["7g7f", "3c3d", "8h2b+"], comments: ["", "* 57", "", ""] });
  });

  it("棋譜のコメント: floodgate の '** (評価値・読み筋) は指した手の局面に。' だけの行と投了の後ろの扱い", () => {
    const csa = [
      "'summary:toryo:a lose:b win",
      "V2.2",
      "PI",
      "+",
      "'*開始局面の注記",
      "+7776FU",
      "'** 41 -8384FU +2726FU",
      "-3334FU",
      "'** -17",
      "+2726FU",
      "'ファイルの注記",
      "%TORYO",
      "'*投了の注記",
    ].join("\n");
    const g = parseGameCsa(csa);
    expect(g.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(g.comments).toEqual(["開始局面の注記", "* 41 -8384FU +2726FU", "* -17", "投了の注記"]);
  });

  it("コメントが 1 つも無ければ comments を付けない", () => {
    expect(parseGameCsa("V2.2\nPI\n+\n+7776FU\n'summary\n").comments).toBeUndefined();
  });
});

describe("ApiPrecedentSource", () => {
  it("局面 (手数なし) と件数だけを送り、同じ局面は使い回す", async () => {
    const request = fakeFetch((url) => (url.pathname === "/api/candidates" ? candidatesBody : precedentsBody));
    const api = new ApiPrecedentSource("https://api.example", request as unknown as typeof fetch);
    expect(api.peekCandidates(S)).toBeUndefined();
    await api.candidates(`${S} 2`);
    await api.candidates(S);
    expect(api.peekCandidates(S)?.total).toBe(30);
    await api.precedents(S, "newest", "");
    await api.precedents(S, "newest", "");
    expect(request).toHaveBeenCalledTimes(2);
    const urls = request.mock.calls.map(([u]) => new URL(String(u)));
    expect(Object.fromEntries(urls[0].searchParams)).toEqual({ sfen: S, limit: "128", precedents: "0" });
    expect(Object.fromEntries(urls[1].searchParams)).toEqual({ sfen: S, order: "newest", limit: "100" });
    expect(request.mock.calls[0][1]).toMatchObject({ credentials: "omit" });
  });

  it("続きは cursor と rank で取り、キャッシュの 1 ページ目は変えない", async () => {
    const request = fakeFetch((url) =>
      url.searchParams.get("cursor") ? { ...precedentsBody, precedents: [game(3)], total: undefined, nextCursor: undefined } : precedentsBody,
    );
    const api = new ApiPrecedentSource("https://api.example", request as unknown as typeof fetch);
    const first = await api.precedents(S, "oldest", "");
    const second = await api.precedents(S, "oldest", "", first.next);
    expect(Object.fromEntries(new URL(String(request.mock.calls[1][0])).searchParams)).toMatchObject({ cursor: "29898660:2", rank: "2", order: "oldest" });
    expect(second.games.map((g) => g.id)).toEqual(["db:3"]);
    expect(second.next).toBeNull();
    expect(api.peekPrecedents(S, "oldest", "")?.games.map((g) => g.id)).toEqual(["db:1", "db:2"]);
    expect(api.peekPrecedents(S, "newest", "")).toBeUndefined();
  });

  it("対局者の絞り込み: q を送り、送った q を返さない応答は捨てる。打ち切りは truncated", async () => {
    let echo = true;
    const request = fakeFetch((url) => {
      const q = url.searchParams.get("q");
      return { ...precedentsBody, ...(echo && q ? { q, truncated: true } : {}) };
    });
    const api = new ApiPrecedentSource("https://api.example", request as unknown as typeof fetch);
    const p = await api.precedents(S, "newest", "b:Frieren w:Sora_Ginko");
    expect(new URL(String(request.mock.calls[0][0])).searchParams.get("q")).toBe("b:Frieren w:Sora_Ginko");
    expect(p).toMatchObject({ q: "b:Frieren w:Sora_Ginko", truncated: true });
    // 条件ごとに別のキャッシュ (絞り込まない一覧とは混ぜない)
    expect(api.peekPrecedents(S, "newest", "")).toBeUndefined();
    expect(api.peekPrecedents(S, "newest", "b:Frieren w:Sora_Ginko")).toBe(p);
    // 絞り込まない要求には q を付けない
    await api.precedents(S, "newest", "");
    expect(new URL(String(request.mock.calls[1][0])).searchParams.has("q")).toBe(false);
    // 絞り込みに対応していない API (q を返さない) の一覧は、絞り込んだように見せない
    echo = false;
    await expect(api.precedents(S, "newest", "w:Frieren")).rejects.toThrow("絞り込みに対応していません");
    expect(api.peekPrecedents(S, "newest", "w:Frieren")).toBeUndefined();
  });

  it("失敗は理由つきで投げ、キャッシュしない。取り消しはそのまま伝える", async () => {
    let fail = true;
    const request = fakeFetch(() => (fail ? new Response(JSON.stringify({ error: "指定された棋譜がDBにありません" }), { status: 404 }) : "PI\n+\n+7776FU\n"));
    const api = new ApiPrecedentSource("https://api.example", request as unknown as typeof fetch);
    await expect(api.game("db:9")).rejects.toThrow("指定された棋譜がDBにありません");
    fail = false;
    expect((await api.game("db:9")).moves).toEqual(["7g7f"]);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(api.candidates(S, ctrl.signal)).rejects.toMatchObject({ name: "AbortError" });
    const down = new ApiPrecedentSource("https://api.example", (async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch);
    await expect(down.candidates(S)).rejects.toThrow("接続できません");
  });
});

describe("発行制御", () => {
  it("毎秒 qps 件 (まとめて burst 件) まで。待っている間に取り消した要求は数えない", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new RateLimiter(6, 6);
      const issued: number[] = [];
      const start = Date.now();
      const ctrl = new AbortController();
      const jobs = Array.from({ length: 20 }, (_, i) =>
        limiter.acquire(i >= 8 && i < 14 ? ctrl.signal : undefined).then(
          () => issued.push(Date.now() - start),
          () => "aborted",
        ),
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(issued.length).toBe(6);
      ctrl.abort();
      await vi.advanceTimersByTimeAsync(5000);
      await Promise.all(jobs);
      // 取り消した 6 件を除く 14 件。最初の 6 件のあとは 1/6 秒に 1 件
      expect(issued.length).toBe(14);
      for (let t = 0; t <= 2000; t += 50) {
        expect(issued.filter((x) => x >= t && x < t + 1000).length).toBeLessThanOrEqual(12);
      }
      expect(issued.filter((x) => x > 0 && x < 1000).length).toBeLessThanOrEqual(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("候補手・前例・棋譜の要求で共有する", async () => {
    vi.useFakeTimers();
    try {
      const request = fakeFetch((url) => (url.pathname === "/api/candidates" ? candidatesBody : precedentsBody));
      const api = new ApiPrecedentSource("https://api.example", request as unknown as typeof fetch, new RateLimiter(2, 2));
      const all = [api.candidates(S), api.precedents(S, "newest", ""), api.precedents(S, "oldest", "")];
      await vi.advanceTimersByTimeAsync(10);
      expect(request).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(600);
      await Promise.all(all);
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("先後反転した局面の前例", () => {
  const stats = { sfen: flipSfen(S), total: 3, candidates: [{ usi: "7g7f", count: 3, blackWins: 2, whiteWins: 1, draws: 0 }] };
  const page = {
    sfen: flipSfen(S),
    order: "newest" as const,
    q: "",
    total: 1,
    next: null,
    games: [{ id: "db:1", date: "2026-11-05", black: "A", white: "B", moveUsi: "7g7f", result: "black" as const, endReason: "toryo", ply: 3, plyCount: 90, source: "floodgate", url: null }],
  };
  const asked: string[] = [];
  const askedQ: string[] = [];
  const base = {
    name: "テスト",
    peekCandidates: (s: string) => (s === flipSfen(S) ? stats : undefined),
    candidates: async (s: string) => (asked.push(s), stats),
    peekPrecedents: (s: string, _o: string, q: string) => (s === flipSfen(S) ? { ...page, q } : undefined),
    precedents: async (s: string, _o: string, q: string) => (asked.push(s), askedQ.push(q), { ...page, q }),
    game: async () => ({ initialSfen: HIRATE_SFEN, moves: ["7g7f", "3c3d"] }),
  };
  const f = new FlippedPrecedentSource(base);

  it("反転した局面を引き、いまの局面の向きに直す (指し手・先手後手・勝敗)", async () => {
    const c = await f.candidates(S);
    expect(asked).toEqual([flipSfen(S)]);
    expect(c.sfen).toBe(S);
    expect(c.candidates[0]).toMatchObject({ usi: flipUsi("7g7f"), blackWins: 1, whiteWins: 2 });
    const p = await f.precedents(S, "newest", "");
    expect(p.games[0]).toMatchObject({ black: "B", white: "A", moveUsi: flipUsi("7g7f"), result: "white" });
  });

  it("対局者の絞り込みも画面の向きで読む (画面の先手 = 引く局面の後手)", async () => {
    const p = await f.precedents(S, "newest", "b:A -w:B|C -");
    expect(askedQ[askedQ.length - 1]).toBe("w:A -b:B OR C -");
    expect(p.q).toBe("b:A -w:B|C -");
  });

  it("取得済みなら同じものを返す (表が描くたびに作り直さない)", async () => {
    // peek は呼ぶたびに別のページを返す取り先でも、同じ元のページなら同じものを返す
    const one = { ...page, q: "" };
    const g = new FlippedPrecedentSource({ ...base, peekPrecedents: () => one });
    expect(f.peekCandidates(S)).toBe(f.peekCandidates(S));
    expect(g.peekPrecedents(S, "newest", "")).toBe(g.peekPrecedents(S, "newest", ""));
  });

  it("対局の手順も反転する (棋譜を開くと、いまの局面の向きでつながる)", async () => {
    const r = await f.game("db:1");
    expect(r.moves).toEqual(["7g7f", "3c3d"].map(flipUsi));
    expect(r.initialSfen.split(" ")[1]).toBe("w");
  });
});
