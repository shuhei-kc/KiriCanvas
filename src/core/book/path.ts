// 手順 (どの局面からどの手を辿ったか)。
// 定跡は同じ局面を 1 つにまとめるが、棋譜として書き出すのは「実際に辿った手順」。
// 手順は指し手の列だけで持つので、途中の指し手を定跡から消しても手順自体は壊れない。

import { Position, Record, exportCSA, exportKI2, exportKIF } from "tsshogi";
import type { Book } from "./book";
import { HIRATE_SFEN } from "../shogi/board";
import { japaneseMoves } from "../shogi/notation";

export interface BookPath {
  /** 開始局面の SFEN (手数つきでもよい) */
  readonly rootSfen: string;
  readonly moves: readonly string[];
}

export function pathFromRoot(book: Book, root: number, moves: readonly string[] = []): BookPath {
  const sfen = book.rootSfen.get(root);
  if (sfen === undefined) throw new Error(`state ${root} is not a root`);
  return { rootSfen: sfen, moves };
}

/** 手順を定跡上で辿る。消された指し手の手前で止まる。 */
export function resolvePath(book: Book, path: BookPath): { states: number[]; complete: boolean } {
  let cur = book.findStateBySfen(path.rootSfen);
  if (cur < 0) return { states: [], complete: false };
  const states = [cur];
  for (const usi of path.moves) {
    const i = book.findMove(cur, usi);
    if (i < 0) return { states, complete: false };
    cur = book.nextOf(cur, i);
    if (cur < 0) return { states, complete: false };
    states.push(cur);
  }
  return { states, complete: true };
}

function withPly(sfen: string): { main: string; ply: number } {
  const parts = sfen.trim().split(/\s+/);
  const ply = parts.length >= 4 ? Number(parts[3]) || 1 : 1;
  return { main: parts.slice(0, 3).join(" "), ply };
}

/** 手順の from 手目 (0 = 開始局面) の局面と、そこから to 手目までの指し手。 */
function segment(path: BookPath, from: number, to: number): { sfen: string; ply: number; moves: string[] } {
  if (from < 0 || to > path.moves.length || from > to) throw new RangeError("invalid segment");
  const { main, ply } = withPly(path.rootSfen);
  const position = Position.newBySFEN(`${main} ${ply}`);
  if (!position) throw new Error(`invalid sfen: ${path.rootSfen}`);
  for (let i = 0; i < from; i++) {
    const move = position.createMoveByUSI(path.moves[i]);
    if (!move || !position.doMove(move)) throw new Error(`invalid move in path: ${path.moves[i]}`);
  }
  return { sfen: position.getSFEN(ply + from).split(" ").slice(0, 3).join(" "), ply: ply + from, moves: path.moves.slice(from, to) };
}

/** USI の position コマンド形式。開始局面が平手初期局面なら startpos を使う。 */
export function pathToUsi(path: BookPath, from = 0, to = path.moves.length): string {
  const seg = segment(path, from, to);
  const head = seg.sfen === HIRATE_SFEN && seg.ply === 1 ? "position startpos" : `position sfen ${seg.sfen} ${seg.ply}`;
  return seg.moves.length ? `${head} moves ${seg.moves.join(" ")}` : head;
}

/** 手順の終点の SFEN (手数つき)。 */
export function pathToSfen(path: BookPath, at = path.moves.length): string {
  const seg = segment(path, at, at);
  return `${seg.sfen} ${seg.ply}`;
}

export function pathToRecord(path: BookPath, from = 0, to = path.moves.length): Record {
  const record = Record.newByUSI(pathToUsi(path, from, to));
  if (record instanceof Error) throw record;
  return record;
}

export function pathToKIF(path: BookPath, from = 0, to = path.moves.length): string {
  return exportKIF(pathToRecord(path, from, to));
}

export function pathToKI2(path: BookPath, from = 0, to = path.moves.length): string {
  return exportKI2(pathToRecord(path, from, to));
}

export function pathToCSA(path: BookPath, from = 0, to = path.moves.length): string {
  return exportCSA(pathToRecord(path, from, to));
}

/** 指し手ごとの日本語表記 (▲△つき、KI2 式、「同　銀」の空白も残す) の配列。棋譜欄用。 */
export function pathToJapaneseList(path: BookPath, from = 0, to = path.moves.length): string[] {
  const seg = segment(path, from, to);
  const position = Position.newBySFEN(`${seg.sfen} ${seg.ply}`)!;
  const out = japaneseMoves(position, seg.moves, { mark: true });
  if (out.length < seg.moves.length) throw new Error(`invalid move in path: ${seg.moves[out.length]}`);
  return out;
}

/** 記事用の指し手だけの日本語表記 (KI2 式、空白を詰める)。例: "▲７六歩 △３四歩 ▲２二角成 △同銀" */
export function pathToJapaneseMoves(path: BookPath, from = 0, to = path.moves.length): string {
  const seg = segment(path, from, to);
  const position = Position.newBySFEN(`${seg.sfen} ${seg.ply}`)!;
  const out = japaneseMoves(position, seg.moves, { mark: true, compact: true });
  if (out.length < seg.moves.length) throw new Error(`invalid move in path: ${seg.moves[out.length]}`);
  return out.join(" ");
}
