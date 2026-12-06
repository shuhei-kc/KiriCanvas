// 読み筋 (pv) の検証と表記。tsshogi で 1 手ずつ確かめ、指せない手が出たらそこで切る
// (置換表の衝突などで起こりうる)。

import { Position } from "tsshogi";
import { japaneseMove } from "../shogi/notation";

export interface PvView {
  /** 指せた所までの USI */
  usi: string[];
  /** 同じ手の日本語表記 (▲△ つき) */
  labels: string[];
  /** 指せない手があって切った */
  cut: boolean;
}

/** sfen の局面から pv を指してみる。手数の無い SFEN でもよい */
export function validatePv(sfen: string, pv: readonly string[]): PvView {
  const parts = sfen.trim().split(/\s+/);
  const position = Position.newBySFEN(parts.length >= 4 ? parts.join(" ") : `${parts.join(" ")} 1`);
  if (!position) return { usi: [], labels: [], cut: pv.length > 0 };
  const usi: string[] = [];
  const labels: string[] = [];
  let last;
  for (const u of pv) {
    const move = position.createMoveByUSI(u);
    if (!move || !position.isValidMove(move)) return { usi, labels, cut: true };
    labels.push(japaneseMove(position, move, last, { mark: true }));
    usi.push(u);
    position.doMove(move, { ignoreValidation: true });
    last = move;
  }
  return { usi, labels, cut: false };
}

/** 表示用に手を並べる (max を超えた分は "…") */
export function pvText(labels: readonly string[], max = Infinity): string {
  const shown = labels.slice(0, max);
  return shown.join(" ") + (labels.length > shown.length ? " …" : "");
}
