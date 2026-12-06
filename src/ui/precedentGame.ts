// 前例の対局を棋譜 (履歴) として開く。

import { pathToSfen } from "../core/book/path";
import type { GameEnd } from "../core/formats/gameEnd";
import { type PrecedentGame, type PrecedentSource, sfenMain } from "../platform/precedents";
import type { Session } from "./session";

/** 終局ではない「理由」(対局の種類の印) */
const NOT_AN_END = new Set(["task", "designated"]);

/**
 * 対局を取り寄せて棋譜に読み込み、この局面 (here) に着いた手数を選ぶ。
 * 開始局面が定跡と同じならその対局の手順をそのまま (ShogiHome の前例タブと同じ)、
 * 違う開始局面の対局 (指定局面戦など) なら、いまの局面までの手順にこの対局の続きをつなぐ。
 *
 * 取り寄せている間に定跡を開き直した・別の局面へ移ったときは、何もしない ("stale")。
 * 遅れて届いた棋譜で、移ったあとの棋譜を上書きしないため。
 */
export async function openPrecedentGame(
  currentSession: () => Session,
  here: string,
  game: PrecedentGame,
  source: PrecedentSource,
): Promise<"opened" | "stale"> {
  const s = currentSession();
  const at = (x: Session) => sfenMain(x.sfen());
  if (at(s) !== here) return "stale";
  const record = await source.game(game.id);
  if (currentSession() !== s || at(s) !== here) return "stale";
  let moves: string[];
  let ply: number;
  /** 対局の i 手目の局面が、棋譜 (moves) の何手目の局面か */
  let shift: number;
  /** 対局のこの手数より前の局面は棋譜に無い (いまの手順に続きをつないだとき) */
  let from: number;
  if (record.initialSfen === sfenMain(s.rootSfen) && game.ply <= record.moves.length) {
    moves = record.moves;
    ply = game.ply;
    shift = 0;
    from = 0;
  } else {
    moves = [...s.moves, ...record.moves.slice(game.ply)];
    ply = s.moves.length;
    shift = s.moves.length - game.ply;
    from = game.ply;
  }
  if (sfenMain(pathToSfen(s.pathOf(moves), ply)) !== here) throw new Error("棋譜がこの局面を通っていません");
  const comments = new Map<string, string>();
  (record.comments ?? []).forEach((text, i) => {
    if (text && i >= from && i <= record.moves.length) comments.set(moves.slice(0, i + shift).join(" "), text);
  });
  // 終局: 前例の表にある理由と結果を、対局の最後の手の下に出す (棋譜は対局の最後まであるので、最後の手順が鍵)
  const ends = new Map<string, GameEnd>();
  if (game.endReason && !NOT_AN_END.has(game.endReason)) ends.set(moves.join(" "), { reason: game.endReason, winner: game.result });
  s.openRecord(moves, ply, [], comments, ends);
  return "opened";
}
