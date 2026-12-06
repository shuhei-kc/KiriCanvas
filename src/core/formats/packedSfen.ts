// やねうら王の PackedSfen (局面を 256 bit にハフマン符号化したもの)。.ybb の索引のキー。
//
// 符号と並びは ShogiHome (MIT, Kubo Ryosuke) の src/background/book/packed_sfen.ts
// (やねうら王の sfen_packer.cpp と同じ) に合わせた。手番 1 bit → 先手玉・後手玉の位置 7 bit ずつ →
// 玉以外の 81 マス (やねうら王のマス順 = 筋優先) → 持駒 (先手→後手、歩香桂銀金角飛) → 駒箱。
// 駒落ちの欠けた駒は駒箱に入れるので、どの局面もちょうど 256 bit になる。

import { BLACK, BISHOP, Board, GOLD, KING, KNIGHT, LANCE, PAWN, PROMOTED, ROOK, SILVER, WHITE_FLAG } from "../shogi/board";

/** [符号, ビット数]。添字は駒種 (0 = 空きマス) */
const BOARD_CODE: Array<[number, number]> = [
  [0x00, 1], // 空き
  [0x01, 2], // 歩
  [0x03, 4], // 香
  [0x0b, 4], // 桂
  [0x07, 4], // 銀
  [0x0f, 5], // 金
  [0x1f, 6], // 角
  [0x3f, 6], // 飛
];
/** 駒箱の駒の符号 */
const BOX_CODE: Array<[number, number]> = [
  [0, 0],
  [0x02, 2],
  [0x09, 4],
  [0x0d, 4],
  [0x0b, 4],
  [0x1b, 5],
  [0x2f, 6],
  [0x3f, 6],
];
const TOTAL = [0, 18, 4, 4, 4, 4, 2, 2];
const PIECE_ORDER = [PAWN, LANCE, KNIGHT, SILVER, GOLD, BISHOP, ROOK];

class BitWriter {
  readonly bytes = new Uint8Array(32);
  length = 0;
  write(value: number, bits: number): void {
    for (let i = 0; i < bits; i++) {
      if (this.length >= 256) throw new Error("PackedSfen: 256 bit を超えました");
      if ((value >> i) & 1) this.bytes[this.length >> 3] |= 1 << (this.length & 7);
      this.length++;
    }
  }
}

/** 手数を除いた SFEN ("盤面 手番 持駒") を PackedSfen の 32 バイトにする。 */
export function packSfen(sfen: string): Uint8Array {
  return packBoard(Board.fromSfen(sfen));
}

export function packBoard(b: Board): Uint8Array {
  const w = new BitWriter();
  const kings = [81, 81];
  const used = new Array<number>(8).fill(0);
  for (let sq = 0; sq < 81; sq++) {
    const p = b.squares[sq];
    if (!p) continue;
    const type = p & 0x0f;
    if (type === KING) kings[p & WHITE_FLAG ? 1 : 0] = sq;
    else used[type > KING ? type - PROMOTED : type]++;
  }
  for (let type = PAWN; type <= ROOK; type++) used[type] += b.hands[type] + b.hands[8 + type];
  w.write(b.turn === BLACK ? 0 : 1, 1);
  w.write(kings[0], 7);
  w.write(kings[1], 7);
  for (let sq = 0; sq < 81; sq++) {
    const p = b.squares[sq];
    if (!p) {
      w.write(...BOARD_CODE[0]);
      continue;
    }
    const type = p & 0x0f;
    if (type === KING) continue;
    const base = type > KING ? type - PROMOTED : type;
    w.write(...BOARD_CODE[base]);
    if (base !== GOLD) w.write(type > KING ? 1 : 0, 1);
    w.write(p & WHITE_FLAG ? 1 : 0, 1);
  }
  for (const color of [0, 1]) {
    for (const type of PIECE_ORDER) {
      const [code, bits] = BOARD_CODE[type];
      for (let i = 0; i < b.hands[color * 8 + type]; i++) {
        // 持駒は盤上の符号の先頭 1 bit (空きマスとの区別) を除いたもの
        w.write(code >> 1, bits - 1);
        if (type !== GOLD) w.write(0, 1);
        w.write(color, 1);
      }
    }
  }
  for (const type of PIECE_ORDER) {
    const rest = TOTAL[type] - used[type];
    if (rest < 0) throw new Error("PackedSfen: 駒の数が多すぎます");
    for (let i = 0; i < rest; i++) {
      w.write(...BOX_CODE[type]);
      if (type !== GOLD) w.write(0, 1);
    }
  }
  if (w.length !== 256) throw new Error(`PackedSfen: ${w.length} bit になりました (玉が無い局面は扱えません)`);
  return w.bytes;
}

export function comparePacked(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
