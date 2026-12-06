<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Color, type Move, type Piece, PieceType, type Position, Square } from "tsshogi";
import piecesUrl from "../assets/pieces/KC_pieces.png";
import { decidePromotion } from "../core/shogi/promotion";
import { sfenMain } from "../platform/precedents";
import { type Segment, arrowNormal, arrowSlots } from "./boardArrows";
import { cssVar } from "./colors";
import { watchPixelRatio } from "./pixelRatio";
import { arrowTargets } from "./references";
import { type HandPlacement, saveHandPlacement, session, ui } from "./session";

const wrap = ref<HTMLDivElement>();
const canvas = ref<HTMLCanvasElement>();
const sprite = new Image();
sprite.src = piecesUrl;

// 駒画像 (8 列 × 4 行) の列。成駒は 2 行目 / 4 行目の同じ列
const COLUMN: Record<string, number> = {
  king: 0,
  rook: 1,
  bishop: 2,
  gold: 3,
  silver: 4,
  knight: 5,
  lance: 6,
  pawn: 7,
  dragon: 1,
  horse: 2,
  promSilver: 4,
  promKnight: 5,
  promLance: 6,
  promPawn: 7,
};
const PROMOTED = new Set(["dragon", "horse", "promSilver", "promKnight", "promLance", "promPawn"]);
const DROP_PIECE: Record<string, PieceType> = {
  P: PieceType.PAWN,
  L: PieceType.LANCE,
  N: PieceType.KNIGHT,
  S: PieceType.SILVER,
  G: PieceType.GOLD,
  B: PieceType.BISHOP,
  R: PieceType.ROOK,
};
const HAND_ORDER_OLD = [PieceType.PAWN, PieceType.LANCE, PieceType.KNIGHT, PieceType.SILVER, PieceType.GOLD, PieceType.BISHOP, PieceType.ROOK];
const CELL_W = 312;
const CELL_H = 358;
const FILE_LABEL = "９８７６５４３２１";
const RANK_LABEL = "一二三四五六七八九";
const FONT = '"BIZ UDGothic", monospace';

// 旧版 (main.py の draw_board) の比率。マスの大きさ sq を単位にする
const PAD = 0.28; // 盤の外枠の余白 (旧版 15px / 54px)
// 駒台を左右に置くとき (旧版と同じ)
const HAND_W = 1.3; // 駒台の幅
const GAP = 0.3; // 駒台と盤の間
// 駒台を上下に置くとき (既定)
const HAND_H = 1.15; // 駒台の高さ
const GAP_V = 0.12; // 駒台と盤の間
const HAND_STEP = 1.2; // 駒台に並べる駒の間隔 (枚数の数字が入る分)
const HAND_EDGE = 0.95; // 駒台の端から最初の駒の中心まで (枚数の数字が端の側に入る分)。先手・後手で同じ (点対称)
/** 候補手の矢印を、動かす駒の中心からどれだけ先 (マスの何倍) から出すか */
const ARROW_START = 0.3;
/** 成る手の ＋ を、矢じりの付け根から矢印に沿ってどれだけ手前 (マスの何倍) に置くか */
const PLUS_BACK = 0.3;

/** 盤と駒台の全体の大きさ (マスの大きさが単位)。盤の枠の比率にも使う */
function units(placement: HandPlacement): { w: number; h: number } {
  return placement === "sides"
    ? { w: HAND_W + GAP + PAD + 9 + PAD + GAP + HAND_W, h: PAD + 9 + PAD + 0.2 }
    : { w: PAD + 9 + PAD, h: 0.05 + HAND_H + GAP_V + PAD + 9 + PAD + GAP_V + HAND_H + 0.05 };
}
// 駒の高さ: 旧版の式 (高さ = sq × 0.88 × (1 − (1 − 縮尺) / 1.5)、五角形は高さの 0.975)。
// 画像の玉は 312×358 の枠の中で高さ 310 なので、枠の高さを sq × 0.858 × 358 / 310 にすると旧版と同じ大きさになる。
// 金銀桂香・歩の縮尺 (0.925 / 0.875) は画像の側に入っている
const PIECE_CELL_H = (0.88 * 0.975 * CELL_H) / 310;
// 画像の駒の中心は枠の中心から少しずれている (先手の駒は 4px 上、後手の駒は 4px 下、右へ 0.5px)
const SPRITE_DY = 4;
const SPRITE_DX = 0.5;

type From = Square | PieceType;
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Geometry {
  sq: number;
  bx: number;
  by: number;
  placement: HandPlacement;
  /** 上 (または左) の駒台 = 後手 (反転時は先手)。左右なら上詰め、上下なら左詰め */
  first: Box;
  /** 下 (または右) の駒台 = 先手 (反転時は後手)。左右なら下詰め、上下なら右詰め */
  second: Box;
}

let width = 0;
let height = 0;
let geo: Geometry = { sq: 40, bx: 0, by: 0, placement: "topBottom", first: { x: 0, y: 0, w: 0, h: 0 }, second: { x: 0, y: 0, w: 0, h: 0 } };
let handBoxes: Array<{ x: number; y: number; w: number; h: number; cx: number; cy: number; color: Color; type: PieceType }> = [];
let selected: { from: From; legal: Map<number, { stay: boolean; promote: boolean }> } | null = null;
let pending: { from: From; pointerId: number; button: number; x: number; y: number; dragging: boolean; px: number; py: number } | null = null;
let frame = 0;
let observer: ResizeObserver | null = null;
let stopPixelRatio: (() => void) | null = null;

function redraw(): void {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    draw();
  });
}

function layout(): void {
  const placement = ui.handPlacement;
  const u = units(placement);
  const sq = Math.max(16, Math.floor(Math.min(width / u.w, height / u.h)));
  const x0 = Math.round((width - sq * u.w) / 2);
  const pad = Math.round(sq * PAD);
  if (placement === "sides") {
    const bx = Math.round(x0 + sq * (HAND_W + GAP + PAD));
    const by = Math.round(sq * (PAD + 0.1));
    const top = by - pad;
    const bottom = by + sq * 9 + pad;
    // 旧版: 左の駒台は盤の上端から 7 マス分、右の駒台は下端から 7 マス分
    geo = {
      sq,
      bx,
      by,
      placement,
      first: { x: x0, y: top, w: Math.round(sq * HAND_W), h: by + sq * 7 - top },
      second: { x: Math.round(bx + sq * 9 + sq * (PAD + GAP)), y: by + sq * 2, w: Math.round(sq * HAND_W), h: bottom - (by + sq * 2) },
    };
    return;
  }
  // 上下: 駒台は盤の外枠と同じ幅
  const bx = x0 + pad;
  const handH = Math.round(sq * HAND_H);
  const gap = Math.round(sq * GAP_V);
  const topY = Math.round(sq * 0.05);
  const by = topY + handH + gap + pad;
  const w = sq * 9 + pad * 2;
  geo = {
    sq,
    bx,
    by,
    placement,
    first: { x: bx - pad, y: topY, w, h: handH },
    second: { x: bx - pad, y: by + sq * 9 + pad + gap, w, h: handH },
  };
}

/** 盤の表示上のマス (列 0..8、行 0..8) */
function cellOf(sqr: Square): [number, number] {
  return ui.flipped ? [sqr.file - 1, 9 - sqr.rank] : [9 - sqr.file, sqr.rank - 1];
}

function squareAt(x: number, y: number): Square | null {
  const c = Math.floor((x - geo.bx) / geo.sq);
  const r = Math.floor((y - geo.by) / geo.sq);
  if (c < 0 || c > 8 || r < 0 || r > 8) return null;
  return ui.flipped ? new Square(c + 1, 9 - r) : new Square(9 - c, r + 1);
}

/**
 * 駒を落とした先のマス。盤の外へ半マスまではみ出していても、いちばん近い端のマスにする
 * (1・9 筋や 1・9 段へ落とすとき、少し外れただけで戻されないように)。
 */
function dropSquareAt(x: number, y: number): Square | null {
  const fx = (x - geo.bx) / geo.sq;
  const fy = (y - geo.by) / geo.sq;
  if (fx < -0.5 || fx >= 9.5 || fy < -0.5 || fy >= 9.5) return null;
  const c = Math.min(8, Math.max(0, Math.floor(fx)));
  const r = Math.min(8, Math.max(0, Math.floor(fy)));
  return ui.flipped ? new Square(c + 1, 9 - r) : new Square(9 - c, r + 1);
}

/** ドラッグとみなす動きの大きさ (px) */
const DRAG_THRESHOLD = 5;

/** 駒を (cx, cy) を中心に描く。size はマスの大きさ。 */
/**
 * 高品質の縮小 (imageSmoothingQuality) が無いブラウザ (Firefox) だけ、駒画像を半分ずつ縮めて
 * 描く大きさにした画像を先に作る (一度に大きく縮めると細い筆画が欠けるため)。ほかのブラウザは今までどおり元の画像から描く。
 */
const NEEDS_PRESCALE = typeof CanvasRenderingContext2D !== "undefined" && !("imageSmoothingQuality" in CanvasRenderingContext2D.prototype);
let prescaled: { scale: number; canvas: HTMLCanvasElement } | null = null;

/** 描く元の画像と、その画像での 1 マス分の大きさ (scale = 元の画像に対する倍率) */
function spriteFor(k: number): { image: CanvasImageSource; scale: number } {
  if (!NEEDS_PRESCALE) return { image: sprite, scale: 1 };
  const target = k * (window.devicePixelRatio || 1);
  if (target >= 0.5) return { image: sprite, scale: 1 };
  const key = Math.round(target * 1000) / 1000;
  if (prescaled?.scale !== key) {
    let src: CanvasImageSource = sprite;
    let sw = sprite.naturalWidth;
    let sh = sprite.naturalHeight;
    let scale = 1;
    // 半分ずつ縮め、最後に目的の大きさへ
    while (scale / 2 > key) {
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(sw / 2));
      c.height = Math.max(1, Math.round(sh / 2));
      c.getContext("2d")!.drawImage(src, 0, 0, sw, sh, 0, 0, c.width, c.height);
      src = c;
      sw = c.width;
      sh = c.height;
      scale /= 2;
    }
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(sprite.naturalWidth * key));
    c.height = Math.max(1, Math.round(sprite.naturalHeight * key));
    c.getContext("2d")!.drawImage(src, 0, 0, sw, sh, 0, 0, c.width, c.height);
    prescaled = { scale: key, canvas: c };
  }
  return { image: prescaled.canvas, scale: prescaled.scale };
}

function drawPiece(ctx: CanvasRenderingContext2D, piece: Piece, cx: number, cy: number, size: number): void {
  if (!sprite.complete || !sprite.naturalWidth) return;
  const upright = (piece.color === Color.BLACK) !== ui.flipped;
  const col = COLUMN[piece.type];
  const promoted = PROMOTED.has(piece.type);
  const h = size * PIECE_CELL_H;
  const k = h / CELL_H;
  const w = CELL_W * k;
  const { image, scale: m } = spriteFor(k);
  if (piece.type === PieceType.KING && !upright) {
    // 画像に後手玉が無いので、先手玉を 180° 回す (回すと中心のずれも逆になる)
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(Math.PI);
    ctx.drawImage(image, 0, 0, CELL_W * m, CELL_H * m, -w / 2 - SPRITE_DX * k, -h / 2 + SPRITE_DY * k, w, h);
    ctx.restore();
    return;
  }
  const row = upright ? (promoted ? 1 : 0) : promoted ? 3 : 2;
  const dy = upright ? SPRITE_DY : -SPRITE_DY;
  ctx.drawImage(image, col * CELL_W * m, row * CELL_H * m, CELL_W * m, CELL_H * m, cx - w / 2 - SPRITE_DX * k, cy - h / 2 + dy * k, w, h);
}

function parseSquare(text: string): Square {
  return new Square(Number(text[0]), text.charCodeAt(1) - 96);
}

function draw(): void {
  const c = canvas.value;
  if (!c) return;
  const ctx = c.getContext("2d")!;
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // 312×358pxの駒を大きく縮小する。既定のlowでは細い筆画や輪郭が欠ける。
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = cssVar("--bg");
  ctx.fillRect(0, 0, width, height);
  const s = session.value;
  const pos = s.position();
  const { sq, bx, by } = geo;
  const lineColor = cssVar("--board-line");
  const boardColor = cssVar("--board");
  const pad = Math.round(sq * PAD);

  // 盤の外枠と駒台 (旧版: 盤の色で塗り、黒で縁取り)
  ctx.lineWidth = 1;
  ctx.strokeStyle = lineColor;
  ctx.fillStyle = boardColor;
  const frameRect = (x: number, y: number, w: number, h: number) => {
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  };
  frameRect(bx - pad, by - pad, sq * 9 + pad * 2, sq * 9 + pad * 2);
  for (const h of [geo.first, geo.second]) frameRect(h.x, h.y, h.w, h.h);

  // 最終手 (合流スタブを選んでいても、実際に辿った手)
  const moves = s.moves;
  const last = moves[moves.length - 1];
  const cell = (sqr: Square): [number, number] => {
    const [cc, rr] = cellOf(sqr);
    return [bx + cc * sq, by + rr * sq];
  };
  // 合法手: マスの内側 (枠から 3px 離す) を少し沈める
  if (selected) {
    ctx.fillStyle = cssVar("--legal");
    const inset = Math.max(2, Math.round(sq * 0.06));
    for (const index of selected.legal.keys()) {
      const [x, y] = cell(Square.newByIndex(index));
      ctx.fillRect(x + inset, y + inset, sq - inset * 2 + 1, sq - inset * 2 + 1);
    }
  }
  // マスの線 (黒、1px をピクセルの境目に合わせる)
  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i <= 9; i++) {
    ctx.moveTo(bx + i * sq + 0.5, by);
    ctx.lineTo(bx + i * sq + 0.5, by + sq * 9 + 1);
    ctx.moveTo(bx, by + i * sq + 0.5);
    ctx.lineTo(bx + sq * 9 + 1, by + i * sq + 0.5);
  }
  ctx.stroke();
  // 星 (3 × 3 の区切り)
  ctx.fillStyle = lineColor;
  const dot = Math.max(2, sq * 0.05);
  for (const [i, j] of [
    [3, 3],
    [6, 3],
    [3, 6],
    [6, 6],
  ]) {
    ctx.beginPath();
    ctx.arc(bx + i * sq + 0.5, by + j * sq + 0.5, dot, 0, Math.PI * 2);
    ctx.fill();
  }
  // 最終手と選んだ駒は、同じ細い枠で示す。塗りつぶさず、駒と盤の色を保つ。
  const cellFrame = (x: number, y: number, color: string) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 2, y + 2, sq - 3, sq - 3);
  };
  if (last) {
    if (last[1] !== "*") cellFrame(...cell(parseSquare(last.slice(0, 2))), cssVar("--board-last-from"));
    cellFrame(...cell(parseSquare(last.slice(2, 4))), cssVar("--board-last"));
  }
  const selectFrame = (x: number, y: number) => cellFrame(x, y, cssVar("--board-select"));
  if (selected && selected.from instanceof Square) selectFrame(...cell(selected.from));
  // 座標 (上と右の余白に。反転したら下と左に = 盤と一緒に回す)
  ctx.fillStyle = cssVar("--text-dim");
  ctx.font = `${Math.max(9, Math.round(sq * 0.24))}px ${FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const fileY = ui.flipped ? by + sq * 9 + pad / 2 + 0.5 : by - pad / 2;
  const rankX = ui.flipped ? bx - pad / 2 : bx + sq * 9 + pad / 2 + 0.5;
  for (let i = 0; i < 9; i++) {
    const f = ui.flipped ? FILE_LABEL[8 - i] : FILE_LABEL[i];
    ctx.fillText(f, bx + i * sq + sq / 2 + 0.5, fileY);
    const r = ui.flipped ? RANK_LABEL[8 - i] : RANK_LABEL[i];
    ctx.fillText(r, rankX, by + i * sq + sq / 2 + 0.5);
  }
  // 駒 (マスの内側の中心: 線の 1px 分だけ右下)
  for (let file = 1; file <= 9; file++) {
    for (let rank = 1; rank <= 9; rank++) {
      const sqr = new Square(file, rank);
      const piece = pos.board.at(sqr);
      if (!piece) continue;
      if (pending?.dragging && pending.from instanceof Square && pending.from.equals(sqr)) continue;
      const [x, y] = cell(sqr);
      drawPiece(ctx, piece, x + sq / 2 + 0.5, y + sq / 2 + 0.5, sq);
    }
  }
  // 持駒 (左上: 後手、右下: 先手。反転時は逆)
  handBoxes = [];
  const firstColor = ui.flipped ? Color.BLACK : Color.WHITE;
  drawHand(ctx, pos, firstColor, "first");
  drawHand(ctx, pos, firstColor === Color.BLACK ? Color.WHITE : Color.BLACK, "second");
  for (const h of handBoxes) {
    if (selected && !(selected.from instanceof Square) && selected.from === h.type && h.color === pos.color) selectFrame(h.cx - sq / 2, h.cy - sq / 2);
  }
  drawArrows(ctx, pos, cell);
  // ドラッグ中の駒
  if (pending?.dragging) {
    const piece = pending.from instanceof Square ? pos.board.at(pending.from) : { color: pos.color, type: pending.from };
    if (piece) drawPiece(ctx, piece as Piece, pending.px, pending.py, sq);
  }
  ctx.textAlign = "left";
}

/** 候補手の矢印の始点。打つ手は駒台のその駒から。 */
function arrowStart(usi: string, pos: Position, center: (sqr: Square) => [number, number]): [number, number] | null {
  if (usi[1] !== "*") return center(parseSquare(usi.slice(0, 2)));
  const h = handBoxes.find((b) => b.color === pos.color && b.type === DROP_PIECE[usi[0]]);
  return h ? [h.cx, h.cy] : null;
}

/**
 * 候補手の矢印。優先度の高いものほど手前に描く。重なるものは boardArrows.ts のとおりに横へずらす。
 * 矢印は動かす駒の中心からではなく、少し先 (ARROW_START マス分) から出す (駒との重なりを減らす)。
 */
function drawArrows(ctx: CanvasRenderingContext2D, pos: Position, cell: (sqr: Square) => [number, number]): void {
  const target = arrowTargets.value;
  if (!target.usis.length || target.sfen !== sfenMain(pos.sfen)) return;
  const { sq } = geo;
  const center = (sqr: Square): [number, number] => {
    const [x, y] = cell(sqr);
    return [x + sq / 2 + 0.5, y + sq / 2 + 0.5];
  };
  const list: Array<Segment & { promote: boolean }> = [];
  for (const usi of target.usis) {
    const from = arrowStart(usi, pos, center);
    if (!from) continue;
    const [x2, y2] = center(parseSquare(usi.slice(2, 4)));
    list.push({ x1: from[0], y1: from[1], x2, y2, promote: usi.endsWith("+") });
  }
  const slots = arrowSlots(list);
  const step = sq * 0.2;
  const width = Math.max(2.5, sq * 0.06);
  const head = Math.max(9, sq * 0.26);
  const color = cssVar("--arrow");
  const plusColor = cssVar("--arrow-plus");
  // 縁取り: 盤の線と同じ黒を矢印の外側に細く回す。色相でなく明るさの差で輪郭が立つので、
  // 赤系が見分けにくい人にも、白い駒の上でも、重なった矢印同士でも形が追える
  const outline = cssVar("--board-line");
  const outlineWidth = Math.max(0.75, sq * 0.016);
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i];
    const [nx, ny] = arrowNormal(a);
    const ox = nx * step * slots[i];
    const oy = ny * step * slots[i];
    const x2 = a.x2 + ox;
    const y2 = a.y2 + oy;
    const len = Math.hypot(a.x2 - a.x1, a.y2 - a.y1) || 1;
    const ux = (a.x2 - a.x1) / len;
    const uy = (a.y2 - a.y1) / len;
    const x1 = a.x1 + ox + ux * sq * ARROW_START;
    const y1 = a.y1 + oy + uy * sq * ARROW_START;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const shaft = () => {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2 - ux * head * 0.8, y2 - uy * head * 0.8);
    };
    const headPath = () => {
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - ux * head - uy * head * 0.42, y2 - uy * head + ux * head * 0.42);
      ctx.lineTo(x2 - ux * head + uy * head * 0.42, y2 - uy * head - ux * head * 0.42);
      ctx.closePath();
    };
    // 先に縁 (太い黒) を描き、その上に矢印本体を重ねる
    ctx.strokeStyle = outline;
    ctx.fillStyle = outline;
    ctx.lineWidth = width + outlineWidth * 2;
    shaft();
    ctx.stroke();
    headPath();
    ctx.lineWidth = outlineWidth * 2;
    ctx.stroke();
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;
    shaft();
    ctx.stroke();
    headPath();
    ctx.fill();
    if (a.promote) {
      // 成る手: 赤い全角の ＋ を、矢印の脇 (直角に 0.24 マス) で、矢じりから矢印に沿って手前に下げた所に置く。縁取りは白。
      // 短い矢印でも、矢印の出る所より後ろには行かない
      const side = slots[i] < 0 ? -1 : 1;
      const visible = Math.hypot(x2 - x1, y2 - y1);
      const back = Math.min(head + sq * PLUS_BACK, visible * 0.75);
      const px = x2 - ux * back + nx * side * sq * 0.24;
      const py = y2 - uy * back + ny * side * sq * 0.24;
      ctx.font = `700 ${Math.max(11, Math.round(sq * 0.32))}px ${FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#fff";
      ctx.strokeText("＋", px, py);
      ctx.fillStyle = plusColor;
      ctx.fillText("＋", px, py);
    }
    ctx.lineCap = "butt";
    ctx.lineJoin = "miter";
  }
}

/**
 * 駒台。旧版と同じく歩・香・桂・銀・金・角・飛の順に並べる。
 * 左右に置くとき: 左は上から、右は下から。上下に置くとき: 上は左から、下は右から (盤を 180° 回すと同じ形)。
 * 手番の印は、駒を並べ始める側と反対の端に出す。
 */
function drawHand(ctx: CanvasRenderingContext2D, pos: Position, color: Color, which: "first" | "second"): void {
  const { sq } = geo;
  const box = which === "first" ? geo.first : geo.second;
  const vertical = geo.placement === "sides";
  const toMove = pos.color === color;
  ctx.font = `${Math.round(sq * 0.34)}px ${FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = toMove ? cssVar("--accent") : cssVar("--text-dim");
  const mark = color === Color.BLACK ? "☗" : "☖";
  if (vertical) ctx.fillText(mark, box.x + box.w / 2, which === "first" ? box.y + box.h - sq * 0.3 : box.y + sq * 0.3);
  else ctx.fillText(mark, which === "first" ? box.x + box.w - sq * 0.35 : box.x + sq * 0.35, box.y + box.h / 2);
  const hand = pos.hand(color);
  let k = 0;
  for (const type of HAND_ORDER_OLD) {
    const n = hand.count(type);
    if (!n) continue;
    let cx: number;
    let cy: number;
    if (vertical) {
      cx = box.x + box.w / 2 + 0.5;
      cy = which === "first" ? box.y + sq * 0.55 + k * sq : box.y + box.h - sq * 0.55 - k * sq;
    } else {
      // 上の駒台は左から、下の駒台は右から。端からの距離は同じ (盤の中心について点対称)
      cx = which === "first" ? box.x + sq * HAND_EDGE + k * sq * HAND_STEP : box.x + box.w - sq * HAND_EDGE - k * sq * HAND_STEP;
      cy = box.y + box.h / 2 + 0.5;
    }
    k++;
    const dragging = pending?.dragging && !(pending.from instanceof Square) && pending.from === type && color === pos.color;
    if (!dragging || n > 1) drawPiece(ctx, { color, type } as Piece, cx, cy, sq);
    handBoxes.push({ x: cx - sq / 2, y: cy - sq / 2, w: sq, h: sq, cx, cy, color, type });
    if (n > 1) {
      // 枚数: 下 (右) の駒台は駒の右下、上 (左) の駒台は点対称の左上 (文字は読める向きのまま)。
      // 白い数字だけだと駒や盤に重なって読みにくいので、黒い縁取りを付けて少し大きく出す
      ctx.font = `700 ${Math.round(sq * 0.36)}px ${FONT}`;
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";
      ctx.lineWidth = Math.max(2, sq * 0.09);
      ctx.strokeStyle = cssVar("--hand-count-outline");
      ctx.fillStyle = cssVar("--hand-count");
      let tx: number;
      let ty: number;
      if (which === "second") {
        ctx.textAlign = "left";
        tx = cx + sq * 0.26;
        ty = cy + sq * 0.36;
      } else {
        ctx.textAlign = "right";
        tx = cx - sq * 0.26;
        ty = cy - sq * 0.36;
      }
      ctx.strokeText(String(n), tx, ty);
      ctx.fillText(String(n), tx, ty);
    }
  }
}

function legalMoves(pos: Position, from: From): Map<number, { stay: boolean; promote: boolean }> {
  const out = new Map<number, { stay: boolean; promote: boolean }>();
  for (let index = 0; index < 81; index++) {
    const to = Square.newByIndex(index);
    const m = pos.createMove(from, to);
    if (!m) continue;
    const stay = pos.isValidMove(m);
    const promote = from instanceof Square && pos.isValidMove(m.withPromote());
    if (stay || promote) out.set(index, { stay, promote });
  }
  return out;
}

function pick(x: number, y: number): From | null {
  const pos = session.value.position();
  const sqr = squareAt(x, y);
  if (sqr) {
    const piece = pos.board.at(sqr);
    return piece && piece.color === pos.color ? sqr : null;
  }
  for (const h of handBoxes) {
    if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h && h.color === pos.color) return h.type;
  }
  return null;
}

function sameFrom(a: From, b: From): boolean {
  return a instanceof Square && b instanceof Square ? a.equals(b) : a === b;
}

/** 指す。成・不成は選択肢を出さずに決める (core/shogi/promotion.ts)。 */
function play(from: From, to: Square, explicitStay: boolean): boolean {
  const s = session.value;
  const pos = s.position();
  const m = pos.createMove(from, to);
  if (!m) return false;
  const canStay = pos.isValidMove(m);
  const pm: Move | null = from instanceof Square ? m.withPromote() : null;
  const canPromote = !!pm && pos.isValidMove(pm);
  const state = s.state;
  const decision = decidePromotion({
    canPromote,
    canStay,
    explicitStay,
    bookHasPromote: !!pm && state >= 0 && s.book.findMove(state, pm.usi) >= 0,
    bookHasStay: state >= 0 && s.book.findMove(state, m.usi) >= 0,
  });
  if (decision === null) return false;
  const usi = decision ? pm!.usi : m.usi;
  const alt = canPromote && canStay ? (decision ? m.usi : pm!.usi) : undefined;
  s.play(usi, alt);
  return true;
}

function local(e: MouseEvent): [number, number] {
  const r = canvas.value!.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

// ドラッグ中の動きと離した位置は window で受ける。ポインタのキャプチャは補助にとどめ、
// 「キャプチャが外れた」という通知ではドラッグをやめない (ブラウザによっては離す前に届き、駒が戻されるため)。
let listening = false;

function listen(on: boolean): void {
  if (on === listening) return;
  listening = on;
  if (on) {
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
  } else {
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", onPointerCancel, true);
  }
}

function endDrag(): void {
  pending = null;
  listen(false);
}

function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0 && e.button !== 2) return;
  const [x, y] = local(e);
  const pos = session.value.position();
  const target = squareAt(x, y);
  // 選択中の駒の行き先をクリック (右クリックなら不成)
  if (selected && target && selected.legal.has(target.index)) {
    const from = selected.from;
    selected = null;
    play(from, target, e.button === 2);
    redraw();
    return;
  }
  const from = pick(x, y);
  if (!from) {
    selected = null;
    redraw();
    return;
  }
  try {
    canvas.value!.setPointerCapture(e.pointerId);
  } catch {
    // キャプチャできなくても window で受けるので続けられる
  }
  pending = { from, pointerId: e.pointerId, button: e.button, x, y, dragging: false, px: x, py: y };
  listen(true);
  if (selected && sameFrom(selected.from, from) && e.button === 0) {
    // 同じ駒をもう一度クリックしたら選択を外す (ドラッグは続けられる)
    selected = null;
  } else {
    selected = { from, legal: legalMoves(pos, from) };
  }
  redraw();
}

function onPointerMove(e: PointerEvent): void {
  if (!pending || e.pointerId !== pending.pointerId) return;
  if (pending.dragging && e.buttons === 0) {
    // ボタンを離した通知を取りこぼした: いまの位置で離したことにする
    onPointerUp(e);
    return;
  }
  const [x, y] = local(e);
  pending.px = x;
  pending.py = y;
  if (!pending.dragging && Math.abs(x - pending.x) + Math.abs(y - pending.y) > DRAG_THRESHOLD) {
    pending.dragging = true;
    if (!selected) selected = { from: pending.from, legal: legalMoves(session.value.position(), pending.from) };
  }
  if (pending.dragging) redraw();
}

function onPointerUp(e: PointerEvent): void {
  const p = pending;
  if (!p || e.pointerId !== p.pointerId) return;
  endDrag();
  const [x, y] = local(e);
  // 押した位置から離れて離したらドラッグ (途中の pointermove が届いていなくても)
  const dragged = p.dragging || Math.abs(x - p.x) + Math.abs(y - p.y) > DRAG_THRESHOLD;
  if (dragged) {
    const target = dropSquareAt(x, y);
    const legal = selected?.legal ?? legalMoves(session.value.position(), p.from);
    selected = null;
    // 右ボタンでドラッグしたら不成
    if (target && legal.has(target.index)) play(p.from, target, p.button === 2);
  }
  redraw();
}

/** タッチなどでブラウザが操作を取り上げたとき (マウスでは起きない) */
function onPointerCancel(e: PointerEvent): void {
  if (!pending || e.pointerId !== pending.pointerId) return;
  endDrag();
  selected = null;
  redraw();
}

onMounted(async () => {
  const resize = () => {
    const r = wrap.value!.getBoundingClientRect();
    width = r.width;
    height = r.height;
    const dpr = window.devicePixelRatio || 1;
    canvas.value!.width = Math.round(width * dpr);
    canvas.value!.height = Math.round(height * dpr);
    canvas.value!.style.width = `${width}px`;
    canvas.value!.style.height = `${height}px`;
    layout();
    // 大きさを変えると Canvas は消える。次のフレームに回すと、消えたままの画面が 1 回見えてチカチカする
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    draw();
  };
  observer = new ResizeObserver(resize);
  observer.observe(wrap.value!);
  stopPixelRatio = watchPixelRatio(resize);
  sprite.onload = () => redraw();
  await document.fonts.ready;
  redraw();
});

onBeforeUnmount(() => {
  listen(false);
  observer?.disconnect();
  stopPixelRatio?.();
  if (frame) cancelAnimationFrame(frame);
});

const aspect = computed(() => units(ui.handPlacement));

watch(
  () => ui.handPlacement,
  (v) => {
    saveHandPlacement(v);
    layout();
    redraw();
  },
);

watch(arrowTargets, () => redraw());

// 局面が変わったとき (指した・戻った・別の定跡を開いた) と盤を反転したときだけ、選択とドラッグをやめる。
// 重みの変更などで再描画するだけのときは、持ち上げた駒をそのままにする
let shown = { sfen: "", flipped: false };
watch(
  () => [ui.revision, ui.flipped, session.value],
  () => {
    const now = { sfen: session.value.sfen(), flipped: ui.flipped };
    if (now.sfen !== shown.sfen || now.flipped !== shown.flipped) {
      selected = null;
      endDrag();
    }
    shown = now;
    redraw();
  },
);
</script>

<template>
  <div ref="wrap" class="board" :style="{ aspectRatio: `${aspect.w} / ${aspect.h}` }">
    <canvas
      ref="canvas"
      @pointerdown="onPointerDown"
      @contextmenu.prevent
    />
  </div>
</template>

<style scoped>
.board {
  width: 100%;
  /* 比率は駒台の置き方で変わる (layout() の単位と同じ。テンプレートで指定) */
  max-height: 66vh;
  overflow: hidden;
}
canvas {
  display: block;
  touch-action: none;
}
</style>
