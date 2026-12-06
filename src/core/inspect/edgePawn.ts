// 端歩の突き合いだけが違う局面で、登録された指し手が違うものを探す。
// 対象は 1 筋・9 筋それぞれの「突いていない (▲1七歩・△1三歩)」と「突き合い (▲1六歩・△1四歩)」の
// 組み合わせ 4 通り。突き越しや片方だけ突いた形はいまは見ない。
// 1 筋・9 筋の歩の手 (端歩を突く・突き越す) は形そのものを変える手なので比べない。
//
// 結果は「警告」より一段軽い「注意」の一覧に出す。並びは、定跡の手番側の局面
// (方針の食い違いの可能性) を先に、相手番の局面 (応手をどこまで登録したかの差であることが多い) を後に。

import type { Book } from "../book/book";
import { Board, PAWN, WHITE_FLAG, boardKeyHi, boardKeyLo, square } from "../shogi/board";

export interface EdgePawnVariant {
  state: number;
  /** "1筋:あり 9筋:なし" のような説明 (あり = 突き合いの形) */
  label: string;
  moves: string[];
}

export interface EdgePawnConflict {
  /** 定跡の手番側の局面か (bookSide が x か省略なら常に true) */
  ownSide: boolean;
  /** 手番 */
  turn: "b" | "w";
  variants: EdgePawnVariant[];
}

const BP = PAWN;
const WP = PAWN | WHITE_FLAG;

type FileState = "none" | "pushed" | "other";

function fileState(b: Board, file: number): FileState {
  const s = b.squares;
  const g = s[square(file, 7)];
  const f = s[square(file, 6)];
  const d = s[square(file, 4)];
  const c = s[square(file, 3)];
  if (g === BP && c === WP && f !== BP && d !== WP) return "none";
  if (f === BP && d === WP && g === 0 && c === 0) return "pushed";
  return "other";
}

/** 突き合いの筋を「突いていない」形に直したハッシュ。 */
function normalizedKey(b: Board): { lo: number; hi: number; label: string } {
  let lo = b.hashLo;
  let hi = b.hashHi;
  const labels: string[] = [];
  for (const file of [1, 9]) {
    const st = fileState(b, file);
    labels.push(`${file}筋:${st === "pushed" ? "あり" : st === "none" ? "なし" : "その他"}`);
    if (st !== "pushed") continue;
    for (const [piece, from, to] of [
      [BP, square(file, 6), square(file, 7)],
      [WP, square(file, 4), square(file, 3)],
    ] as const) {
      lo ^= boardKeyLo(piece, from) ^ boardKeyLo(piece, to);
      hi ^= boardKeyHi(piece, from) ^ boardKeyHi(piece, to);
    }
  }
  return { lo: lo >>> 0, hi: hi >>> 0, label: labels.join(" ") };
}

function isEdgePawnMove(b: Board, usi: string): boolean {
  if (usi[1] === "*") return false;
  const file = Number(usi[0]);
  if (file !== 1 && file !== 9) return false;
  const piece = b.squares[square(file, usi.charCodeAt(1) - 96)];
  return (piece & 0x0f) === PAWN;
}

/**
 * @param opts.bookSide 定跡の手番 (作業フォルダの命名規則の b / w / x)。
 */
export function findEdgePawnConflicts(book: Book, opts: { bookSide?: "b" | "w" | "x" } = {}): EdgePawnConflict[] {
  const side = opts.bookSide === "b" ? 0 : opts.bookSide === "w" ? 1 : -1;
  const groups = new Map<string, EdgePawnVariant[]>();
  book.forEachPosition((s, board) => {
    const n = book.moveCount(s);
    if (!n) return;
    if (fileState(board, 1) === "other" && fileState(board, 9) === "other") return;
    const key = normalizedKey(board);
    const moves: string[] = [];
    for (let k = 0; k < n; k++) {
      if (book.weightOf(s, k) <= 0) continue;
      const usi = book.usiOf(s, k);
      if (isEdgePawnMove(board, usi)) continue;
      moves.push(usi);
    }
    if (!moves.length) return;
    const id = `${key.lo}:${key.hi}:${board.turn ? "w" : "b"}`;
    const list = groups.get(id);
    const variant = { state: s, label: key.label, moves: moves.sort() };
    if (list) list.push(variant);
    else groups.set(id, [variant]);
  });
  const out: EdgePawnConflict[] = [];
  for (const [id, variants] of groups) {
    if (variants.length < 2) continue;
    const first = variants[0].moves.join(" ");
    if (!variants.some((v) => v.moves.join(" ") !== first)) continue;
    const turn = id.endsWith(":w") ? 1 : 0;
    out.push({ ownSide: side < 0 || turn === side, turn: turn ? "w" : "b", variants });
  }
  out.sort((a, b) => Number(b.ownSide) - Number(a.ownSide));
  return out;
}
