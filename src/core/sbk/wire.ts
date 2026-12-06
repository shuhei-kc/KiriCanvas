// Protocol Buffers のワイヤ形式を読み書きする最小限の実装。
// .sbk は数十 MB・100 万局面規模になるので、オブジェクトを作らずに
// オフセットだけで走査できるようにしている。

export const WIRE_VARINT = 0;
export const WIRE_I64 = 1;
export const WIRE_LEN = 2;
export const WIRE_I32 = 5;

export class WireError extends Error {}

/** 読み取りカーソル。varint の値は下位 32bit (lo) と上位 32bit (hi) に分けて返す。 */
export class Reader {
  pos: number;
  lo = 0;
  hi = 0;

  constructor(
    readonly buf: Uint8Array,
    start = 0,
    readonly end = buf.length,
  ) {
    this.pos = start;
  }

  get done(): boolean {
    return this.pos >= this.end;
  }

  /** varint を読み、this.lo / this.hi に格納する。 */
  varint(): void {
    const buf = this.buf;
    // 1 バイトの varint (タグ・小さな数) が大半なので先に済ませる。結果は下の一般の読み方と同じ
    if (this.pos < this.end) {
      const b0 = buf[this.pos];
      if (b0 < 0x80) {
        this.pos++;
        this.lo = b0;
        this.hi = 0;
        return;
      }
    }
    let lo = 0;
    let hi = 0;
    let shift = 0;
    let b: number;
    // 下位 28bit
    do {
      if (this.pos >= this.end) throw new WireError("truncated varint");
      b = buf[this.pos++];
      if (shift < 28) {
        lo |= (b & 0x7f) << shift;
      } else if (shift === 28) {
        lo |= (b & 0x0f) << 28;
        hi |= (b & 0x7f) >>> 4;
      } else {
        hi |= (b & 0x7f) << (shift - 32);
      }
      shift += 7;
      if (shift > 70) throw new WireError("varint too long");
    } while (b & 0x80);
    this.lo = lo >>> 0;
    this.hi = hi >>> 0;
  }

  /** varint を int32 として読む (負数は 10 バイトの 2 の補数表現)。 */
  int32(): number {
    this.varint();
    return this.lo | 0;
  }

  /** varint を 2^53 未満の非負整数として読む (長さ・タグ用)。 */
  uint(): number {
    // 1・2 バイトの長さとタグはここで読む (varint と同じ結果)
    const buf = this.buf;
    const p = this.pos;
    if (p < this.end) {
      const b0 = buf[p];
      if (b0 < 0x80) {
        this.pos = p + 1;
        this.lo = b0;
        this.hi = 0;
        return b0;
      }
      if (p + 1 < this.end) {
        const b1 = buf[p + 1];
        if (b1 < 0x80) {
          const v = (b0 & 0x7f) | (b1 << 7);
          this.pos = p + 2;
          this.lo = v;
          this.hi = 0;
          return v;
        }
      }
    }
    this.varint();
    if (this.hi >= 0x200000) throw new WireError("varint exceeds 2^53");
    return this.hi * 0x100000000 + this.lo;
  }

  /** フィールドを読み飛ばす。 */
  skip(wire: number): void {
    switch (wire) {
      case WIRE_VARINT:
        this.varint();
        return;
      case WIRE_I64:
        this.pos += 8;
        break;
      case WIRE_LEN: {
        // `this.pos += this.uint()` だと長さを読む前の pos に足してしまう
        const len = this.uint();
        this.pos += len;
        break;
      }
      case WIRE_I32:
        this.pos += 4;
        break;
      default:
        throw new WireError(`unsupported wire type ${wire}`);
    }
    if (this.pos > this.end) throw new WireError("truncated field");
  }
}

const EMPTY = new Uint8Array(0);

/** 伸長するバイト列。 */
export class Writer {
  private buf: Uint8Array;
  length = 0;

  constructor(initial = 1 << 16) {
    this.buf = new Uint8Array(initial);
  }

  private reserve(n: number): void {
    if (this.length + n <= this.buf.length) return;
    let size = Math.max(16, this.buf.length * 2);
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  bytes(data: Uint8Array): void {
    this.reserve(data.length);
    this.buf.set(data, this.length);
    this.length += data.length;
  }

  /** 符号なし varint (lo, hi は 32bit ずつ)。 */
  varint64(lo: number, hi: number): void {
    this.reserve(10);
    lo >>>= 0;
    hi >>>= 0;
    while (hi !== 0 || lo > 0x7f) {
      this.buf[this.length++] = (lo & 0x7f) | 0x80;
      lo = ((lo >>> 7) | (hi << 25)) >>> 0;
      hi >>>= 7;
    }
    this.buf[this.length++] = lo;
  }

  /** 2^53 未満の非負整数。 */
  uint(value: number): void {
    this.varint64(value % 0x100000000, Math.floor(value / 0x100000000));
  }

  /** int32。負数は protobuf の規約どおり 64bit に符号拡張して 10 バイトで書く。 */
  int32(value: number): void {
    this.varint64(value >>> 0, value < 0 ? 0xffffffff : 0);
  }

  tag(field: number, wire: number): void {
    this.uint(field * 8 + wire);
  }

  /** 長さ付きフィールド (中身は別の Writer で組み立てたもの)。 */
  lenField(field: number, data: Uint8Array): void {
    this.tag(field, WIRE_LEN);
    this.uint(data.length);
    this.bytes(data);
  }

  /** 書いた内容 (コピーなし。次に書き込むと変わる)。 */
  view(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }

  reset(): void {
    this.length = 0;
  }

  /** 書いた内容の写し (ちょうどの長さの、独立したバイト列)。小さなものを長く持つとき用。 */
  finish(): Uint8Array {
    return this.buf.slice(0, this.length);
  }

  /**
   * 書いた内容をコピーせずに渡す (数十 MB の全体をもう 1 回写さないため)。渡したあと、この Writer は空に戻る。
   * 戻り値は余白つきのバッファの先頭を指す view なので、使う側は .buffer ではなく view として扱うこと
   * (Blob・ファイルへの書き込み・fetch は view の範囲だけを書く)。
   */
  take(): Uint8Array {
    const out = this.buf.subarray(0, this.length);
    this.buf = EMPTY;
    this.length = 0;
    return out;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

export function utf8Encode(s: string): Uint8Array {
  return encoder.encode(s);
}

export function utf8Decode(buf: Uint8Array, start: number, end: number): string {
  return decoder.decode(buf.subarray(start, end));
}
