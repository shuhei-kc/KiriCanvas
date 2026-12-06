// 外部ツールから手順を受け取る: position の行の読み取り、棋譜への入れ方、追従の状態、1 回きりのツールが返した手順。
// プロセスの側 (行の受け取り・間引き・止め方) は Rust のテスト (src-tauri/src/tools.rs)。
import { beforeEach, describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, History } from "../src/core/book/commands";
import { decodeCsaBytes, parseCsaGame } from "../src/core/formats/csaGame";
import { parsePositionLine } from "../src/core/formats/usiPosition";
import { HIRATE_SFEN } from "../src/core/shogi/board";
import { Session, session, ui } from "../src/ui/session";
import { selectTab, tabs } from "../src/ui/tabs";
import { followDetached, followStarted, followUi, onFollowMessage, resumeFollow, showReturned } from "../src/ui/tools";

function sessionOf(...lines: string[][]): Session {
  const book = Book.create();
  const h = new History(book);
  for (const line of lines) h.run(new AddLine(book.roots[0], line));
  return new Session(book, "test.sbk");
}
const START = `${HIRATE_SFEN} 1`;
const inBook = (s: Session, moves: string[]): boolean => {
  let st = s.book.roots[0];
  for (const usi of moves) {
    const i = s.book.findMove(st, usi);
    if (i < 0) return false;
    st = s.book.nextOf(st, i);
  }
  return true;
};

describe("position の行", () => {
  it("開始局面と手順にする", () => {
    expect(parsePositionLine("position startpos moves 7g7f 3c3d 8h2b+")).toEqual({ startSfen: START, moves: ["7g7f", "3c3d", "8h2b+"] });
    expect(parsePositionLine("position startpos")).toEqual({ startSfen: START, moves: [] });
    const sfen = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2";
    // 手数は読むときに 1 に直る (局面を引くのには使わない)
    expect(parsePositionLine(`position sfen ${sfen} moves 3c3d`)).toEqual({ startSfen: sfen.replace(/ 2$/, " 1"), moves: ["3c3d"] });
  });

  it("position でない行・指せない手のある行は読まない", () => {
    expect(parsePositionLine("info depth 3")).toBeNull();
    expect(parsePositionLine("startpos moves 7g7f")).toBeNull();
    expect(parsePositionLine("position startpos moves 7g7f 7g7f")).toBeNull();
    expect(parsePositionLine("position startpos moves 7g7f xx")).toBeNull();
  });
});

describe("届いた局面に棋譜を合わせる (receiveLine)", () => {
  const off = { addToTree: false };

  it("最後の局面にいる間は届いた局面へ動く。定跡には足さない (ツリーにある局面は選ぶ)", () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    expect(s.receiveLine(START, ["7g7f"], off)).toBe(true);
    expect(s.moves).toEqual(["7g7f"]);
    expect(s.outsideBook).toBe(false);
    s.receiveLine(START, ["7g7f", "3c3d", "2g2f"], off);
    expect(s.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.outsideBook).toBe(true);
    expect(inBook(s, ["7g7f", "3c3d", "2g2f"])).toBe(false);
    expect(s.history.depth).toBe(0);
  });

  it("途中の局面を見ている間は、後ろに足すだけで位置は動かさない", () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    s.receiveLine(START, ["7g7f", "3c3d"], off);
    s.seek(1);
    s.receiveLine(START, ["7g7f", "3c3d", "2g2f", "8c8d"], off);
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "2g2f", "8c8d"]);
    expect(s.record.ply).toBe(1);
    expect(s.moves).toEqual(["7g7f"]);
  });

  it("続きでなければ棋譜ごと置き換える (新しい対局・待った)。見ていた局面が残っていれば動かさない", () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    s.receiveLine(START, ["7g7f", "3c3d", "2g2f"], off);
    // 待った (最後にいた): 届いた局面へ
    s.receiveLine(START, ["7g7f", "3c3d"], off);
    expect(s.record.moves).toEqual(["7g7f", "3c3d"]);
    expect(s.record.ply).toBe(2);
    // 1 手目を見ている間に、2 手目から違う手順に: 1 手目は残っているので動かさない
    s.seek(1);
    s.receiveLine(START, ["7g7f", "8c8d", "2g2f"], off);
    expect(s.record.moves).toEqual(["7g7f", "8c8d", "2g2f"]);
    expect(s.record.ply).toBe(1);
    // 見ていた局面が無くなる置き換え (新しい対局): 最後へ
    s.receiveLine(START, ["2g2f", "8c8d"], off);
    expect(s.moves).toEqual(["2g2f", "8c8d"]);
  });

  it("「盤の手をツリーに追加」が ON なら、定跡の局面から先の新しい手を足す (Undo は 1 行で 1 回分)", () => {
    const s = sessionOf(["7g7f"]);
    const on = { addToTree: true };
    s.receiveLine(START, ["7g7f", "3c3d", "2g2f"], on);
    expect(inBook(s, ["7g7f", "3c3d", "2g2f"])).toBe(true);
    expect(s.history.depth).toBe(1);
    expect(s.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.outsideBook).toBe(false);
    // 途中を見ていても、届いたときに足す (位置は動かさない)
    s.seek(1);
    s.receiveLine(START, ["7g7f", "3c3d", "2g2f", "8c8d"], on);
    expect(inBook(s, ["7g7f", "3c3d", "2g2f", "8c8d"])).toBe(true);
    expect(s.history.depth).toBe(2);
    expect(s.record.ply).toBe(1);
    // 定跡にある手順が届いても足さない
    s.receiveLine(START, ["7g7f", "3c3d", "2g2f", "8c8d"], on);
    expect(s.history.depth).toBe(2);
    s.undo();
    expect(inBook(s, ["7g7f", "3c3d", "2g2f", "8c8d"])).toBe(false);
    expect(inBook(s, ["7g7f", "3c3d", "2g2f"])).toBe(true);
  });

  it("棋譜が定跡に無い局面まで来ていたら、ON にしてもその先は足さない (盤で指すのと同じ)", () => {
    const s = sessionOf(["7g7f"]);
    s.receiveLine(START, ["7g7f", "3c3d"], off);
    s.receiveLine(START, ["7g7f", "3c3d", "2g2f"], { addToTree: true });
    expect(inBook(s, ["7g7f", "3c3d"])).toBe(false);
    expect(s.history.depth).toBe(0);
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
  });

  it("途中の局面から始まる行は、そこまでの手順につなぐ。ツリーに無い開始局面は入れない", () => {
    const s = sessionOf(["7g7f", "3c3d"]);
    const after = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2";
    expect(s.receiveLine(after, ["3c3d"], off)).toBe(true);
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
    const other = "lnsgkgsnl/1r5b1/ppppppppp/9/9/7P1/PPPPPPP1P/1B5R1/LNSGKGSNL w - 2";
    expect(s.receiveLine(other, ["3c3d"], off)).toBe(false);
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
  });
});

describe("追従", () => {
  const pos = (run: number, moves: string) => onFollowMessage({ kind: "position", run, line: `position startpos${moves ? ` moves ${moves}` : ""}` });
  let s: Session;
  beforeEach(() => {
    s = sessionOf(["7g7f", "3c3d"]);
    session.value = s;
    ui.addToTree = false;
    followStarted(7, "中継");
  });

  it("届いた局面に棋譜を合わせ続ける。前の追従の知らせ・読めない行は捨てる", () => {
    pos(7, "7g7f");
    pos(6, "2g2f");
    onFollowMessage({ kind: "position", run: 7, line: "position startpos moves 7g7f 7g7f" });
    expect(s.moves).toEqual(["7g7f"]);
    pos(7, "7g7f 3c3d 2g2f");
    expect(s.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(followUi.latestPly).toBe(3);
    expect(followDetached()).toBe(false);
  });

  it("違う手を指して手順から外れたら入れるのをやめ、「最新へ戻る」で最後に届いた手順に戻る", () => {
    pos(7, "7g7f 3c3d");
    expect(followDetached()).toBe(false);
    s.seek(1);
    s.play("8c8d");
    expect(followDetached()).toBe(true);
    pos(7, "7g7f 3c3d 2g2f 4c4d");
    expect(s.moves).toEqual(["7g7f", "8c8d"]);
    expect(followUi.latestPly).toBe(4);
    resumeFollow();
    expect(s.moves).toEqual(["7g7f", "3c3d", "2g2f", "4c4d"]);
    expect(followDetached()).toBe(false);
    pos(7, "7g7f 3c3d 2g2f 4c4d 2f2e");
    expect(s.record.ply).toBe(5);
  });

  /** 棋譜の木の手順をすべて (本譜が先頭) */
  const lines = (): string[] => {
    const out: string[] = [];
    const walk = (nodes: readonly { usi: string; children: readonly unknown[] }[], acc: string[]) => {
      for (const n of nodes) {
        const line = [...acc, n.usi];
        const kids = n.children as readonly { usi: string; children: readonly unknown[] }[];
        if (kids.length) walk(kids, line);
        else out.push(line.join(" "));
      }
    };
    walk(s.record.variations, []);
    return out;
  };

  it("「最新へ戻る」: 届いた手順が最後に受け取った手順の続きなら、自分で指した変化は残り、届いた手順が本譜として伸びる", () => {
    pos(7, "7g7f 3c3d");
    // 途中から変化を指す
    s.seek(1);
    s.play("8c8d");
    s.play("2g2f");
    pos(7, "7g7f 3c3d 2g2f 4c4d");
    resumeFollow();
    expect(s.moves).toEqual(["7g7f", "3c3d", "2g2f", "4c4d"]);
    expect(s.record.onMainLine).toBe(true);
    expect(lines()).toEqual(["7g7f 3c3d 2g2f 4c4d", "7g7f 8c8d 2g2f"]);
    expect(followDetached()).toBe(false);
    // 最後の局面から自分で先を指して外れたときも、届いた手が本譜で、自分の手は変化
    s.play("6g6f");
    expect(followDetached()).toBe(true);
    pos(7, "7g7f 3c3d 2g2f 4c4d 2f2e");
    resumeFollow();
    expect(s.moves).toEqual(["7g7f", "3c3d", "2g2f", "4c4d", "2f2e"]);
    expect(s.record.onMainLine).toBe(true);
    expect(lines()).toEqual(["7g7f 3c3d 2g2f 4c4d 2f2e", "7g7f 3c3d 2g2f 4c4d 6g6f", "7g7f 8c8d 2g2f"]);
    // 戻ったあとは、ふつうに続きを足す
    pos(7, "7g7f 3c3d 2g2f 4c4d 2f2e 8c8d");
    expect(s.record.ply).toBe(6);
    expect(lines().length).toBe(3);
  });

  it("「最新へ戻る」: 外れている間に新しい対局・待ったになっていたら、棋譜ごと置き換える (変化も消える)", () => {
    pos(7, "7g7f 3c3d");
    s.seek(1);
    s.play("8c8d");
    pos(7, "2g2f 8c8d");
    resumeFollow();
    expect(s.moves).toEqual(["2g2f", "8c8d"]);
    expect(lines()).toEqual(["2g2f 8c8d"]);
    // 待った (最後に受け取った手順より短い)
    s.seek(1);
    s.play("3c3d");
    pos(7, "2g2f");
    resumeFollow();
    expect(s.moves).toEqual(["2g2f"]);
    expect(lines()).toEqual(["2g2f"]);
  });

  it("外れていないときの新しい対局も、今までどおり棋譜ごと置き換える", () => {
    pos(7, "7g7f 3c3d");
    pos(7, "2g2f");
    expect(lines()).toEqual(["2g2f"]);
  });

  it("別の開始局面のタブへ移ると外れた扱いになり、同じ開始局面のどのタブへ戻っても続く (棋譜は開始局面ごとに 1 つ)", () => {
    const other = new Session(Book.create("lnsgkgsnl/1r7/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1"), "other.sbk");
    const same = sessionOf(["7g7f"]);
    same.goToMoves(["7g7f"]); // このタブに前からあった棋譜
    tabs.value = [s, other, same];
    pos(7, "7g7f 3c3d");
    selectTab(other);
    expect(followDetached()).toBe(true);
    pos(7, "7g7f 3c3d 2g2f");
    expect(other.record.moves).toEqual([]);
    // 始めたタブではない、同じ開始局面のタブへ: 棋譜が同じものなので外れていない
    selectTab(same);
    expect(same.record.moves).toEqual(["7g7f", "3c3d"]);
    expect(followDetached()).toBe(false);
    pos(7, "7g7f 3c3d 2g2f 4c4d");
    expect(same.moves).toEqual(["7g7f", "3c3d", "2g2f", "4c4d"]);
    // 別の開始局面を挟んで、始めたタブへ戻っても続く
    selectTab(other);
    expect(followDetached()).toBe(true);
    selectTab(s);
    expect(followDetached()).toBe(false);
    expect(s.moves).toEqual(["7g7f", "3c3d", "2g2f", "4c4d"]);
    pos(7, "7g7f 3c3d 2g2f 4c4d 2f2e");
    expect(s.moves).toEqual(["7g7f", "3c3d", "2g2f", "4c4d", "2f2e"]);
    expect(followDetached()).toBe(false);
  });

  it("途中を見ているだけなら外れていない。「最新へ戻る」は出さず、後ろに足し続ける", () => {
    pos(7, "7g7f 3c3d");
    s.seek(0);
    expect(followDetached()).toBe(false);
    pos(7, "7g7f 3c3d 2g2f");
    expect(s.record.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.record.ply).toBe(0);
  });

  it("「盤の手をツリーに追加」に従って定跡に足す", () => {
    ui.addToTree = true;
    pos(7, "7g7f 3c3d 2g2f");
    expect(inBook(s, ["7g7f", "3c3d", "2g2f"])).toBe(true);
    ui.addToTree = false;
    pos(7, "7g7f 3c3d 2g2f 8c8d");
    expect(inBook(s, ["7g7f", "3c3d", "2g2f", "8c8d"])).toBe(false);
  });

  it("ツールが終わったら見出しに残す。そのあとの知らせは捨てる", () => {
    pos(7, "7g7f");
    onFollowMessage({ kind: "end", run: 7, code: 3 });
    expect(followUi.status).toBe("ended");
    expect(followUi.code).toBe(3);
    pos(7, "7g7f 3c3d");
    expect(s.moves).toEqual(["7g7f"]);
  });

  it("ツリーに無い開始局面は入れず、理由を出す。入れられる行が来たら消える", () => {
    onFollowMessage({ kind: "position", run: 7, line: "position sfen lnsgkgsnl/1r5b1/ppppppppp/9/9/7P1/PPPPPPP1P/1B5R1/LNSGKGSNL w - 2 moves 3c3d" });
    expect(followUi.problem).not.toBe("");
    expect(s.moves).toEqual([]);
    pos(7, "7g7f");
    expect(followUi.problem).toBe("");
    expect(s.moves).toEqual(["7g7f"]);
  });
});

describe("追従で CSA の棋譜を受け取る", () => {
  const HEAD = "V2.2\nN+先手\nN-後手\nPI\n+\n";
  const EUC_SENTE = [0xc0, 0xe8, 0xbc, 0xea]; // 「先手」(EUC-JP)
  const SJIS_GOTE = [0x8c, 0xe3, 0x8e, 0xe8]; // 「後手」(Shift_JIS)
  const bytes = (...parts: (string | number[])[]): number[] => parts.flatMap((p) => (typeof p === "string" ? [...new TextEncoder().encode(p)] : p));
  const csa = (run: number, ...parts: (string | number[])[]) => onFollowMessage({ kind: "csa", run, bytes: bytes(...parts) });
  let s: Session;
  beforeEach(() => {
    s = sessionOf(["7g7f", "3c3d"]);
    session.value = s;
    ui.addToTree = false;
    followStarted(7, "中継");
  });

  it("開始局面・本譜・コメントにする (投了のコメントは前の局面に付く)", () => {
    const game = parseCsaGame(`${HEAD}+7776FU\nT1\n'** 30 -3334FU\n-3334FU\nT2\n'** -20\n%TORYO\n'** おわり\n`);
    expect(game).toEqual({
      startSfen: START,
      moves: ["7g7f", "3c3d"],
      comments: new Map([
        ["7g7f", "* 30 -3334FU"],
        ["7g7f 3c3d", "* -20\n* おわり"],
      ]),
      end: { reason: "toryo", winner: "white" },
    });
    expect(parseCsaGame("これは棋譜ではない")).toBeNull();
    // 指せない手のある棋譜は読まない
    expect(parseCsaGame(`${HEAD}+7776FU\n-7776FU\n`)).toBeNull();
  });

  it("文字コードは行ごとに見る (UTF-8 と EUC-JP と Shift_JIS が混ざっていても読む)", () => {
    const text = decodeCsaBytes(Uint8Array.from(bytes("'** 評価値\r\n'** ", EUC_SENTE, "\n'** ", SJIS_GOTE, "\n+7776FU")));
    expect(text).toBe("'** 評価値\n'** 先手\n'** 後手\n+7776FU");
  });

  it("届いた棋譜に合わせ、コメントを棋譜に付ける。指し手より後に届いたコメントも付く", () => {
    csa(7, HEAD, "+7776FU\nT1\n");
    expect(s.moves).toEqual(["7g7f"]);
    expect(s.recordCommentAt(1)).toBe("");
    const before = ui.revision;
    csa(7, HEAD, "+7776FU\nT1\n'** 30 -3334FU\n");
    expect(s.moves).toEqual(["7g7f"]);
    expect(s.recordCommentAt(1)).toBe("* 30 -3334FU");
    expect(ui.revision).toBeGreaterThan(before);
    csa(7, HEAD, "+7776FU\nT1\n'** 30 -3334FU\n-3334FU\nT1\n'** ", EUC_SENTE, "\n");
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
    expect(s.recordCommentAt(1)).toBe("* 30 -3334FU");
    expect(s.recordCommentAt(2)).toBe("* 先手");
    // 定跡には足さない
    expect(s.history.depth).toBe(0);
  });

  it("新しい対局が届いたら棋譜ごと置き換わり、前の対局のコメントは残らない。読めない棋譜は捨てる", () => {
    csa(7, HEAD, "+7776FU\n'** 30\n-3334FU\n'** 40\n");
    csa(7, "こわれた棋譜");
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
    csa(7, HEAD);
    expect(s.moves).toEqual([]);
    csa(7, HEAD, "+2726FU\n'** 5\n");
    expect(s.moves).toEqual(["2g2f"]);
    expect(s.recordCommentAt(1)).toBe("* 5");
    expect(s.recordCommentOf(["7g7f"])).toBe("");
  });

  it("手順から外れている間はコメントも入れず、「最新へ戻る」で入る。position の行はコメントを触らない", () => {
    csa(7, HEAD, "+7776FU\n'** 30\n");
    s.seek(0);
    s.play("2g2f");
    expect(followDetached()).toBe(true);
    csa(7, HEAD, "+7776FU\n'** 30\n-3334FU\n'** 40\n");
    expect(s.recordCommentOf(["7g7f", "3c3d"])).toBe("");
    resumeFollow();
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
    expect(s.recordCommentAt(2)).toBe("* 40");
    onFollowMessage({ kind: "position", run: 7, line: "position startpos moves 7g7f 3c3d 2g2f" });
    expect(s.moves).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(s.recordCommentAt(2)).toBe("* 40");
  });

  it("途中の局面から始まる棋譜は、その局面までの手順につなぎ、コメントもその先に付く", () => {
    const board =
      "P1-KY-KE-GI-KI-OU-KI-GI-KE-KY\nP2 * -HI *  *  *  *  * -KA * \nP3-FU-FU-FU-FU-FU-FU-FU-FU-FU\nP4 *  *  *  *  *  *  *  *  * \nP5 *  *  *  *  *  *  *  *  * \n" +
      "P6 *  * +FU *  *  *  *  *  * \nP7+FU+FU * +FU+FU+FU+FU+FU+FU\nP8 * +KA *  *  *  *  * +HI * \nP9+KY+KE+GI+KI+OU+KI+GI+KE+KY\n-\n";
    csa(7, "V2.2\n", board, "'** はじめ\n-3334FU\n'** 40\n");
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
    expect(s.recordCommentAt(1)).toBe("* はじめ");
    expect(s.recordCommentAt(2)).toBe("* 40");
  });
});

describe("1 回きりのツールが返した手順", () => {
  const result = (position: string | null) => ({ code: 0, timedOut: false, stdout: ["見つけました"], stderr: [], position });
  let s: Session;
  beforeEach(() => {
    s = sessionOf(["7g7f"]);
    session.value = s;
  });
  const mark = () => ({ session: s, key: `${s.record.moves.join(" ")}@${s.record.ply}` });

  it("すぐ棋譜にする (定跡には足さない)", async () => {
    await showReturned("探す: 見つけました", "info", result("position startpos moves 7g7f 3c3d"), mark());
    expect(s.moves).toEqual(["7g7f", "3c3d"]);
    expect(inBook(s, ["7g7f", "3c3d"])).toBe(false);
    expect(ui.message).toBe("探す: 見つけました");
    expect(ui.messageAction).toBeNull();
  });

  it("ツールが終わる前に局面を動かしていたら棋譜を替えず、「手順を開く」に回す", async () => {
    const before = mark();
    s.play("7g7f");
    await showReturned("探す: 見つけました", "info", result("position startpos moves 2g2f 8c8d"), before);
    expect(s.moves).toEqual(["7g7f"]);
    expect(ui.messageAction?.label).toBe("手順を開く");
    ui.messageAction!.run();
    await Promise.resolve();
    await Promise.resolve();
    expect(s.moves).toEqual(["2g2f", "8c8d"]);
  });

  it("手順を返さないツール・失敗したツールは、知らせるだけ", async () => {
    await showReturned("探す: 見つけました", "info", result(null), mark());
    expect(s.moves).toEqual([]);
    await showReturned("探す: 失敗しました", "error", result("position startpos moves 7g7f"), mark());
    expect(s.moves).toEqual([]);
    expect(ui.messageKind).toBe("error");
  });
});
