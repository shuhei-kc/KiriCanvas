// やねうら王の定跡 (.ybb バイナリ / .db テキスト) を、全部は読まずに局面ごとに引く。
//
// どちらも局面の順に並んだファイルを二分探索する (ShogiHome の on-the-fly 読み込み
// src/background/book/ybb.ts・yaneuraou.ts と同じ形式・同じ考え方。旧 KiriCompass の
// ybb_book.py / yaneura_book.py も同じ)。
//
// - .ybb: "YANE-BINBOOK-V1\0" + 件数 (u64) + フラグ (u64、bit0 = 深さあり)、
//   PackedSfen 順の索引 44 バイト × 件数 (PackedSfen 32 + 指し手の位置 u64 + 手数 u16 + 手の数 u16)、
//   その後ろに指し手 (move16 u16 + 評価値 i16 [+ 深さ u16])。
// - .db: "#YANEURAOU-DB2016 1.00" の後に "sfen 盤面 手番 持駒 手数" の行と指し手の行
//   "指し手 応手 評価値 深さ 出現数"。局面は手数を除いた SFEN の文字列順。
//
// 評価値はどちらもその局面の手番側から見た値 (やねうら王の定跡の約束)。ここでは変換しない。

import type { ByteSource } from "./byteSource";
import { comparePacked, packSfen } from "./packedSfen";

export interface RefMove {
  usi: string;
  /** 評価値 (記録が無ければ null) */
  score: number | null;
  /** 深さ (記録が無ければ null) */
  depth: number | null;
}

/** 局面 (手数を除いた正規の SFEN) を引く。登録が無ければ null。 */
export interface BookProbe {
  probe(sfen: string): Promise<RefMove[] | null>;
}

// ---- .ybb ------------------------------------------------------------------

const YBB_MAGIC = "YANE-BINBOOK-V1\0";
const YBB_HEADER = 32;
const YBB_RECORD = 44;

/** やねうら王の move16 → USI (ShogiHome yane_move.ts と同じ)。マスは筋優先 ((筋-1)*9 + (段-1))。 */
export function yaneMove16ToUsi(value: number): string | null {
  const sq = (v: number) => (v < 81 ? `${Math.floor(v / 9) + 1}${String.fromCharCode(97 + (v % 9))}` : null);
  const to = sq(value & 0x7f);
  if (!to) return null;
  if (value & 0x4000) {
    const piece = " PLNSBRG"[(value >> 7) & 0x7f];
    return piece && piece !== " " ? `${piece}*${to}` : null;
  }
  const from = sq((value >> 7) & 0x7f);
  return from ? `${from}${to}${value & 0x8000 ? "+" : ""}` : null;
}

export class YbbBook implements BookProbe {
  private constructor(
    private readonly src: ByteSource,
    readonly count: number,
    readonly hasDepth: boolean,
  ) {}

  static async open(src: ByteSource): Promise<YbbBook> {
    const head = await src.read(0, YBB_HEADER);
    if (head.length < YBB_HEADER || String.fromCharCode(...head.subarray(0, 16)) !== YBB_MAGIC) {
      throw new Error(".ybb の形式ではありません");
    }
    const view = new DataView(head.buffer, head.byteOffset, head.length);
    const count = Number(view.getBigUint64(16, true));
    const hasDepth = (view.getBigUint64(24, true) & 1n) === 1n;
    if (!Number.isSafeInteger(count) || YBB_HEADER + count * YBB_RECORD > src.size) throw new Error(".ybb の索引が壊れています");
    return new YbbBook(src, count, hasDepth);
  }

  async probe(sfen: string): Promise<RefMove[] | null> {
    const target = packSfen(sfen);
    // 同じ局面が 2 件あっても結果が揺れないよう、一致する最初の件 (lower bound) を取る
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const key = await this.src.read(YBB_HEADER + mid * YBB_RECORD, 32);
      if (comparePacked(key, target) < 0) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= this.count) return null;
    const rec = await this.src.read(YBB_HEADER + lo * YBB_RECORD, YBB_RECORD);
    if (rec.length < YBB_RECORD || comparePacked(rec, target) !== 0) return null;
    const view = new DataView(rec.buffer, rec.byteOffset, rec.length);
    const offset = Number(view.getBigUint64(32, true));
    const n = view.getUint16(42, true);
    const size = this.hasDepth ? 6 : 4;
    const start = YBB_HEADER + this.count * YBB_RECORD + offset;
    if (!Number.isSafeInteger(start) || start + n * size > this.src.size) throw new Error(".ybb の指し手の位置が壊れています");
    const bytes = await this.src.read(start, n * size);
    const mv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const moves: RefMove[] = [];
    for (let i = 0; i < n; i++) {
      const usi = yaneMove16ToUsi(mv.getUint16(i * size, true));
      if (!usi) continue;
      const depth = this.hasDepth ? mv.getUint16(i * size + 4, true) : 0;
      moves.push({ usi, score: mv.getInt16(i * size + 2, true), depth: depth > 0 ? depth : null });
    }
    return moves;
  }
}

// ---- .db (テキスト) ----------------------------------------------------------

const SFEN_MARK = [0x73, 0x66, 0x65, 0x6e, 0x20]; // "sfen "
const CHUNK = 4096;
const MOVE_LINE = /^(?:[1-9][a-i][1-9][a-i]\+?|[RBGSNLP]\*[1-9][a-i])(?:\s|$)/;
const ascii = new TextDecoder("latin1");

/** "sfen 盤面 手番 持駒 [手数]" の行から、手数を除いた部分。 */
function sfenKey(line: string): string {
  return line.slice(5).trim().split(/\s+/).slice(0, 3).join(" ");
}

function numberOrNull(s: string | undefined): number | null {
  if (s === undefined || !/^[+-]?\d+$/.test(s)) return null;
  return Number(s);
}

export class YaneDbBook implements BookProbe {
  private constructor(
    private readonly src: ByteSource,
    /** 最初の行の位置 (BOM があれば 3) */
    private readonly firstLine: number,
  ) {}

  static async open(src: ByteSource): Promise<YaneDbBook> {
    const raw = await src.read(0, 64);
    const bom = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? 3 : 0;
    const head = ascii.decode(raw.subarray(bom));
    // ShogiHome と同じく、ヘッダーが無くていきなり局面から始まるファイルも受け付ける
    if (!head.startsWith("#YANEURAOU-DB2016") && !head.startsWith("sfen ")) {
      throw new Error("やねうら王の定跡 (.db) の形式ではありません (SQLite の .db は閲覧定跡にできません)");
    }
    return new YaneDbBook(src, bom);
  }

  /** pos 以降で最初に行頭から始まる "sfen " の位置。無ければ size。 */
  private async nextSfenLine(pos: number): Promise<number> {
    let at = Math.max(0, pos - 1);
    while (at < this.src.size) {
      const buf = await this.src.read(at, CHUNK + SFEN_MARK.length);
      for (let i = 0; i + SFEN_MARK.length <= buf.length; i++) {
        const p = at + i;
        if (p < pos) continue;
        const lineStart = p === this.firstLine || (i > 0 && (buf[i - 1] === 0x0a || buf[i - 1] === 0x0d));
        if (!lineStart) continue;
        let ok = true;
        for (let k = 0; k < SFEN_MARK.length; k++) if (buf[i + k] !== SFEN_MARK[k]) ok = false;
        if (ok) return p;
      }
      if (buf.length < CHUNK + SFEN_MARK.length) break;
      at += CHUNK;
    }
    return this.src.size;
  }

  /** offset から 1 行 (改行を含まない) と、次の行の位置。 */
  private async line(offset: number): Promise<{ text: string; next: number }> {
    let text = "";
    let at = offset;
    for (;;) {
      const buf = await this.src.read(at, CHUNK);
      let end = 0;
      while (end < buf.length && buf[end] !== 0x0a && buf[end] !== 0x0d) end++;
      text += ascii.decode(buf.subarray(0, end));
      if (end < buf.length) {
        let next = at + end + 1;
        if (buf[end] === 0x0d && buf[end + 1] === 0x0a) next++;
        return { text, next };
      }
      if (buf.length < CHUNK) return { text, next: this.src.size };
      at += CHUNK;
    }
  }

  async probe(sfen: string): Promise<RefMove[] | null> {
    const target = sfen.trim().split(/\s+/).slice(0, 3).join(" ");
    // 不変条件: 目的の局面の行があるなら、その行頭は [lo, hi) にある
    let lo = 0;
    let hi = this.src.size;
    let found = -1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const s = await this.nextSfenLine(mid);
      if (s >= hi) {
        hi = mid;
        continue;
      }
      const { text, next } = await this.line(s);
      const key = sfenKey(text);
      if (key === target) {
        found = next;
        break;
      }
      if (key < target) lo = Math.max(next, s + 1);
      else hi = mid;
    }
    if (found < 0) return null;
    const moves: RefMove[] = [];
    for (let at = found; at < this.src.size; ) {
      const { text, next } = await this.line(at);
      if (text.startsWith("sfen ")) break;
      if (MOVE_LINE.test(text)) {
        const cols = text.split(/\s+/);
        moves.push({ usi: cols[0], score: numberOrNull(cols[2]), depth: numberOrNull(cols[3]) });
      }
      at = next;
    }
    return moves;
  }
}
