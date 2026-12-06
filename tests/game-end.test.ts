// 棋譜の終局: 各形式・対局サーバーの終局を読む、棋譜に持つ、追従・前例で付く。
import { beforeEach, describe, expect, it } from "vitest";
import { Color, SpecialMoveType, anySpecialMove, importCSA, importKIF, specialMove } from "tsshogi";
import { Book } from "../src/core/book/book";
import { AddLine, History } from "../src/core/book/commands";
import { parseCsaGame } from "../src/core/formats/csaGame";
import { collectEnds, endOfSpecialMove, endReasonLabel, winnerLabel } from "../src/core/formats/gameEnd";
import { HIRATE_SFEN } from "../src/core/shogi/board";
import type { GameRecord, PrecedentGame, PrecedentSource } from "../src/platform/precedents";
import { sfenMain } from "../src/platform/precedents";
import { openPrecedentGame } from "../src/ui/precedentGame";
import { Session, session, ui } from "../src/ui/session";
import { followStarted, onFollowMessage } from "../src/ui/tools";

function sessionOf(...lines: string[][]): Session {
  const book = Book.create();
  const h = new History(book);
  for (const line of lines) h.run(new AddLine(book.roots[0], line));
  return new Session(book, "test.sbk");
}
const yes = async () => true;
const HEAD = "V2.2\nN+alice\nN-bob\nPI\n+\n";

describe("終局の種類", () => {
  it("手番の側から見た勝ち負けにする (ShogiHome と同じ)", () => {
    const of = (t: SpecialMoveType, turn: Color) => endOfSpecialMove(specialMove(t), turn);
    expect(of(SpecialMoveType.RESIGN, Color.BLACK)).toEqual({ reason: "toryo", winner: "white" });
    expect(of(SpecialMoveType.RESIGN, Color.WHITE)).toEqual({ reason: "toryo", winner: "black" });
    expect(of(SpecialMoveType.TIMEOUT, Color.WHITE)).toEqual({ reason: "time_up", winner: "black" });
    expect(of(SpecialMoveType.MATE, Color.BLACK)).toEqual({ reason: "tsumi", winner: "white" });
    expect(of(SpecialMoveType.FOUL_LOSE, Color.BLACK)).toEqual({ reason: "illegal_move", winner: "white" });
    expect(of(SpecialMoveType.FOUL_WIN, Color.BLACK)).toEqual({ reason: "illegal_move", winner: "black" });
    // 入玉宣言 (CSA・JKF) は宣言した記録だけ。KIF・KI2 の「入玉勝ち」は勝ち
    expect(of(SpecialMoveType.ENTERING_OF_KING, Color.WHITE)).toEqual({ reason: "kachi", winner: "" });
    expect(endOfSpecialMove(specialMove(SpecialMoveType.ENTERING_OF_KING), Color.WHITE, true)).toEqual({ reason: "kachi", winner: "white" });
    expect(of(SpecialMoveType.WIN_BY_DEFAULT, Color.BLACK)).toEqual({ reason: "fusensho", winner: "black" });
    expect(of(SpecialMoveType.LOSE_BY_DEFAULT, Color.BLACK)).toEqual({ reason: "fusenpai", winner: "white" });
    expect(of(SpecialMoveType.TRY, Color.WHITE)).toEqual({ reason: "try", winner: "black" });
    for (const [t, reason] of [
      [SpecialMoveType.REPETITION_DRAW, "sennichite"],
      [SpecialMoveType.IMPASS, "jishogi"],
      [SpecialMoveType.DRAW, "hikiwake"],
      [SpecialMoveType.MAX_MOVES, "max_moves"],
    ] as const)
      expect(of(t, Color.BLACK)).toEqual({ reason, winner: "draw" });
    expect(of(SpecialMoveType.INTERRUPT, Color.BLACK)).toEqual({ reason: "chudan", winner: "" });
    expect(of(SpecialMoveType.NO_MATE, Color.BLACK)).toEqual({ reason: "fuzumi", winner: "" });
    expect(of(SpecialMoveType.START, Color.BLACK)).toBeNull();
    // tsshogi の知らない言葉はそのまま理由に
    expect(endOfSpecialMove(anySpecialMove("MATTA"), Color.BLACK)).toEqual({ reason: "matta", winner: "" });
    expect(endOfSpecialMove(anySpecialMove("ERROR"), Color.BLACK)).toEqual({ reason: "error", winner: "" });
  });

  it("日本語にする (知らない理由はそのまま)", () => {
    expect(endReasonLabel("toryo")).toBe("投了");
    expect(endReasonLabel("time_up")).toBe("時間切れ");
    expect(endReasonLabel("oute_sennichite")).toBe("王手千日手");
    expect(endReasonLabel("illegal_kachi")).toBe("宣言失敗");
    expect(endReasonLabel("なにか")).toBe("なにか");
    expect([winnerLabel("black"), winnerLabel("white"), winnerLabel("draw"), winnerLabel("")]).toEqual(["先手の勝ち", "後手の勝ち", "引き分け", ""]);
  });
});

describe("CSA の棋譜の終局", () => {
  it("% の手を読む", () => {
    expect(parseCsaGame(`${HEAD}+7776FU\n%TORYO\n`)?.end).toEqual({ reason: "toryo", winner: "black" });
    expect(parseCsaGame(`${HEAD}+7776FU\n%SENNICHITE\n`)?.end).toEqual({ reason: "sennichite", winner: "draw" });
    expect(parseCsaGame(`${HEAD}+7776FU\n%TIME_UP\n`)?.end).toEqual({ reason: "time_up", winner: "black" });
    // 入玉宣言は宣言した記録だけなので、勝った側は出さない
    expect(parseCsaGame(`${HEAD}+7776FU\n%KACHI\n`)?.end).toEqual({ reason: "kachi", winner: "" });
    expect(parseCsaGame(`${HEAD}+7776FU\n%CHUDAN\n`)?.end).toEqual({ reason: "chudan", winner: "" });
    // 対局中
    expect(parseCsaGame(`${HEAD}+7776FU\n`)?.end).toBeNull();
  });

  it("対局サーバーの 'summary: は読まない (ShogiHome と同じ)", () => {
    // % の手が無ければ、summary があっても終局にしない
    const timeUp = parseCsaGame(`${HEAD}+7776FU\nT1\n-3334FU\nT2\n'summary:time up:alice lose:bob win\n'$END_TIME:x\n`);
    expect(timeUp?.moves).toEqual(["7g7f", "3c3d"]);
    expect(timeUp?.end).toBeNull();
    // % の手があれば、summary に何と書かれていてもその手のとおり
    expect(parseCsaGame(`${HEAD}+7776FU\n%TORYO\n'summary:abnormal:alice win:bob lose\n`)?.end).toEqual({ reason: "toryo", winner: "black" });
    expect(parseCsaGame(`${HEAD}+7776FU\n%KACHI\n'summary:illegal kachi:alice win:bob lose\n`)?.end).toEqual({ reason: "kachi", winner: "" });
  });
});

describe("棋譜ファイルの終局", () => {
  const KIF = ["手合割：平手", "手数----指手---------消費時間--", "   1 ７六歩(77)", "   2 ３四歩(33)", "   3 投了", "", "変化：2手", "   2 ８四歩(83)", "   3 ２六歩(27)", "   4 千日手", ""].join("\n");

  it("本譜と変化の終局を、手順ごとに集める", () => {
    const record = importKIF(KIF);
    if (record instanceof Error) throw record;
    expect(collectEnds(record, [])).toEqual(
      new Map([
        ["7g7f 3c3d", { reason: "toryo", winner: "white" }],
        ["7g7f 8c8d 2g2f", { reason: "sennichite", winner: "draw" }],
      ]),
    );
    const csa = importCSA(`${HEAD}+7776FU\n%TIME_UP\n`);
    if (csa instanceof Error) throw csa;
    expect(collectEnds(csa, ["x"])).toEqual(new Map([["x 7g7f", { reason: "time_up", winner: "black" }]]));
  });

  it("貼り付けた棋譜の終局を持ち、棋譜を消す・開き直すと消える", async () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    await s.loadRecord(KIF, true, yes, { quiet: true });
    expect(s.record.moves).toEqual(["7g7f", "3c3d"]);
    expect(s.recordEndOf(["7g7f", "3c3d"])).toEqual({ reason: "toryo", winner: "white" });
    expect(s.recordEndOf(["7g7f", "8c8d", "2g2f"])).toEqual({ reason: "sennichite", winner: "draw" });
    expect(s.recordEndOf(["7g7f"])).toBeNull();
    await s.loadRecord("position startpos moves 7g7f 3c3d", false, yes, { quiet: true });
    expect(s.recordEndOf(["7g7f", "3c3d"])).toBeNull();
    await s.loadRecord(`${HEAD}+7776FU\n-3334FU\n%MAX_MOVES\n`, false, yes, { quiet: true });
    expect(s.recordEndOf(["7g7f", "3c3d"])).toEqual({ reason: "max_moves", winner: "draw" });
    s.clearRecord();
    expect(s.recordEndOf(["7g7f", "3c3d"])).toBeNull();
  });

  it("入玉宣言: CSA・JKF は勝った側を出さず、KIF の「入玉勝ち」は出す", async () => {
    const s = sessionOf(["7g7f"]);
    await s.loadRecord(`${HEAD}+7776FU\n%KACHI\n`, false, yes, { quiet: true });
    expect(s.recordEndOf(["7g7f"])).toEqual({ reason: "kachi", winner: "" });
    const jkf = { header: {}, moves: [{}, { move: { color: 0, from: { x: 7, y: 7 }, to: { x: 7, y: 6 }, piece: "FU" } }, { special: "KACHI" }] };
    await s.loadRecord(JSON.stringify(jkf), false, yes, { quiet: true });
    expect(s.recordEndOf(["7g7f"])).toEqual({ reason: "kachi", winner: "" });
    await s.loadRecord("手合割：平手\n手数----指手---------消費時間--\n   1 ７六歩(77)\n   2 入玉勝ち\n", false, yes, { quiet: true });
    expect(s.recordEndOf(["7g7f"])).toEqual({ reason: "kachi", winner: "white" });
  });

  it("JKF も読む", async () => {
    const s = sessionOf(["7g7f"]);
    const jkf = { header: {}, moves: [{}, { move: { color: 0, from: { x: 7, y: 7 }, to: { x: 7, y: 6 }, piece: "FU" } }, { special: "TORYO" }] };
    await s.loadRecord(JSON.stringify(jkf), false, yes, { quiet: true });
    expect(s.record.moves).toEqual(["7g7f"]);
    expect(s.recordEndOf(["7g7f"])).toEqual({ reason: "toryo", winner: "black" });
  });
});

describe("追従・前例の終局", () => {
  const csa = (text: string) => onFollowMessage({ kind: "csa", run: 9, bytes: [...new TextEncoder().encode(text)] });
  let s: Session;
  beforeEach(() => {
    s = sessionOf(["7g7f", "3c3d"]);
    session.value = s;
    ui.addToTree = false;
    followStarted(9, "中継");
  });

  it("終局が届いたら付き、次の対局が始まったら消える", () => {
    csa(`${HEAD}+7776FU\n-3334FU\n`);
    expect(s.recordEndOf(["7g7f", "3c3d"])).toBeNull();
    csa(`${HEAD}+7776FU\n-3334FU\n%TORYO\n'summary:toryo:alice lose:bob win\n`);
    expect(s.record.moves).toEqual(["7g7f", "3c3d"]);
    expect(s.recordEndOf(["7g7f", "3c3d"])).toEqual({ reason: "toryo", winner: "white" });
    csa(`${HEAD}+2726FU\n`);
    expect(s.record.moves).toEqual(["2g2f"]);
    expect(s.recordEndOf(["7g7f", "3c3d"])).toBeNull();
    // position の行で届いたときは、終局に触らない
    csa(`${HEAD}+2726FU\n%CHUDAN\n`);
    onFollowMessage({ kind: "position", run: 9, line: "position startpos moves 2g2f" });
    expect(s.recordEndOf(["2g2f"])).toEqual({ reason: "chudan", winner: "" });
  });

  it("前例の対局: 表の理由と結果が、最後の手の下に付く", async () => {
    const game: PrecedentGame = { id: "db:1", date: "2026-11-05", black: "a", white: "b", moveUsi: "3c3d", result: "black", endReason: "time_up", ply: 1, plyCount: 3, source: "floodgate", url: null };
    const record: GameRecord = { initialSfen: HIRATE_SFEN, moves: ["7g7f", "3c3d", "8h2b+"] };
    const source = { game: async () => record } as unknown as PrecedentSource;
    s.goToMoves(["7g7f"]);
    expect(await openPrecedentGame(() => s, sfenMain(s.sfen()), game, source)).toBe("opened");
    expect(s.recordEndOf(record.moves)).toEqual({ reason: "time_up", winner: "black" });
    s.goToMoves(["7g7f"]);
    expect(await openPrecedentGame(() => s, sfenMain(s.sfen()), { ...game, endReason: "designated" }, source)).toBe("opened");
    expect(s.recordEndOf(record.moves)).toBeNull();
  });
});
