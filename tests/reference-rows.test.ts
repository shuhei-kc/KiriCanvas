import { describe, expect, it, vi } from "vitest";
import { effectScope, ref as vueRef } from "vue";
import { Book } from "../src/core/book/book";
import { AddLine } from "../src/core/book/commands";
import { ReferenceBook } from "../src/core/formats/referenceBook";
import type { BookProbe, RefMove } from "../src/core/formats/yaneBook";
import { HIRATE_SFEN, flipSfen } from "../src/core/shogi/board";
import type { PrecedentGame } from "../src/platform/precedents";
import { buildCandidateRows, precedentDate, precedentMoveLabels, sortCandidates, sourceLabel, topCandidates } from "../src/ui/referenceRows";
import { bottomHidden, narrowLayout, paneLayout } from "../src/ui/layout";
import { SWAP_QUIET_MS, SWAP_SETTLE_MS, displayScore, moverScore, precedentFetchKey, useFetchLatest, useSettledSwap, waitingLabel } from "../src/ui/references";

const W = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w -";

describe("評価値の表示", () => {
  it("やねうら王形式は先手から見た値に (後手番の局面は符号を反転)、.sbk は記録のまま", () => {
    expect(displayScore("mover", HIRATE_SFEN, 120)).toBe(120);
    expect(displayScore("mover", W, 45)).toBe(-45);
    expect(displayScore("mover", W, -20)).toBe(20);
    expect(Object.is(displayScore("mover", W, 0), 0)).toBe(true);
    expect(displayScore("stored", W, 45)).toBe(45);
    expect(displayScore("mover", W, null)).toBeNull();
  });
});

describe("並べ替えの値", () => {
  it("やねうら王形式はそのまま、.sbk の記録値は先手から見た値として扱う", () => {
    expect(moverScore("mover", "x w -", 50)).toBe(50);
    expect(moverScore("stored", "x b -", 50)).toBe(50);
    expect(moverScore("stored", "x w -", 50)).toBe(-50);
    expect(moverScore("stored", "x w -", null)).toBe(null);
  });
});

describe("候補手の行", () => {
  const stats = {
    sfen: W,
    total: 40,
    candidates: [
      { usi: "8c8d", count: 30, blackWins: 12, whiteWins: 18, draws: 0 },
      { usi: "3c3d", count: 10, blackWins: 5, whiteWins: 4, draws: 1 },
      { usi: "5a5b", count: 0, blackWins: 0, whiteWins: 0, draws: 0 },
    ],
  };

  it("定跡・前例・閲覧定跡の手をまとめ、閲覧定跡の値は先手から見た値で出す", () => {
    const rows = buildCandidateRows({
      sfen: W,
      bookMoves: [
        { usi: "3c3d", weight: 0, stored: { value: 99, depth: 9 } },
        { usi: "4a3b", weight: 1, stored: null },
      ],
      stats,
      reference: { view: "mover", entry: { moves: [{ usi: "3c3d", score: 80, depth: 24 }], flipped: false } },
    });
    const by = Object.fromEntries(rows.map((r) => [r.usi, r]));
    expect(Object.keys(by).sort()).toEqual(["3c3d", "4a3b", "5a5b", "8c8d"]);
    expect(by["3c3d"]).toMatchObject({ label: "△３四歩", inBook: true, disabled: true, inReference: true, score: -80, sortScore: 80, depth: 24, count: 10 });
    expect(by["3c3d"].rate).toBeCloseTo(25);
    expect(by["3c3d"].winRate).toBeCloseTo(50);
    // 閲覧定跡を開いている間は、編集中の定跡の値を混ぜない
    expect(by["4a3b"]).toMatchObject({ inBook: true, score: null, depth: null, count: 0 });
    // 前例の無い手は、前例数・選択率・先手勝率を空ける (旧 KiriCompass と同じ。0.0% と書かない)
    expect(by["4a3b"]).toMatchObject({ rate: null, winRate: null });
    expect(by["5a5b"]).toMatchObject({ count: 0, rate: null, winRate: null });
    expect(by["8c8d"]).toMatchObject({ inBook: false, score: null, count: 30 });
  });

  it("閲覧定跡が無ければ定跡の記録値、前例が取れていなければ null", () => {
    const rows = buildCandidateRows({ sfen: W, bookMoves: [{ usi: "8c8d", weight: 1, stored: { value: 33, depth: 0 } }], stats: null, reference: null });
    expect(rows).toEqual([expect.objectContaining({ usi: "8c8d", score: 33, depth: null, count: null, rate: null, winRate: null })]);
  });

  it("指せない手は出さない (古い局面の手を今の局面に混ぜない)", () => {
    const rows = buildCandidateRows({ sfen: W, bookMoves: [{ usi: "7g7f", weight: 1, stored: null }], stats: null, reference: null });
    expect(rows).toEqual([]);
  });

  it("旧版と同じ並べ方: 閲覧定跡にある手が先、前例数順 / 評価値順", () => {
    const rows = buildCandidateRows({
      sfen: W,
      bookMoves: [],
      stats,
      reference: {
        view: "mover",
        entry: {
          moves: [
            { usi: "5a5b", score: 50, depth: 10 },
            { usi: "3c3d", score: 10, depth: 10 },
          ],
          flipped: false,
        },
      },
    });
    expect(sortCandidates(rows, "count").map((r) => r.usi)).toEqual(["3c3d", "5a5b", "8c8d"]);
    expect(sortCandidates(rows, "score").map((r) => r.usi)).toEqual(["5a5b", "3c3d", "8c8d"]);
  });

  it("数字キーで足す手: 表の上から、並べ替えている値のある手だけ数える", () => {
    const rows = buildCandidateRows({
      sfen: W,
      bookMoves: [{ usi: "4a3b", weight: 1, stored: null }],
      stats,
      reference: {
        view: "mover",
        entry: {
          moves: [
            { usi: "5a5b", score: 50, depth: 10 },
            { usi: "3c3d", score: 10, depth: 10 },
          ],
          flipped: false,
        },
      },
      engine: new Map([["8c8d", { score: { text: "+20", moverValue: 20 } as never, depth: 12 }]]),
    });
    // 前例順の表: 3c3d (10 局) 5a5b (0) 8c8d (30) 4a3b (無し)。前例の無い 5a5b・4a3b は数えない
    expect(topCandidates(sortCandidates(rows, "count"), "count", 9)).toEqual(["3c3d", "8c8d"]);
    expect(topCandidates(sortCandidates(rows, "count"), "count", 1)).toEqual(["3c3d"]);
    // 評価値順: 閲覧定跡に値のある手だけ
    expect(topCandidates(sortCandidates(rows, "score"), "score", 3)).toEqual(["5a5b", "3c3d"]);
    // エンジン順: 読み筋のある手だけ
    expect(topCandidates(sortCandidates(rows, "engine"), "engine", 3)).toEqual(["8c8d"]);
  });
});

describe("前例の表示", () => {
  const g = (extra: Partial<PrecedentGame>): PrecedentGame => ({
    id: "db:1",
    date: "2026-11-05",
    black: "a",
    white: "b",
    moveUsi: "8c8d",
    result: "black",
    endReason: "toryo",
    ply: 1,
    plyCount: 10,
    source: "floodgate",
    url: null,
    ...extra,
  });

  it("時刻があれば出典によらず出す (電竜戦・WCSC も)", () => {
    expect(precedentDate(g({ time: "18:00", source: "denryusen" }))).toBe("2026/11/05 18:00");
    expect(precedentDate(g({ time: "16:10", source: "wcsc" }))).toBe("2026/11/05 16:10");
  });

  it("時刻が無ければ、floodgate は対局 ID の開始時刻で補う", () => {
    expect(precedentDate(g({ url: "https://wdoor.c.u-tokyo.ac.jp/shogi/x/2026/11/05/wdoor+floodgate-300-10F+a+b+20261105230013.html" }))).toBe("2026/11/05 23:00");
    expect(precedentDate(g({}))).toBe("2026/11/05");
  });

  it("出典の短い名前", () => {
    expect(sourceLabel(g({}))).toBe("fg");
    expect(sourceLabel(g({ source: "wcsc", url: "https://www.computer-shogi.org/live/wcsc36/html/x.html" }))).toBe("WCSC36");
    expect(sourceLabel(g({ source: "wcsc", url: null }))).toBe("WCSC");
    expect(sourceLabel(g({ source: "denryusen" }))).toBe("電竜戦");
  });

  it("指し手は候補手と同じ表記。終局なら空", () => {
    expect(precedentMoveLabels(W, [g({}), g({ moveUsi: "" })])).toEqual(["△８四歩", ""]);
  });
});

describe("局面ごとの取得の失敗の表示", () => {
  it("鍵が変われば前の失敗を残さない (閲覧定跡を開き直しても「読めません」が残らない)", async () => {
    const key = vueRef("book1 sfen");
    const ok = new Set<string>();
    const scope = effectScope();
    const f = scope.run(() =>
      useFetchLatest(
        () => key.value,
        (k) => ok.has(k),
        async (k) => {
          if (k === "book1 sfen") throw new Error("読めません");
        },
        () => 0,
      ),
    )!;
    await new Promise((r) => setTimeout(r, 0));
    expect(f.error.value?.message).toBe("読めません");
    // 開き直した定跡はもう引いてある (取りに行かない) ので、失敗を消すのは鍵の切り替えだけ
    ok.add("book2 sfen");
    key.value = "book2 sfen";
    expect(f.error.value).toBeNull();
    scope.stop();
  });
});

describe("下段を最小化している間は前例一覧を取りに行かない", () => {
  it("鍵は、最小化している間だけ null", () => {
    expect(precedentFetchKey(false, "api\nnewest\n\nsfen")).toBe("api\nnewest\n\nsfen");
    expect(precedentFetchKey(true, "api\nnewest\n\nsfen")).toBeNull();
  });

  it("縦に積む配置 (幅の狭い窓) では、最小化していても表が出ているので取りに行く", () => {
    const before = { minimized: paneLayout.bottomMinimized, narrow: narrowLayout.value };
    try {
      paneLayout.bottomMinimized = true;
      narrowLayout.value = false;
      expect(bottomHidden()).toBe(true);
      narrowLayout.value = true;
      expect(bottomHidden()).toBe(false);
      paneLayout.bottomMinimized = false;
      expect(bottomHidden()).toBe(false);
      narrowLayout.value = false;
      expect(bottomHidden()).toBe(false);
    } finally {
      paneLayout.bottomMinimized = before.minimized;
      narrowLayout.value = before.narrow;
    }
  });

  it("最小化したら途中の要求を取り消し、その間は局面が変わっても取らない。戻したらいまの局面だけを取り、取得済みなら取り直さない", async () => {
    const key = vueRef("a");
    const minimized = vueRef(false);
    const done = new Set<string>();
    const calls: string[] = [];
    const aborted: string[] = [];
    let finish: (() => void) | null = null;
    const scope = effectScope();
    const f = scope.run(() =>
      useFetchLatest(
        () => precedentFetchKey(minimized.value, key.value),
        (k) => done.has(k),
        (k, signal) => {
          calls.push(k);
          return new Promise<void>((resolve, reject) => {
            signal.addEventListener("abort", () => {
              aborted.push(k);
              reject(new Error("aborted"));
            });
            finish = () => {
              done.add(k);
              resolve();
            };
          });
        },
        () => 0,
      ),
    )!;
    const settle = () => new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual(["a"]);
    // 取りに行っている途中で最小化: 取り消す (失敗としては出さない)
    minimized.value = true;
    await settle();
    expect(aborted).toEqual(["a"]);
    expect(f.error.value).toBeNull();
    // 最小化している間は、局面を動かしても取らない
    key.value = "b";
    key.value = "c";
    await settle();
    expect(calls).toEqual(["a"]);
    // 戻したら、いまの局面だけを取る
    minimized.value = false;
    expect(calls).toEqual(["a", "c"]);
    finish!();
    await settle();
    expect(f.tick.value).toBe(1);
    // 取得済みの局面で最小化して戻しても、取り直さない
    minimized.value = true;
    minimized.value = false;
    expect(calls).toEqual(["a", "c"]);
    scope.stop();
  });
});

describe("エンジンの列", () => {
  it("読み筋の最初の手を同じ行に並べ、定跡にも前例にも無い手は行を足す。エンジン順はその値で", () => {
    const sfen = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -";
    const engine = new Map([
      ["7g7f", { score: { black: { kind: "cp" as const, value: 30 }, text: "30", blackValue: 30, moverValue: 30 }, depth: 18 }],
      ["5i6h", { score: { black: { kind: "cp" as const, value: 5 }, text: "5", blackValue: 5, moverValue: 5 }, depth: 17 }],
    ]);
    const rows = buildCandidateRows({ sfen, bookMoves: [{ usi: "2g2f", weight: 1, stored: null }, { usi: "7g7f", weight: 1, stored: null }], stats: null, reference: null, engine });
    const by = new Map(rows.map((r) => [r.usi, r]));
    expect(by.get("7g7f")?.engine).toEqual({ text: "30", sort: 30, depth: 18 });
    expect(by.get("5i6h")?.inBook).toBe(false);
    expect(by.get("2g2f")?.engine).toBeNull();
    expect(sortCandidates(rows, "engine").map((r) => r.usi)).toEqual(["7g7f", "5i6h", "2g2f"]);
    // 欄を出していなければ列は無い
    expect(buildCandidateRows({ sfen, bookMoves: [], stats: null, reference: null }).length).toBe(0);
  });
});

describe("表がいまの局面のものでない間の文字", () => {
  it("取りに行っているときだけ「取得中…」。取得済みで入れ替えを待っているだけなら「移動中…」", () => {
    expect(waitingLabel(false)).toBe("取得中…");
    expect(waitingLabel(true)).toBe("移動中…");
  });
});

describe("表の入れ替えを、動きが落ち着くまで待つ (useSettledSwap)", () => {
  it("1 手ずつならすぐ入れ替え、続けて動かしている間は待って、落ち着いたら最後のものに入れ替える", () => {
    vi.useFakeTimers();
    try {
      const scope = effectScope();
      let value = 0;
      const shown: number[] = [];
      const s = scope.run(() => useSettledSwap(() => shown.push(value)))!;
      // 1 手ずつ (間が空いている): すぐ
      value = 1;
      s.swap();
      expect(shown).toEqual([1]);
      vi.advanceTimersByTime(SWAP_QUIET_MS + 10);
      value = 2;
      s.swap();
      expect(shown).toEqual([1, 2]);
      // 押しっぱなし (33 ms ごと): 入れ替えない
      for (value = 3; value <= 20; value++) {
        vi.advanceTimersByTime(33);
        s.swap();
      }
      expect(shown).toEqual([1, 2]);
      // 止めて SWAP_SETTLE_MS たつと、最後のものに入れ替える (1 回だけ)
      value = 20;
      vi.advanceTimersByTime(SWAP_SETTLE_MS - 1);
      expect(shown).toEqual([1, 2]);
      vi.advanceTimersByTime(2);
      expect(shown).toEqual([1, 2, 20]);
      // 届いた応答などは待たせない。待っていた入れ替えは取り消す
      value = 21;
      vi.advanceTimersByTime(10);
      s.swap();
      value = 22;
      s.now();
      expect(shown).toEqual([1, 2, 20, 22]);
      vi.advanceTimersByTime(1000);
      expect(shown).toEqual([1, 2, 20, 22]);
      // 片付けたら、待っていた入れ替えは起きない
      value = 23;
      s.swap();
      value = 24;
      s.swap();
      scope.stop();
      vi.advanceTimersByTime(1000);
      expect(shown).toEqual([1, 2, 20, 22, 23]);
    } finally {
      vi.useRealTimers();
    }
  });
});
