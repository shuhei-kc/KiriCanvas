// でたらめな操作を重ねるテストの道具。

import { Position, Square } from "tsshogi";

/** 決まった種から同じ並びを出す乱数 (失敗したときに再現できるように) */
export function rng(seed: number): () => number {
  let x = seed | 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

const legalCache = new Map<string, string[]>();
/** その局面で指せる手 (盤上の駒を動かす手だけ) */
export function legalMoves(sfen: string): string[] {
  const cached = legalCache.get(sfen);
  if (cached) return cached;
  const position = Position.newBySFEN(sfen)!;
  const out: string[] = [];
  for (let f = 0; f < 81; f++) {
    const from = Square.newByIndex(f);
    const piece = position.board.at(from);
    if (!piece || piece.color !== position.color) continue;
    for (let t = 0; t < 81; t++) {
      const m = position.createMove(from, Square.newByIndex(t));
      if (m && position.isValidMove(m)) out.push(m.usi);
    }
  }
  out.sort();
  legalCache.set(sfen, out);
  return out;
}
