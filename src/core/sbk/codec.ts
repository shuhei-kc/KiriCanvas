// .sbk (ShogiGUI 定跡) の読み書き。
// 100 万局面規模を想定し、局面ごとのオブジェクトは作らず型付き配列に展開する。
// 読み込んだまま変更していない局面は、書き出し時に元のバイト列をそのまま使う
// (ShogiGUI が付けた情報・未知のフィールドを壊さないため)。

import { Reader, WIRE_LEN, WIRE_VARINT, WireError, Writer, utf8Decode, utf8Encode } from "./wire";

/** SBookMove.Evaluation (指し手の評価記号)。 */
export const MoveMark = {
  None: 0,
  Forced: 1, // 絶対手
  Good: 2, // 好手
  Bad: 3, // 疑問手
  Blunder: 4, // 悪手
} as const;

/** SBookState.Evals の 1 件 (エンジンの解析結果)。 */
export interface SbkEval {
  value: number;
  depth: number;
  selDepth: number;
  nodes: bigint;
  variation: string;
  engineName?: string;
}

/** 小さいうちは倍、大きくなったら 1.25 倍に広げる (100 万局面の配列を倍々で取ると、余りが大きい) */
const growCapacity = (n: number): number => (n < 65536 ? n * 2 : Math.ceil(n * 1.25));

class GrowI32 {
  data: Int32Array;
  length = 0;
  constructor(capacity: number) {
    this.data = new Int32Array(Math.max(16, capacity));
  }
  push(v: number): void {
    if (this.length === this.data.length) {
      const next = new Int32Array(growCapacity(this.data.length));
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
  done(): Int32Array {
    // ほぼ埋まっていれば写さない (大きな定跡で、読み込みの途中だけ要る配列を二重に取らないように)
    return this.length * 1.25 >= this.data.length ? this.data.subarray(0, this.length) : this.data.slice(0, this.length);
  }
}

class GrowU32 {
  data: Uint32Array;
  length = 0;
  constructor(capacity: number) {
    this.data = new Uint32Array(Math.max(16, capacity));
  }
  push(v: number): void {
    if (this.length === this.data.length) {
      const next = new Uint32Array(growCapacity(this.data.length));
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
  done(): Uint32Array {
    // ほぼ埋まっていれば写さない (大きな定跡で、読み込みの途中だけ要る配列を二重に取らないように)
    return this.length * 1.25 >= this.data.length ? this.data.subarray(0, this.length) : this.data.slice(0, this.length);
  }
}

/** .sbk の中身。配列の添字 = 局面番号 (= ファイル上の Id)。 */
export interface SbkFile {
  author?: string;
  description?: string;
  stateCount: number;
  boardKeyLo: Uint32Array;
  boardKeyHi: Uint32Array;
  handKey: Uint32Array;
  games: Int32Array;
  wonBlack: Int32Array;
  wonWhite: Int32Array;
  /** ルート局面の SFEN (Position フィールド)。 */
  positions: Map<number, string>;
  comments: Map<number, string>;
  /** SBookEval のペイロード (未加工)。decodeEval で読む。decodeSbk が作るものは source の中を指す (書き換えない)。 */
  evals: Map<number, Uint8Array[]>;
  /** 局面 i の指し手は moveCode[movesStart[i] .. movesStart[i+1]) */
  movesStart: Uint32Array;
  moveCode: Int32Array;
  moveMark: Int32Array;
  moveWeight: Int32Array;
  /** 次局面の番号。-1 は「次局面なし」。 */
  moveNext: Int32Array;
  /** 解釈しないフィールド (タグ込みのバイト列) を局面・指し手ごとに保持する。 */
  stateUnknown: Map<number, Uint8Array[]>;
  moveUnknown: Map<number, Uint8Array[]>;
  /** 局面より前・後にあるトップレベルのフィールド (タグ込み)。 */
  topBefore: Uint8Array[];
  topAfter: Uint8Array[];
  /**
   * 書き出し時に元のバイト列をそのまま使える局面。rawSource[i] = 元ファイルの局面番号 (使えなければ -1)。
   * source と sourceSpan が無ければ使わない。
   */
  rawSource?: Int32Array;
  source?: Uint8Array;
  /** 元ファイルでの局面 j のエントリ (タグから末尾まで) = source[sourceSpan[2j] .. sourceSpan[2j+1]) */
  sourceSpan?: Uint32Array;
}

export class SbkFormatError extends Error {}

export function decodeSbk(buf: Uint8Array): SbkFile {
  const r = new Reader(buf);
  const estStates = Math.ceil(buf.length / 40);
  const ids = new GrowI32(estStates);
  const keyLo = new GrowU32(estStates);
  const keyHi = new GrowU32(estStates);
  const handKey = new GrowU32(estStates);
  const games = new GrowI32(estStates);
  const wonBlack = new GrowI32(estStates);
  const wonWhite = new GrowI32(estStates);
  const movesStart = new GrowU32(estStates + 1);
  const span = new GrowU32(estStates * 2);
  const estMoves = Math.ceil(buf.length / 40);
  const moveCode = new GrowI32(estMoves);
  const moveMark = new GrowI32(estMoves);
  const moveWeight = new GrowI32(estMoves);
  const moveNext = new GrowI32(estMoves);
  const positions = new Map<number, string>();
  const comments = new Map<number, string>();
  const evals = new Map<number, Uint8Array[]>();
  const stateUnknown = new Map<number, Uint8Array[]>();
  const moveUnknown = new Map<number, Uint8Array[]>();
  const topBefore: Uint8Array[] = [];
  const topAfter: Uint8Array[] = [];
  let author: string | undefined;
  let description: string | undefined;

  const pushUnknown = (map: Map<number, Uint8Array[]>, key: number, raw: Uint8Array) => {
    const list = map.get(key);
    if (list) list.push(raw);
    else map.set(key, [raw]);
  };

  try {
    while (!r.done) {
      const entryStart = r.pos;
      const tag = r.uint();
      const field = Math.floor(tag / 8);
      const wire = tag & 7;
      if (field === 3 && wire === WIRE_LEN) {
        const len = r.uint();
        const start = r.pos;
        const end = start + len;
        if (end > buf.length) throw new WireError("truncated state");
        const index = ids.length;
        movesStart.push(moveCode.length);
        let id = -1;
        let lo = 0;
        let hi = 0;
        let hand = 0;
        let g = 0;
        let wb = 0;
        let ww = 0;
        const s = new Reader(buf, start, end);
        while (!s.done) {
          const fieldStart = s.pos;
          const t = s.uint();
          const f = Math.floor(t / 8);
          const w = t & 7;
          if (w === WIRE_VARINT && f >= 1 && f <= 6) {
            s.varint();
            if (f === 1) id = s.lo | 0;
            else if (f === 2) {
              lo = s.lo;
              hi = s.hi;
            } else if (f === 3) hand = s.lo;
            else if (f === 4) g = s.lo | 0;
            else if (f === 5) wb = s.lo | 0;
            else ww = s.lo | 0;
          } else if (w === WIRE_LEN && (f === 7 || f === 8)) {
            const l = s.uint();
            const text = utf8Decode(buf, s.pos, s.pos + l);
            s.pos += l;
            (f === 7 ? positions : comments).set(index, text);
          } else if (w === WIRE_LEN && f === 9) {
            const l = s.uint();
            const mEnd = s.pos + l;
            const moveIndex = moveCode.length;
            let code = 0;
            let mark = 0;
            let weight = 0;
            let next = -1;
            const m = new Reader(buf, s.pos, mEnd);
            while (!m.done) {
              const mStart = m.pos;
              const mt = m.uint();
              const mf = Math.floor(mt / 8);
              const mw = mt & 7;
              if (mw === WIRE_VARINT && mf >= 1 && mf <= 4) {
                const v = m.int32();
                if (mf === 1) code = v;
                else if (mf === 2) mark = v;
                else if (mf === 3) weight = v;
                else next = v;
              } else {
                m.skip(mw);
                pushUnknown(moveUnknown, moveIndex, buf.slice(mStart, m.pos));
              }
            }
            moveCode.push(code);
            moveMark.push(mark);
            moveWeight.push(weight);
            moveNext.push(next);
            s.pos = mEnd;
          } else if (w === WIRE_LEN && f === 10) {
            const l = s.uint();
            // 写さずに元のバイト列を指す (source として持ち続けるので。全局面に解析があると、写しだけで 1 件 150 B ほど増える)
            pushUnknown(evals, index, buf.subarray(s.pos, s.pos + l));
            s.pos += l;
          } else {
            s.skip(w);
            pushUnknown(stateUnknown, index, buf.slice(fieldStart, s.pos));
          }
        }
        ids.push(id);
        keyLo.push(lo);
        keyHi.push(hi);
        handKey.push(hand);
        games.push(g);
        wonBlack.push(wb);
        wonWhite.push(ww);
        span.push(entryStart);
        span.push(end);
        r.pos = end;
      } else {
        r.skip(wire);
        const raw = buf.slice(entryStart, r.pos);
        if (wire === WIRE_LEN && (field === 1 || field === 2)) {
          const inner = new Reader(raw);
          inner.uint();
          const l = inner.uint();
          const text = utf8Decode(raw, inner.pos, inner.pos + l);
          if (field === 1) author = text;
          else description = text;
        }
        (ids.length === 0 ? topBefore : topAfter).push(raw);
      }
    }
  } catch (e) {
    if (e instanceof WireError) throw new SbkFormatError(`not a valid .sbk file: ${e.message}`);
    throw e;
  }
  movesStart.push(moveCode.length);

  const stateCount = ids.length;
  const idArray = ids.done();
  const next = moveNext.done();
  let canonical = true;
  for (let i = 0; i < stateCount; i++) {
    if (idArray[i] !== i) {
      canonical = false;
      break;
    }
  }
  if (!canonical) {
    // Id が配列順の連番でないファイル。次局面の参照を配列の添字に付け替える。
    const byId = new Map<number, number>();
    for (let i = 0; i < stateCount; i++) {
      if (byId.has(idArray[i])) throw new SbkFormatError(`duplicate state id ${idArray[i]}`);
      byId.set(idArray[i], i);
    }
    for (let k = 0; k < next.length; k++) {
      if (next[k] >= 0) next[k] = byId.get(next[k]) ?? -1;
    }
  } else {
    for (let k = 0; k < next.length; k++) {
      if (next[k] >= stateCount) throw new SbkFormatError(`move points to missing state ${next[k]}`);
    }
  }

  const rawSource = new Int32Array(stateCount);
  for (let i = 0; i < stateCount; i++) rawSource[i] = canonical ? i : -1;

  return {
    author,
    description,
    stateCount,
    boardKeyLo: keyLo.done(),
    boardKeyHi: keyHi.done(),
    handKey: handKey.done(),
    games: games.done(),
    wonBlack: wonBlack.done(),
    wonWhite: wonWhite.done(),
    positions,
    comments,
    evals,
    movesStart: movesStart.done(),
    moveCode: moveCode.done(),
    moveMark: moveMark.done(),
    moveWeight: moveWeight.done(),
    moveNext: next,
    stateUnknown,
    moveUnknown,
    topBefore,
    topAfter,
    rawSource,
    source: buf,
    sourceSpan: span.done(),
  };
}

function writeString(w: Writer, field: number, text: string): void {
  w.lenField(field, utf8Encode(text));
}

/** 局面 1 つ分のペイロードを書く (フィールド番号順。必須フィールドは 0 でも書く)。 */
function writeStatePayload(w: Writer, mw: Writer, f: SbkFile, i: number): void {
  w.tag(1, WIRE_VARINT);
  w.int32(i);
  w.tag(2, WIRE_VARINT);
  w.varint64(f.boardKeyLo[i], f.boardKeyHi[i]);
  w.tag(3, WIRE_VARINT);
  w.varint64(f.handKey[i], 0);
  w.tag(4, WIRE_VARINT);
  w.int32(f.games[i]);
  w.tag(5, WIRE_VARINT);
  w.int32(f.wonBlack[i]);
  w.tag(6, WIRE_VARINT);
  w.int32(f.wonWhite[i]);
  const position = f.positions.get(i);
  if (position) writeString(w, 7, position);
  const comment = f.comments.get(i);
  if (comment) writeString(w, 8, comment);
  for (let k = f.movesStart[i]; k < f.movesStart[i + 1]; k++) {
    mw.reset();
    mw.tag(1, WIRE_VARINT);
    mw.int32(f.moveCode[k]);
    mw.tag(2, WIRE_VARINT);
    mw.int32(f.moveMark[k]);
    mw.tag(3, WIRE_VARINT);
    mw.int32(f.moveWeight[k]);
    mw.tag(4, WIRE_VARINT);
    mw.int32(f.moveNext[k]);
    for (const raw of f.moveUnknown.get(k) ?? []) mw.bytes(raw);
    w.lenField(9, mw.view());
  }
  for (const raw of f.evals.get(i) ?? []) w.lenField(10, raw);
  for (const raw of f.stateUnknown.get(i) ?? []) w.bytes(raw);
}

export function encodeSbk(f: SbkFile): Uint8Array {
  const out = new Writer(f.source ? f.source.length + 4096 : 1 << 16);
  for (const raw of f.topBefore) out.bytes(raw);
  const sw = new Writer(1024);
  const mw = new Writer(64);
  const canCopy = f.rawSource && f.source && f.sourceSpan;
  for (let i = 0; i < f.stateCount; i++) {
    const src = canCopy ? f.rawSource![i] : -1;
    if (src >= 0) {
      out.bytes(f.source!.subarray(f.sourceSpan![2 * src], f.sourceSpan![2 * src + 1]));
      continue;
    }
    sw.reset();
    writeStatePayload(sw, mw, f, i);
    out.lenField(3, sw.view());
  }
  for (const raw of f.topAfter) out.bytes(raw);
  // 全体をもう 1 回写さない (写すと、保存の間ファイル 1 つ分のメモリが余計に要る)
  return out.take();
}

/** 作者・説明のトップレベルフィールドを作り直す (変更したときだけ使う)。 */
export function headerFields(author?: string, description?: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const [field, text] of [
    [1, author],
    [2, description],
  ] as const) {
    if (text === undefined) continue;
    const w = new Writer(64);
    writeString(w, field, text);
    out.push(w.finish());
  }
  return out;
}

export function decodeEval(raw: Uint8Array): SbkEval {
  const r = new Reader(raw);
  const e: SbkEval = { value: 0, depth: 0, selDepth: 0, nodes: 0n, variation: "" };
  while (!r.done) {
    const t = r.uint();
    const f = Math.floor(t / 8);
    const w = t & 7;
    if (w === WIRE_VARINT && f >= 1 && f <= 4) {
      r.varint();
      if (f === 1) e.value = r.lo | 0;
      else if (f === 2) e.depth = r.lo | 0;
      else if (f === 3) e.selDepth = r.lo | 0;
      else e.nodes = BigInt.asIntN(64, (BigInt(r.hi) << 32n) | BigInt(r.lo));
    } else if (w === WIRE_LEN && (f === 5 || f === 6)) {
      const l = r.uint();
      const text = utf8Decode(raw, r.pos, r.pos + l);
      r.pos += l;
      if (f === 5) e.variation = text;
      else e.engineName = text;
    } else {
      r.skip(w);
    }
  }
  return e;
}

/**
 * 評価値と深さだけを読む (読み筋・エンジン名の文字列を作らない)。out に入れる。結果は decodeEval の value / depth と同じ。
 * 100 万局面分をまとめて読むとき用。
 */
export function evalHead(raw: Uint8Array, out: { value: number; depth: number }): void {
  const r = new Reader(raw);
  let value = 0;
  let depth = 0;
  while (!r.done) {
    const t = r.uint();
    const f = Math.floor(t / 8);
    const w = t & 7;
    if (w === WIRE_VARINT && f >= 1 && f <= 4) {
      r.varint();
      if (f === 1) value = r.lo | 0;
      else if (f === 2) depth = r.lo | 0;
    } else if (w === WIRE_LEN && (f === 5 || f === 6)) {
      const l = r.uint();
      r.pos += l;
    } else {
      r.skip(w);
    }
  }
  out.value = value;
  out.depth = depth;
}

export function encodeEval(e: SbkEval): Uint8Array {
  const w = new Writer(64);
  w.tag(1, WIRE_VARINT);
  w.int32(e.value);
  w.tag(2, WIRE_VARINT);
  w.int32(e.depth);
  w.tag(3, WIRE_VARINT);
  w.int32(e.selDepth);
  w.tag(4, WIRE_VARINT);
  const n = BigInt.asUintN(64, e.nodes);
  w.varint64(Number(n & 0xffffffffn), Number(n >> 32n));
  writeString(w, 5, e.variation);
  if (e.engineName !== undefined) writeString(w, 6, e.engineName);
  return w.finish();
}
