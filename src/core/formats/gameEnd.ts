// 棋譜の終局 (投了・千日手・時間切れ…)。盤に現れる手ではないので、手順の最後に付く印として持つ。
//
// 読み方は ShogiHome (tsshogi) と同じ: KIF・KI2・CSA・JKF の終局の手を、tsshogi が種類にしたものから写す。
// 対局サーバー (shogi-server) が CSA の最後に書くコメント `'summary:` は読まない (ShogiHome も読まない)。
// 理由の言葉は、前例の表 (KC2 の end_reason) と同じもの。

import { Color, type Record, type SpecialMove, SpecialMoveType } from "tsshogi";

export type GameWinner = "black" | "white" | "draw" | "";

export interface GameEnd {
  /** 理由 (toryo, time_up, sennichite, … 。知らない言葉はそのまま持つ) */
  reason: string;
  /** 勝った側 ("" = 決まっていない・分からない: 中断など) */
  winner: GameWinner;
}

const other = (turn: Color): GameWinner => (turn === Color.BLACK ? "white" : "black");
const same = (turn: Color): GameWinner => (turn === Color.BLACK ? "black" : "white");

/** 終局の種類ごとの理由と、勝つ側 (lose = 手番の側の負け、win = 手番の側の勝ち) */
const BY_TYPE: { [K in SpecialMoveType]?: [reason: string, result: "lose" | "win" | "draw" | ""] } = {
  [SpecialMoveType.RESIGN]: ["toryo", "lose"],
  [SpecialMoveType.INTERRUPT]: ["chudan", ""],
  [SpecialMoveType.MAX_MOVES]: ["max_moves", "draw"],
  [SpecialMoveType.IMPASS]: ["jishogi", "draw"],
  [SpecialMoveType.DRAW]: ["hikiwake", "draw"],
  [SpecialMoveType.REPETITION_DRAW]: ["sennichite", "draw"],
  [SpecialMoveType.MATE]: ["tsumi", "lose"],
  [SpecialMoveType.NO_MATE]: ["fuzumi", ""],
  [SpecialMoveType.TIMEOUT]: ["time_up", "lose"],
  [SpecialMoveType.FOUL_WIN]: ["illegal_move", "win"],
  [SpecialMoveType.FOUL_LOSE]: ["illegal_move", "lose"],
  [SpecialMoveType.ENTERING_OF_KING]: ["kachi", "win"],
  [SpecialMoveType.WIN_BY_DEFAULT]: ["fusensho", "win"],
  [SpecialMoveType.LOSE_BY_DEFAULT]: ["fusenpai", "lose"],
  [SpecialMoveType.TRY]: ["try", "lose"],
};

/**
 * 棋譜の終局の手 (tsshogi) を終局にする。turn = その手の手番 (最後の指し手の次に指す側)。
 * 開始局面の印は終局ではないので null。tsshogi の知らない言葉 (CSA の %MATTA など) は、言葉を小文字にして理由にする。
 *
 * 入玉宣言: CSA の `%KACHI` (JKF の KACHI も) は「宣言した」という記録だけで、認められたかは棋譜の手に無い。
 * なので勝った側は出さない。KIF・KI2 の「入玉勝ち」は言葉どおり勝ちなので、kachiWins を true にして呼ぶ
 * (tsshogi はどちらも同じ種類にするので、棋譜の形式で分ける)。
 */
export function endOfSpecialMove(move: SpecialMove, turn: Color, kachiWins = false): GameEnd | null {
  if (move.type === "any") {
    const reason = move.name.trim().toLowerCase().replace(/^[%#]/, "").replace(/[\s-]+/g, "_");
    return reason ? { reason, winner: "" } : null;
  }
  const known = BY_TYPE[move.type];
  if (!known) return null;
  const [reason, result] = known;
  if (move.type === SpecialMoveType.ENTERING_OF_KING && !kachiWins) return { reason, winner: "" };
  return { reason, winner: result === "lose" ? other(turn) : result === "win" ? same(turn) : result };
}

/**
 * 読み込んだ棋譜 (tsshogi) の終局を、開始局面からの手順ごとに集める (分岐も)。鍵は、終局の前までの手順を空白でつないだもの。
 * prefix はツリーの開始局面から棋譜の開始局面までの手順。kachiWins は endOfSpecialMove と同じ (KIF・KI2 の棋譜なら true)。
 */
export function collectEnds(record: Record, prefix: readonly string[], kachiWins = false): Map<string, GameEnd> {
  const out = new Map<string, GameEnd>();
  const first = record.initialPosition.color;
  const walk = (node: typeof record.first | null, acc: string[], turn: Color) => {
    for (let b = node; b; b = b.branch) {
      const mv = b.move;
      if ("usi" in mv) {
        if (b.next) walk(b.next, [...acc, mv.usi], turn === Color.BLACK ? Color.WHITE : Color.BLACK);
      } else {
        const end = endOfSpecialMove(mv, turn, kachiWins);
        if (end) out.set(acc.join(" "), end);
      }
    }
  };
  walk(record.first.next, [...prefix], first);
  return out;
}

/** KC2 kifudb/query.py の REASON_JA と同じ言葉 + 棋譜ファイルにだけある終局 */
const REASONS: { [reason: string]: string } = {
  toryo: "投了",
  resign: "投了",
  time_up: "時間切れ",
  illegal_move: "反則負け",
  illegal_action: "反則行為",
  sennichite: "千日手",
  oute_sennichite: "王手千日手",
  jishogi: "持将棋",
  kachi: "入玉宣言",
  illegal_kachi: "宣言失敗",
  hikiwake: "引き分け",
  max_moves: "最大手数",
  chudan: "中断",
  matta: "待った",
  uchifuzume: "打ち歩詰め",
  oute_kaihimore: "王手放置",
  outori: "王取り",
  tsumi: "詰み",
  fuzumi: "不詰",
  error: "エラー",
  abnormal: "異常終了",
  fusensho: "不戦勝",
  fusenpai: "不戦敗",
  try: "トライ",
  task: "課題局面",
  designated: "指定局面",
};

/** 理由の日本語 (知らない言葉はそのまま) */
export const endReasonLabel = (reason: string): string => REASONS[reason] ?? reason;

/** 勝った側の日本語 ("" = 決まっていない) */
export const winnerLabel = (winner: GameWinner): string => ({ black: "先手の勝ち", white: "後手の勝ち", draw: "引き分け", "": "" })[winner];
