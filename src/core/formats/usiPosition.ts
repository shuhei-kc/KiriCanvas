// USI の position コマンドの 1 行 (`position startpos moves …` / `position sfen … moves …`) を、開始局面と手順にする。
// 外部ツールから受け取る手順の形。指せない手があれば null。

import { Record } from "tsshogi";

export interface PositionLine {
  /** 開始局面の SFEN (手数は 1 に直る) */
  startSfen: string;
  /** そこからの手順 (USI) */
  moves: string[];
}

export function parsePositionLine(line: string): PositionLine | null {
  const t = line.trim();
  if (!t.startsWith("position ")) return null;
  const record = Record.newByUSI(t);
  if (record instanceof Error) return null;
  const moves: string[] = [];
  for (let node = record.first.next; node; node = node.next) {
    const mv = node.move;
    if (!("usi" in mv)) break;
    moves.push(mv.usi);
  }
  // 手の数が合わなければ、途中に指せない手があった (読めた所までにはしない)
  const at = t.indexOf(" moves ");
  const given = at < 0 ? 0 : t.slice(at + 7).trim().split(/\s+/).filter(Boolean).length;
  if (moves.length !== given) return null;
  return { startSfen: record.initialPosition.sfen, moves };
}
