// .sbk の指し手 (int32 のビットフィールド) と USI の相互変換。
//   bit 0-3   移動元の段 (1-9, 打つ手は 0)
//   bit 4-7   移動元の筋 (1-9, 打つ手は 0)
//   bit 8-11  移動先の段
//   bit 12-15 移動先の筋
//   bit 19    成り
//   bit 20-23 取った駒の駒種 (先後なし)
//   bit 24-28 動かした駒 (打つ手は打った駒)。0x10 = 後手の駒
//   bit 31    手番 (1 = 後手)
// 仕様は ShogiHome の specs/sbk-format.md と BookConv の book.proto を参照し、
// 実ファイル 2 つの全手を再生して確かめた。

import {
  type AppliedMove,
  type Board,
  MoveError,
  WHITE,
  appliedToUsi,
  pieceType,
  square,
  squareFile,
  squareRank,
} from "../shogi/board";

export interface SbkMoveFields {
  fromFile: number;
  fromRank: number;
  toFile: number;
  toRank: number;
  promote: boolean;
  captured: number;
  piece: number;
  white: boolean;
}

export function decodeSbkMove(code: number): SbkMoveFields {
  return {
    fromRank: code & 0xf,
    fromFile: (code >>> 4) & 0xf,
    toRank: (code >>> 8) & 0xf,
    toFile: (code >>> 12) & 0xf,
    promote: ((code >>> 19) & 1) === 1,
    captured: (code >>> 20) & 0xf,
    piece: (code >>> 24) & 0x1f,
    white: code < 0,
  };
}

export function sbkMoveToUsi(code: number): string {
  const m = decodeSbkMove(code);
  const to = `${m.toFile}${String.fromCharCode(96 + m.toRank)}`;
  if (m.fromFile === 0 && m.fromRank === 0) return `${"PLNSGBR"[(m.piece & 0xf) - 1]}*${to}`;
  return `${m.fromFile}${String.fromCharCode(96 + m.fromRank)}${to}${m.promote ? "+" : ""}`;
}

/** 盤に適用済みの手から .sbk の指し手コードを作る。 */
export function encodeSbkMove(m: AppliedMove, mover: number): number {
  const white = mover === WHITE;
  let code = 0;
  if (m.from >= 0) code |= squareRank(m.from) | (squareFile(m.from) << 4);
  code |= (squareRank(m.to) << 8) | (squareFile(m.to) << 12);
  if (m.promote) code |= 1 << 19;
  if (m.captured) code |= pieceType(m.captured) << 20;
  code |= (m.piece & 0x1f) << 24;
  if (white) code |= 1 << 31;
  return code | 0;
}

/**
 * .sbk の手を盤に適用する。ファイルに書かれた駒種・取った駒・手番が
 * 盤面と食い違えばエラーにする (壊れたファイルや形式の取り違えを早く見つけるため)。
 */
export function applySbkMove(board: Board, code: number): AppliedMove {
  const f = decodeSbkMove(code);
  if (f.white !== (board.turn === WHITE)) throw new MoveError(`turn mismatch in sbk move ${code}`);
  if (f.toFile < 1 || f.toFile > 9 || f.toRank < 1 || f.toRank > 9) {
    throw new MoveError(`invalid sbk move ${code}`);
  }
  let applied: AppliedMove;
  if (f.fromFile === 0 && f.fromRank === 0) {
    applied = board.applyUsi(sbkMoveToUsi(code));
  } else {
    if (f.fromFile < 1 || f.fromFile > 9 || f.fromRank < 1 || f.fromRank > 9) {
      throw new MoveError(`invalid sbk move ${code}`);
    }
    const from = square(f.fromFile, f.fromRank);
    const to = square(f.toFile, f.toRank);
    applied = board.applyBoardMove(from, to, f.promote, sbkMoveToUsi(code));
    if (pieceType(applied.piece) !== (f.piece & 0xf) || pieceType(applied.captured) !== f.captured) {
      board.undo(applied);
      throw new MoveError(`piece mismatch in sbk move ${sbkMoveToUsi(code)}`);
    }
  }
  return applied;
}

export { appliedToUsi };
