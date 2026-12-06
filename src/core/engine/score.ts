// 評価値の視点 (いちばん間違えやすい所)。
//
// | 場面 | 視点 |
// | --- | --- |
// | エンジンが出す値 | 探索している局面の **手番側** |
// | KiriCanvas の表示・.sbk の記録 | **先手から見た値** |
//
// 例: 後手番の局面を検討して score cp 150 → 後手が 150 良い → 表示は -150。

import type { EngineBound, EngineScore } from "./types";

export type Side = "b" | "w";

/** SFEN の手番 (手数の有無は問わない)。読めなければ先手 */
export function sideToMove(sfen: string): Side {
  return sfen.trim().split(/\s+/)[1] === "w" ? "w" : "b";
}

/** 手番側から見た値を、先手から見た値にする (後手番なら符号を反転。0 は 0 のまま) */
export function toBlackScore(score: EngineScore, side: Side): EngineScore {
  if (side === "b") return score;
  if (score.kind === "cp") return { kind: "cp", value: score.value === 0 ? 0 : -score.value };
  return { kind: "mate", plies: score.plies, win: !score.win };
}

/** 詰みの値を数に直すときの大きさ (cp では現れない大きさ。手数が短いほど大きい) */
export const MATE_VALUE = 100_000;

/** 並べ替え・矢印・比較に使う数 (その視点で大きいほど良い)。詰みは ±(MATE_VALUE − 手数) */
export function scoreValue(score: EngineScore | null): number | null {
  if (!score) return null;
  if (score.kind === "cp") return score.value;
  const v = MATE_VALUE - (score.plies ?? 0);
  return score.win ? v : -v;
}

/**
 * 表示の文字。cp は数 ("-150")、詰みは "詰 7" / "-詰 7" (手数が分からなければ "詰" / "-詰")。
 * 途中の値 (lowerbound / upperbound) は ↑ / ↓ を添える
 */
export function formatScore(score: EngineScore | null, bound: EngineBound | null = null): string {
  if (!score) return "";
  let s: string;
  if (score.kind === "cp") s = String(score.value);
  else {
    const n = score.plies === null ? "" : ` ${score.plies}`;
    s = `${score.win ? "" : "-"}詰${n}`;
  }
  if (bound === "lower") s += "↑";
  else if (bound === "upper") s += "↓";
  return s;
}

export interface DisplayedScore {
  /** 先手から見た値 */
  black: EngineScore;
  /** 先手から見た文字 */
  text: string;
  /** 先手から見た数 (cp。詰みは ±MATE_VALUE 寄り) */
  blackValue: number;
  /** 指す側 (探索した局面の手番) から見た数。並べ替え・矢印に使う */
  moverValue: number;
}

/** エンジンの値 (手番側から見た値) を、sfen の局面の表示用に直す */
export function displayEngineScore(score: EngineScore | null, sfen: string, bound: EngineBound | null = null): DisplayedScore | null {
  if (!score) return null;
  const black = toBlackScore(score, sideToMove(sfen));
  return { black, text: formatScore(black, bound), blackValue: scoreValue(black)!, moverValue: scoreValue(score)! };
}
