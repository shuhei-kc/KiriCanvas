// 大量の局面を高速に再生するための最小限の盤面。
// 合法手生成・王手判定はしない (UI での合法手判定は tsshogi に任せる)。
// 駒コードは .sbk の駒種インデックスに合わせる:
//   1 歩, 2 香, 3 桂, 4 銀, 5 金, 6 角, 7 飛, 8 玉, 9 と, 10 成香, 11 成桂, 12 成銀, 14 馬, 15 龍
//   後手の駒は 0x10 を足す。0 は空き。
// マス番号: sq = (筋 - 1) * 9 + (段 - 1)  (1一 = 0, 1九 = 8, 9一 = 72)

export const BLACK = 0;
export const WHITE = 1;
export type Color = 0 | 1;

export const PAWN = 1;
export const LANCE = 2;
export const KNIGHT = 3;
export const SILVER = 4;
export const GOLD = 5;
export const BISHOP = 6;
export const ROOK = 7;
export const KING = 8;
export const PROMOTED = 8;
export const WHITE_FLAG = 0x10;

const LETTERS = ".PLNSGBRK";
const HAND_ORDER = [ROOK, BISHOP, GOLD, SILVER, KNIGHT, LANCE, PAWN];
const FILE_RANK_RE = /^[1-9][a-i]$/;

export const HIRATE_SFEN = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -";

export function square(file: number, rank: number): number {
  return (file - 1) * 9 + (rank - 1);
}

export function squareFile(sq: number): number {
  return Math.floor(sq / 9) + 1;
}

export function squareRank(sq: number): number {
  return (sq % 9) + 1;
}

export function pieceType(piece: number): number {
  return piece & 0x0f;
}

export function pieceColor(piece: number): Color {
  return piece & WHITE_FLAG ? WHITE : BLACK;
}

export function isPromotable(type: number): boolean {
  return type >= PAWN && type <= ROOK && type !== GOLD;
}

/** 成駒を元の駒種に戻す。 */
export function unpromote(type: number): number {
  return type > KING ? type - PROMOTED : type;
}

export class MoveError extends Error {}

/** 1 手の詳細。undo と .sbk の指し手コード生成に使う。 */
export interface AppliedMove {
  from: number; // 打つ手は -1
  to: number;
  piece: number; // 動かす前の駒コード (打つ手は打った駒)
  captured: number; // 取った駒コード (取らない手は 0)
  promote: boolean;
}

/** 局面のハッシュ (Zobrist, 64bit を lo/hi の 2 つの 32bit で持つ)。 */
const zobrist = (() => {
  // 乱数表は固定シードの splitmix64 で作る。xorshift のような線形な乱数だと
  // 上位 32bit が下位 32bit の線形変換になり、実質 32bit のハッシュになってしまう
  // (100 万局面級の実データで衝突が出た)。値はこのアプリ内でしか使わない。
  let x = 0x4b495249n; // "KIRI"
  const M = (1n << 64n) - 1n;
  const next64 = () => {
    x = (x + 0x9e3779b97f4a7c15n) & M;
    let z = x;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M;
    return z ^ (z >> 31n);
  };
  const fill = (a: Uint32Array) => {
    for (let i = 0; i < a.length; i += 2) {
      const v = next64();
      a[i] = Number(v & 0xffffffffn);
      a[i + 1] = Number(v >> 32n);
    }
    return a;
  };
  // 1 項目 = 32bit × 4 (主のハッシュ 64bit + 照合用の 64bit)
  const board = fill(new Uint32Array(32 * 81 * 4));
  // hand[(color * 8 + type) * 19 + count]
  const hand = fill(new Uint32Array(2 * 8 * 19 * 4));
  const turn = fill(new Uint32Array(4));
  return { board, hand, turn };
})();

export function boardKeyLo(piece: number, sq: number): number {
  return zobrist.board[(piece * 81 + sq) * 4];
}

export function boardKeyHi(piece: number, sq: number): number {
  return zobrist.board[(piece * 81 + sq) * 4 + 1];
}

function handIndex(color: number, type: number, count: number): number {
  return ((color * 8 + type) * 19 + count) * 4;
}

export class Board {
  readonly squares = new Uint8Array(81);
  /** hands[color * 8 + type] = 枚数 (type 1..7) */
  readonly hands = new Uint8Array(16);
  turn: Color = BLACK;
  hashLo = 0;
  hashHi = 0;
  /** 照合用の 2 本目のハッシュ (別の乱数表)。局面の同一判定で SFEN を作らずに済ませる */
  checkLo = 0;
  checkHi = 0;

  static hirate(): Board {
    return Board.fromSfen(HIRATE_SFEN);
  }

  /** "盤面 手番 持駒 [手数]" / "sfen ..." / "startpos" を受け付ける。 */
  static fromSfen(text: string): Board {
    const b = new Board();
    b.setSfen(text);
    return b;
  }

  clone(): Board {
    const b = new Board();
    b.squares.set(this.squares);
    b.hands.set(this.hands);
    b.turn = this.turn;
    b.hashLo = this.hashLo;
    b.hashHi = this.hashHi;
    b.checkLo = this.checkLo;
    b.checkHi = this.checkHi;
    return b;
  }

  setSfen(text: string): void {
    let parts = text.trim().split(/\s+/);
    if (parts[0] === "position") parts = parts.slice(1);
    if (parts[0] === "sfen") parts = parts.slice(1);
    if (parts[0] === "startpos") parts = HIRATE_SFEN.split(" ");
    const [boardText, turnText = "b", handText = "-"] = parts;
    this.squares.fill(0);
    this.hands.fill(0);
    const ranks = boardText.split("/");
    if (ranks.length !== 9) throw new MoveError(`invalid sfen board: ${text}`);
    for (let r = 0; r < 9; r++) {
      let file = 9;
      let promoted = false;
      for (const ch of ranks[r]) {
        if (ch === "+") {
          promoted = true;
          continue;
        }
        if (ch >= "1" && ch <= "9") {
          file -= Number(ch);
          continue;
        }
        const type = LETTERS.indexOf(ch.toUpperCase());
        if (type <= 0 || file < 1) throw new MoveError(`invalid sfen board: ${text}`);
        const color = ch === ch.toUpperCase() ? 0 : WHITE_FLAG;
        this.squares[square(file, r + 1)] = (promoted ? type + PROMOTED : type) | color;
        promoted = false;
        file--;
      }
      if (file !== 0) throw new MoveError(`invalid sfen board: ${text}`);
    }
    if (turnText !== "b" && turnText !== "w") throw new MoveError(`invalid sfen turn: ${text}`);
    this.turn = turnText === "b" ? BLACK : WHITE;
    if (handText !== "-") {
      let count = 0;
      for (const ch of handText) {
        if (ch >= "0" && ch <= "9") {
          count = count * 10 + Number(ch);
          continue;
        }
        const type = LETTERS.indexOf(ch.toUpperCase());
        if (type <= 0 || type === KING) throw new MoveError(`invalid sfen hand: ${text}`);
        const color = ch === ch.toUpperCase() ? BLACK : WHITE;
        this.hands[color * 8 + type] += count || 1;
        count = 0;
      }
    }
    this.rehash();
  }

  /** 手数を除いた SFEN ("盤面 手番 持駒")。持駒は飛角金銀桂香歩、先手→後手の順。 */
  sfen(): string {
    const rows: string[] = [];
    for (let rank = 1; rank <= 9; rank++) {
      let row = "";
      let empty = 0;
      for (let file = 9; file >= 1; file--) {
        const p = this.squares[square(file, rank)];
        if (!p) {
          empty++;
          continue;
        }
        if (empty) {
          row += empty;
          empty = 0;
        }
        const type = pieceType(p);
        let letter = LETTERS[unpromote(type)];
        if (type > KING) letter = "+" + letter;
        row += p & WHITE_FLAG ? letter.toLowerCase() : letter;
      }
      if (empty) row += empty;
      rows.push(row);
    }
    let hand = "";
    for (const color of [BLACK, WHITE]) {
      for (const type of HAND_ORDER) {
        const n = this.hands[color * 8 + type];
        if (!n) continue;
        const letter = color === BLACK ? LETTERS[type] : LETTERS[type].toLowerCase();
        hand += (n > 1 ? String(n) : "") + letter;
      }
    }
    return `${rows.join("/")} ${this.turn === BLACK ? "b" : "w"} ${hand || "-"}`;
  }

  rehash(): void {
    let lo = 0;
    let hi = 0;
    let lo2 = 0;
    let hi2 = 0;
    const add = (t: Uint32Array, i: number) => {
      lo ^= t[i];
      hi ^= t[i + 1];
      lo2 ^= t[i + 2];
      hi2 ^= t[i + 3];
    };
    for (let sq = 0; sq < 81; sq++) {
      const p = this.squares[sq];
      if (p) add(zobrist.board, (p * 81 + sq) * 4);
    }
    for (let color = 0; color < 2; color++) {
      for (let type = PAWN; type <= ROOK; type++) {
        const n = this.hands[color * 8 + type];
        if (n) add(zobrist.hand, handIndex(color, type, n));
      }
    }
    if (this.turn === WHITE) add(zobrist.turn, 0);
    this.hashLo = lo >>> 0;
    this.hashHi = hi >>> 0;
    this.checkLo = lo2 >>> 0;
    this.checkHi = hi2 >>> 0;
  }

  private xorKey(t: Uint32Array, i: number): void {
    this.hashLo = (this.hashLo ^ t[i]) >>> 0;
    this.hashHi = (this.hashHi ^ t[i + 1]) >>> 0;
    this.checkLo = (this.checkLo ^ t[i + 2]) >>> 0;
    this.checkHi = (this.checkHi ^ t[i + 3]) >>> 0;
  }

  private xorSquare(piece: number, sq: number): void {
    this.xorKey(zobrist.board, (piece * 81 + sq) * 4);
  }

  private setHand(color: number, type: number, n: number): void {
    const old = this.hands[color * 8 + type];
    if (old) this.xorKey(zobrist.hand, handIndex(color, type, old));
    this.hands[color * 8 + type] = n;
    if (n) this.xorKey(zobrist.hand, handIndex(color, type, n));
  }

  private flipTurn(): void {
    this.turn = this.turn === BLACK ? WHITE : BLACK;
    this.xorKey(zobrist.turn, 0);
  }

  /**
   * USI の指し手を適用する。駒の有無・所属・持駒・成れるかだけを確かめる
   * (利きや王手放置は見ない)。
   */
  applyUsi(usi: string): AppliedMove {
    const color = this.turn;
    if (usi.length >= 4 && usi[1] === "*") {
      const type = "PLNSGBR".indexOf(usi[0]) + 1;
      const target = usi.slice(2, 4);
      if (type <= 0 || !FILE_RANK_RE.test(target) || usi.length !== 4) {
        throw new MoveError(`invalid usi move: ${usi}`);
      }
      const to = square(Number(target[0]), target.charCodeAt(1) - 96);
      if (this.squares[to]) throw new MoveError(`drop onto occupied square: ${usi}`);
      const n = this.hands[color * 8 + type];
      if (!n) throw new MoveError(`no piece in hand: ${usi}`);
      const piece = type | (color === WHITE ? WHITE_FLAG : 0);
      this.setHand(color, type, n - 1);
      this.squares[to] = piece;
      this.xorSquare(piece, to);
      this.flipTurn();
      return { from: -1, to, piece, captured: 0, promote: false };
    }
    const fromText = usi.slice(0, 2);
    const toText = usi.slice(2, 4);
    const promote = usi.length === 5 && usi[4] === "+";
    if (!FILE_RANK_RE.test(fromText) || !FILE_RANK_RE.test(toText) || (usi.length !== 4 && !promote)) {
      throw new MoveError(`invalid usi move: ${usi}`);
    }
    const from = square(Number(fromText[0]), fromText.charCodeAt(1) - 96);
    const to = square(Number(toText[0]), toText.charCodeAt(1) - 96);
    return this.applyBoardMove(from, to, promote, usi);
  }

  applyBoardMove(from: number, to: number, promote: boolean, label = ""): AppliedMove {
    const color = this.turn;
    const piece = this.squares[from];
    if (!piece || pieceColor(piece) !== color) throw new MoveError(`no own piece at source: ${label}`);
    const captured = this.squares[to];
    if (captured && pieceColor(captured) === color) throw new MoveError(`capturing own piece: ${label}`);
    if (promote && !isPromotable(pieceType(piece))) throw new MoveError(`cannot promote: ${label}`);
    this.xorSquare(piece, from);
    this.squares[from] = 0;
    if (captured) {
      this.xorSquare(captured, to);
      const type = unpromote(pieceType(captured));
      this.setHand(color, type, this.hands[color * 8 + type] + 1);
    }
    const moved = promote ? piece + PROMOTED : piece;
    this.squares[to] = moved;
    this.xorSquare(moved, to);
    this.flipTurn();
    return { from, to, piece, captured, promote };
  }

  undo(m: AppliedMove): void {
    this.flipTurn();
    const color = this.turn;
    const moved = this.squares[m.to];
    this.xorSquare(moved, m.to);
    if (m.from < 0) {
      this.squares[m.to] = 0;
      const type = pieceType(m.piece);
      this.setHand(color, type, this.hands[color * 8 + type] + 1);
      return;
    }
    this.squares[m.to] = m.captured;
    if (m.captured) {
      this.xorSquare(m.captured, m.to);
      const type = unpromote(pieceType(m.captured));
      this.setHand(color, type, this.hands[color * 8 + type] - 1);
    }
    this.squares[m.from] = m.piece;
    this.xorSquare(m.piece, m.from);
  }
}

export function squareToUsi(sq: number): string {
  return `${squareFile(sq)}${String.fromCharCode(96 + squareRank(sq))}`;
}

export function appliedToUsi(m: AppliedMove): string {
  if (m.from < 0) return `${"PLNSGBR"[pieceType(m.piece) - 1]}*${squareToUsi(m.to)}`;
  return `${squareToUsi(m.from)}${squareToUsi(m.to)}${m.promote ? "+" : ""}`;
}

/** 先後反転 (盤を 180° 回して駒の持ち主と手番を入れ替える) した SFEN。 */
export function flipSfen(sfen: string): string {
  const b = Board.fromSfen(sfen);
  const f = new Board();
  for (let sq = 0; sq < 81; sq++) {
    const p = b.squares[sq];
    if (p) f.squares[80 - sq] = p ^ WHITE_FLAG;
  }
  for (let type = PAWN; type <= ROOK; type++) {
    f.hands[type] = b.hands[8 + type];
    f.hands[8 + type] = b.hands[type];
  }
  f.turn = b.turn === BLACK ? WHITE : BLACK;
  f.rehash();
  return f.sfen();
}

/** USI の指し手を先後反転する (7g7f → 3c3d)。 */
export function flipUsi(usi: string): string {
  const flipSq = (s: string) => `${10 - Number(s[0])}${String.fromCharCode(202 - s.charCodeAt(1))}`;
  if (usi[1] === "*") return `${usi.slice(0, 2)}${flipSq(usi.slice(2, 4))}`;
  return `${flipSq(usi.slice(0, 2))}${flipSq(usi.slice(2, 4))}${usi.slice(4)}`;
}
