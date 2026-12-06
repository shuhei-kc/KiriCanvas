// 定跡をやねうら王の定跡 (.db テキスト / .ybb バイナリ) に書き出す。手番を選べる (先手番の局面だけ・後手番だけ・両方)。
//
// 形式は読み込み (yaneBook.ts) と同じ。書き方は BookConv の ExportYaneuraOUBook・ShogiHome の storeYaneuraOuBook /
// storeYbbBook に合わせる:
// - 重み 0 (無効) の手は書かない。書く手が 1 つも無い局面は書かない
// - 出現数 = 重み。応手 = 指した先の局面の第 1 候補 (重みが 0 でないもの)。無ければ none
// - 評価値・深さ = 指した先の局面の解析結果 (最初の記録)。評価値の記録が無ければ .db は none、.ybb は 0
//   (やねうら王は none を 0 として読む)
// - 深さの分からない手 (指した先の局面に解析結果が無い、または記録の深さが 0) には決めた深さを書く (既定 32)。
//   0 にすると BookMinDepth を上げて使うときに外れてしまうため。すべての手の深さを 1 つの値で上書きもできる
//   やねうら王の評価値はその局面の手番側から見た値なので、指した先の局面の値を指す側から見た値に直す。
//   .sbk の記録は先手から見た値として扱う (ShogiGUI が「定跡に追加」で記録する値と同じ向き。2026-11-07 に確認)
// - 手数は、開始局面から最も短い手順で着く手数 (同じ局面に何通りかで着くため)
// - .db は手数を除いた SFEN の文字列順、.ybb は PackedSfen の順に並べる (どちらも二分探索で引くため)

import { Book } from "../book/book";
import { decodeEval } from "../sbk/codec";
import { BLACK, Board } from "../shogi/board";
import { comparePacked, packSfen } from "./packedSfen";

export type ExportSide = "black" | "white" | "both";
export type YaneFormat = "db" | "ybb";

/** 深さの分からない手に書く深さの既定値 */
export const DEFAULT_UNKNOWN_DEPTH = 32;
/** 深さに書ける最大 (.ybb は 16 ビット) */
export const MAX_DEPTH = 0xffff;

export interface YaneExportOptions {
  side: ExportSide;
  format: YaneFormat;
  /** 深さの分からない手 (指した先の局面に解析結果が無い、または記録の深さが 0) に書く深さ。既定 32 */
  unknownDepth?: number;
  /** 指定すれば、すべての手の深さをこの値にする (記録の深さは使わない) */
  depthOverride?: number | null;
}

export interface YaneExportResult {
  bytes: Uint8Array;
  positions: number;
  moves: number;
  /** 深さの分からなかった手の数 (unknownDepth を書いた手。上書きしたときも数える) */
  depthUnknown: number;
}

interface Entry {
  /** 手数を除いた SFEN */
  sfen: string;
  ply: number;
  moves: Array<{ usi: string; ponder: string | null; score: number | null; depth: number | null; count: number }>;
}

/** USI → やねうら王の move16 (yaneMove16ToUsi の逆。マスは筋優先 ((筋-1)*9 + (段-1))) */
export function usiToYaneMove16(usi: string): number {
  const sq = (s: string) => (Number(s[0]) - 1) * 9 + s.charCodeAt(1) - 97;
  if (usi[1] === "*") return 0x4000 | (" PLNSBRG".indexOf(usi[0]) << 7) | sq(usi.slice(2, 4));
  return (sq(usi.slice(0, 2)) << 7) | sq(usi.slice(2, 4)) | (usi.endsWith("+") ? 0x8000 : 0);
}

/** 開始局面から最も短い手順の手数 (開始局面の SFEN の手数から数える)。辿れない局面は 0 */
function minPlies(book: Book): Int32Array {
  const ply = new Int32Array(book.stateCount);
  let queue: number[] = [];
  for (const r of book.roots) {
    if (ply[r]) continue;
    ply[r] = Number(book.rootSfen.get(r)!.trim().split(/\s+/)[3]) || 1;
    queue.push(r);
  }
  while (queue.length) {
    const next: number[] = [];
    for (const s of queue) {
      for (let i = 0, m = book.moveCount(s); i < m; i++) {
        const t = book.nextOf(s, i);
        if (t >= 0 && !ply[t]) {
          ply[t] = ply[s] + 1;
          next.push(t);
        }
      }
    }
    queue = next;
  }
  return ply;
}

/** 局面の最初の解析結果 (評価値は記録のまま = 先手から見た値として扱う) */
function firstEval(book: Book, state: number): { value: number; depth: number } | null {
  const raw = book.evalsRaw(state);
  if (!raw.length) return null;
  const e = decodeEval(raw[0]);
  return { value: e.value, depth: e.depth };
}

/** 書き出す局面と手を集める (開始局面から辿れる局面だけ)。 */
export function collectYaneEntries(book: Book, side: ExportSide): Entry[] {
  const plies = minPlies(book);
  const seen = new Uint8Array(book.stateCount);
  const out: Entry[] = [];
  const firstUsi = (state: number): string | null => {
    for (let i = 0, m = book.moveCount(state); i < m; i++) if (book.weightOf(state, i) > 0) return book.usiOf(state, i);
    return null;
  };
  for (const root of book.roots) {
    if (seen[root]) continue;
    const board = Board.fromSfen(book.rootSfen.get(root)!);
    seen[root] = 1;
    // 深さ優先 (盤を進めたり戻したりしながら)。帰りがけに手を戻す
    const stack: Array<{ state: number; i: number; applied: ReturnType<Board["applyUsi"]> | null }> = [{ state: root, i: -1, applied: null }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const s = top.state;
      if (top.i < 0) {
        top.i = 0;
        const black = board.turn === BLACK;
        if (side === "both" || (side === "black") === black) {
          const moves: Entry["moves"] = [];
          for (let i = 0, m = book.moveCount(s); i < m; i++) {
            const w = book.weightOf(s, i);
            if (w <= 0) continue;
            const t = book.nextOf(s, i);
            const ev = t >= 0 ? firstEval(book, t) : null;
            moves.push({
              usi: book.usiOf(s, i),
              ponder: t >= 0 ? firstUsi(t) : null,
              // 指した先の局面の値 (先手から見た値) を、指す側から見た値に
              score: ev ? (black ? ev.value : -ev.value) : null,
              depth: ev ? ev.depth : null,
              count: w,
            });
          }
          if (moves.length) out.push({ sfen: board.sfen(), ply: plies[s] || 1, moves });
        }
      }
      if (top.i < book.moveCount(s)) {
        const i = top.i++;
        const t = book.nextOf(s, i);
        if (t < 0 || seen[t]) continue;
        seen[t] = 1;
        const applied = board.applyUsi(book.usiOf(s, i));
        stack.push({ state: t, i: -1, applied });
        continue;
      }
      stack.pop();
      if (top.applied) board.undo(top.applied);
    }
  }
  return out;
}

export function exportYaneuraOu(book: Book, opts: YaneExportOptions): YaneExportResult {
  const entries = collectYaneEntries(book, opts.side);
  const unknown = opts.unknownDepth ?? DEFAULT_UNKNOWN_DEPTH;
  const override = opts.depthOverride ?? null;
  let moves = 0;
  let depthUnknown = 0;
  for (const e of entries) {
    for (const m of e.moves) {
      moves++;
      const known = m.depth !== null && m.depth > 0;
      if (!known) depthUnknown++;
      m.depth = override ?? (known ? m.depth : unknown);
    }
  }
  const bytes = opts.format === "db" ? toDb(entries) : toYbb(entries);
  return { bytes, positions: entries.length, moves, depthUnknown };
}

function toDb(entries: Entry[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => (a.sfen < b.sfen ? -1 : a.sfen > b.sfen ? 1 : 0));
  const lines = ["#YANEURAOU-DB2016 1.00"];
  for (const e of sorted) {
    lines.push(`sfen ${e.sfen} ${e.ply}`);
    for (const m of e.moves) {
      // 値が無いときは数として読めない文字を書く (やねうら王・BookConv は空白をまとめて読むので、空にはしない。ShogiHome と同じ)
      lines.push(`${m.usi} ${m.ponder ?? "none"} ${m.score ?? "none"} ${m.depth ?? "none"} ${m.count}`);
    }
  }
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

const YBB_MAGIC = "YANE-BINBOOK-V1\0";

function toYbb(entries: Entry[]): Uint8Array {
  const sorted = entries.map((e) => ({ e, packed: packSfen(e.sfen) })).sort((a, b) => comparePacked(a.packed, b.packed));
  const hasDepth = entries.some((e) => e.moves.some((m) => m.depth !== null && m.depth > 0));
  const size = hasDepth ? 6 : 4;
  const base = 32 + sorted.length * 44;
  const total = base + entries.reduce((n, e) => n + e.moves.length * size, 0);
  const bytes = new Uint8Array(total);
  for (let i = 0; i < 16; i++) bytes[i] = YBB_MAGIC.charCodeAt(i);
  const v = new DataView(bytes.buffer);
  v.setBigUint64(16, BigInt(sorted.length), true);
  v.setBigUint64(24, hasDepth ? 1n : 0n, true);
  let off = 0;
  sorted.forEach(({ e, packed }, i) => {
    const at = 32 + i * 44;
    bytes.set(packed, at);
    v.setBigUint64(at + 32, BigInt(off), true);
    v.setUint16(at + 40, Math.min(0xffff, e.ply), true);
    v.setUint16(at + 42, e.moves.length, true);
    for (const m of e.moves) {
      v.setUint16(base + off, usiToYaneMove16(m.usi), true);
      v.setInt16(base + off + 2, Math.max(-32768, Math.min(32767, m.score ?? 0)), true);
      if (hasDepth) v.setUint16(base + off + 4, Math.min(0xffff, m.depth ?? 0), true);
      off += size;
    }
  });
  return bytes;
}
