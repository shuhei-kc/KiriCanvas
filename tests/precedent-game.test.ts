import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, History } from "../src/core/book/commands";
import type { GameRecord, PrecedentGame, PrecedentSource } from "../src/platform/precedents";
import { sfenMain } from "../src/platform/precedents";
import { openPrecedentGame } from "../src/ui/precedentGame";
import { Session } from "../src/ui/session";
import { HIRATE_SFEN } from "../src/core/shogi/board";

function sessionOf(...lines: string[][]): Session {
  const book = Book.create();
  const h = new History(book);
  for (const line of lines) h.run(new AddLine(book.roots[0], line));
  return new Session(book, "test.sbk");
}

const game: PrecedentGame = {
  id: "db:1",
  date: "2026-11-05",
  black: "a",
  white: "b",
  moveUsi: "3c3d",
  result: "black",
  endReason: "toryo",
  ply: 1,
  plyCount: 3,
  source: "floodgate",
  url: null,
};

/** 棋譜を返すのを止めておける取り先 */
function deferredSource(record: GameRecord) {
  let release!: () => void;
  const ready = new Promise<void>((r) => (release = r));
  const source = { game: async () => (await ready, record) } as unknown as PrecedentSource;
  return { source, release };
}

const RECORD: GameRecord = { initialSfen: HIRATE_SFEN, moves: ["7g7f", "3c3d", "8h2b+"] };

describe("前例の対局を開く", () => {
  it("この局面に着いた手数を選ぶ", async () => {
    let s = sessionOf(["7g7f", "3c3d"]);
    s.goToMoves(["7g7f"]);
    const { source, release } = deferredSource(RECORD);
    release();
    expect(await openPrecedentGame(() => s, sfenMain(s.sfen()), game, source)).toBe("opened");
    expect(s.record.moves).toEqual(RECORD.moves);
    expect(s.record.ply).toBe(1);
  });

  it("取り寄せる間に局面を動かしたら、遅れて届いた棋譜で上書きしない", async () => {
    const s = sessionOf(["7g7f", "3c3d"], ["2g2f"]);
    s.goToMoves(["7g7f"]);
    const here = sfenMain(s.sfen());
    const { source, release } = deferredSource(RECORD);
    const pending = openPrecedentGame(() => s, here, game, source);
    s.goToMoves(["2g2f"]);
    release();
    expect(await pending).toBe("stale");
    expect(s.record.moves).toEqual(["2g2f"]);
    expect(s.record.ply).toBe(1);
  });

  it("取り寄せる間に定跡を開き直したら何もしない", async () => {
    let s = sessionOf(["7g7f"]);
    s.goToMoves(["7g7f"]);
    const first = s;
    const { source, release } = deferredSource(RECORD);
    const pending = openPrecedentGame(() => s, sfenMain(s.sfen()), game, source);
    s = sessionOf(["7g7f"]);
    s.goToMoves(["7g7f"]);
    release();
    expect(await pending).toBe("stale");
    expect(first.record.moves).toEqual(["7g7f"]);
    expect(s.record.moves).toEqual(["7g7f"]);
  });

  it("開始局面が定跡と違う対局は、いまの手順に続きをつなぐ", async () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    s.goToMoves(["7g7f"]);
    const buoy: GameRecord = { initialSfen: sfenMain(s.sfen()), moves: ["3c3d", "8h2b+"] };
    const { source, release } = deferredSource(buoy);
    release();
    expect(await openPrecedentGame(() => s, sfenMain(s.sfen()), { ...game, ply: 0 }, source)).toBe("opened");
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "8h2b+"]);
    expect(s.record.ply).toBe(1);
  });

  it("対局のコメントを、その手の局面の棋譜のコメントにする (前の棋譜のコメントは残さない)", async () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    await s.loadRecord("V2.2\nPI\n+\n+7776FU\n'*前の棋譜\n", false, async () => false);
    s.goToMoves(["7g7f"]);
    const { source, release } = deferredSource({ ...RECORD, comments: ["", "* 41 -3334FU", "", "* 900"] });
    release();
    await openPrecedentGame(() => s, sfenMain(s.sfen()), game, source);
    expect(s.recordCommentAt(1)).toBe("* 41 -3334FU");
    expect(s.recordCommentAt(2)).toBe("");
    expect(s.recordCommentAt(3)).toBe("* 900");
  });

  it("いまの手順に続きをつないだ対局は、コメントも同じだけずらす", async () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    s.goToMoves(["7g7f"]);
    const buoy: GameRecord = { initialSfen: sfenMain(s.sfen()), moves: ["3c3d", "8h2b+"], comments: ["* 着いた局面", "* 1 手目", "* 2 手目"] };
    const { source, release } = deferredSource(buoy);
    release();
    await openPrecedentGame(() => s, sfenMain(s.sfen()), { ...game, ply: 0 }, source);
    expect(s.recordCommentAt(0)).toBe("");
    expect(s.recordCommentAt(1)).toBe("* 着いた局面");
    expect(s.recordCommentAt(2)).toBe("* 1 手目");
    expect(s.recordCommentAt(3)).toBe("* 2 手目");
  });
});
