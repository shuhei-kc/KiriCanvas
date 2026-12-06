// 指し手の日本語表記はすべてここを通す (ツリー・棋譜欄・コピーで食い違わないように)。
// 表記は tsshogi の formatMove (KI2 式。「同　銀」の全角空白を含む) をそのまま使う。

import { type Move, type Position, formatMove } from "tsshogi";

export interface JapaneseMoveOptions {
  /** 先頭に ▲△ を付ける */
  mark?: boolean;
  /** 空白を詰める (記事用のコピー: 「△同銀」) */
  compact?: boolean;
}

export function japaneseMove(position: Position, move: Move, lastMove?: Move, opts: JapaneseMoveOptions = {}): string {
  let s = formatMove(position, move, { lastMove });
  if (opts.mark) s = s.replace(/^☗/, "▲").replace(/^☖/, "△");
  else s = s.replace(/^[☗☖▲△]/, "");
  if (opts.compact) s = s.replace(/[\s　]/g, "");
  return s;
}

/** 局面から手順を指しながら、各手の表記を並べる。指せない手があればそこで止める。 */
export function japaneseMoves(position: Position, usis: readonly string[], opts: JapaneseMoveOptions & { lastMove?: Move } = {}): string[] {
  const out: string[] = [];
  let last = opts.lastMove;
  for (const usi of usis) {
    const move = position.createMoveByUSI(usi);
    if (!move) break;
    out.push(japaneseMove(position, move, last, opts));
    if (!position.doMove(move, { ignoreValidation: true })) break;
    last = move;
  }
  return out;
}
