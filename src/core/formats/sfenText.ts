// 貼り付けた文字が「局面だけ」(指し手の無い SFEN) かを見分ける。
//
//   lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1
//   sfen <SFEN> / position sfen <SFEN> / startpos / position startpos   (moves の後に手が無いものも)
//
// 指し手の付いたもの (… moves 7g7f …) は棋譜として読む (ここでは null)。

import { Position } from "tsshogi";
import { HIRATE_SFEN } from "../shogi/board";

/** 局面だけの SFEN なら、手数つきの SFEN を返す。そうでなければ null */
export function bareSfen(text: string): string | null {
  let t = text.trim().replace(/\s+/g, " ");
  if (t.startsWith("position ")) t = t.slice(9);
  const moves = / ?\bmoves\b/.exec(t);
  if (moves) {
    if (t.slice(moves.index + moves[0].length).trim()) return null;
    t = t.slice(0, moves.index).trim();
  }
  if (t === "startpos") return `${HIRATE_SFEN} 1`;
  if (t.startsWith("sfen ")) t = t.slice(5);
  const parts = t.split(" ");
  if (parts.length === 3) parts.push("1");
  if (parts.length !== 4) return null;
  const sfen = parts.join(" ");
  return Position.isValidSFEN(sfen) ? sfen : null;
}
