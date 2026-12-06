// ツリーの全体図 (ミニチュア)。ノードを点で打つだけ (文字・枝は描かない)。いま見ている範囲を枠で出す。
//
// - 縦と横は同じ倍率で縮める (ツリーをそのまま小さくした形。枠も本体の画面と同じ縦横比になる)。
// - ツリーの右下に浮かせ、箱の形はツリーの形に合わせる (縦長のツリーは細く高く、横長は低く広く。大きさの上限は TreeView が決める)。
//   背景は透かす (下のノードがうっすら見える)。箱に隠れたノードは、本体では「見えていない」と扱う (treeRenderer の occluded)。
// - 縮めすぎると、ポインタを 1 px 動かしただけで視点が大きく飛ぶ (感度が高すぎる)。1 px に入れる行は MAX_ROWS_PER_PX まで。
//   それより大きいツリーは、見ている所の周りだけを出す (見ている所を真ん中に。端では端に寄せる)。
// - ドラッグで動かす: 押した所を本体の真ん中に出し、動かす間は付いていく。離すと決まり、Esc で元に戻す。ホバーでは何もしない。
// - 全体図の上にポインタがある間は、出す範囲を止める (視点に付いて範囲が動くと、ポインタの下の場所がずれる)。
//   ホイールで範囲を上下 (Shift で左右) に動かせる (大きいツリーの遠くを出す)。

import type { TreeLayout } from "../core/layout/treeLayout";

/** 1 px に入れる行の上限 (これより大きいツリーは周りだけを出す) */
export const MAX_ROWS_PER_PX = 16;
/** 見ている範囲の枠の、いちばん小さい大きさ (CSS px。これより小さいと縦横比を保ったまま広げる) */
const FRAME_MIN = 10;
/** 箱のいちばん小さい大きさ (CSS px。小さいツリーでも押せるように) */
export const MIN_BOX = 16;
/** 小さいツリーを引き伸ばす上限 (ツリーの 1 px あたり。行の高さ 25 px が 3 px ほど) */
export const MAX_SCALE = 0.12;

/** ツリーの大きさの単位 (本体の倍率 1 のときの px) */
export interface Cell {
  colW: number;
  rowH: number;
  nodeW: number;
  nodeH: number;
}

export interface MapGeometry {
  /** 全体図の 1 px = ツリーの 1 / scale px */
  scale: number;
  /** 出している範囲の左上 (ツリーの px)。全体が入る軸は、ツリーを箱の真ん中に置く (箱の方が大きければ負) */
  left: number;
  top: number;
  /** 全体図に入る範囲 (ツリーの px) */
  windowW: number;
  windowH: number;
  /** その軸は周りだけを出している */
  windowedX: boolean;
  windowedY: boolean;
}

export interface MapBox {
  /** 全体図の 1 px = ツリーの 1 / scale px */
  scale: number;
  /** 全体図の大きさ (CSS px) */
  width: number;
  height: number;
}

/**
 * 全体図の箱の大きさ。ツリーの形のまま縮め (縦長のツリーは細く高く、横長は低く広く)、maxW × maxH に収める。
 * 収めると 1 px に MAX_ROWS_PER_PX 行を超える軸は、上限の大きさにして周りだけを出す。
 */
export function mapBox(treeW: number, treeH: number, maxW: number, maxH: number, rowH: number): MapBox {
  const tw = Math.max(1, treeW);
  const th = Math.max(1, treeH);
  const scale = Math.min(MAX_SCALE, Math.max(1 / (MAX_ROWS_PER_PX * rowH), Math.min(maxW / tw, maxH / th)));
  return {
    scale,
    // 切り上げる (切り捨てると、入るはずのツリーの端が少し欠けて「周りだけ」になる)
    width: Math.max(1, Math.min(Math.floor(maxW), Math.ceil(Math.max(MIN_BOX, tw * scale)))),
    height: Math.max(1, Math.min(Math.floor(maxH), Math.ceil(Math.max(MIN_BOX, th * scale)))),
  };
}

/**
 * 全体図に出す範囲。treeW / treeH はツリー全体の大きさ、center は本体の真ん中 (どれもツリーの px)。
 * origin を渡すと、その範囲に止める (ポインタが全体図の上にある間)。渡さなければ、見ている所を真ん中にする。
 */
export function mapGeometry(treeW: number, treeH: number, box: MapBox, center: { x: number; y: number }, origin?: { left: number; top: number }): MapGeometry {
  const tw = Math.max(1, treeW);
  const th = Math.max(1, treeH);
  const scale = box.scale;
  const windowW = box.width / scale;
  const windowH = box.height / scale;
  const windowedX = tw > windowW;
  const windowedY = th > windowH;
  const clamp = (v: number, max: number) => Math.min(Math.max(0, max), Math.max(0, v));
  return {
    scale,
    left: windowedX ? clamp(origin?.left ?? center.x - windowW / 2, tw - windowW) : -(windowW - tw) / 2,
    top: windowedY ? clamp(origin?.top ?? center.y - windowH / 2, th - windowH) : -(windowH - th) / 2,
    windowW,
    windowH,
    windowedX,
    windowedY,
  };
}

/** 全体図の点 (CSS px) → ツリーの位置 (px。ツリーの外へははみ出さない) */
export function mapToTree(g: MapGeometry, x: number, y: number, treeW: number, treeH: number): { x: number; y: number } {
  return {
    x: Math.min(treeW, Math.max(0, g.left + x / g.scale)),
    y: Math.min(treeH, Math.max(0, g.top + y / g.scale)),
  };
}

/** 列の中で row 以上の最初の位置 (byColumn は行の昇順) */
function lowerBound(list: Int32Array, rowOf: Int32Array, row: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rowOf[list[mid]] < row) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface MapColors {
  bg: string;
  dot: string;
  frame: string;
}

function cssColor(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** "#rrggbb" などを ImageData 用の 0xAABBGGRR に (読めなければ灰色) */
function packColor(css: string, alpha = 255): number {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return (alpha << 24) | 0x808080;
  ctx.fillStyle = "#808080";
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return ((alpha << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

export class TreeMinimap {
  width = 0;
  height = 0;
  private colors: MapColors = { bg: "#000", dot: "#888", frame: "#f0f" };
  private dotPixel = 0xff888888;
  /** 点の層 (配置・範囲・大きさが変わったときだけ描き直す) */
  private dots: { key: string; image: ImageData } | null = null;

  constructor(readonly canvas: HTMLCanvasElement) {
    this.refreshTheme();
  }

  refreshTheme(): void {
    this.colors = { bg: cssColor("--panel", "#222"), dot: cssColor("--text-dim", "#888"), frame: cssColor("--accent", "#f0f") };
    this.dotPixel = packColor(this.colors.dot, 200);
    this.dots = null;
  }

  resize(width: number, height: number): void {
    const dpr = window.devicePixelRatio || 1;
    this.width = width;
    this.height = height;
    this.canvas.width = Math.max(1, Math.round(width * dpr));
    this.canvas.height = Math.max(1, Math.round(height * dpr));
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.dots = null;
  }

  /**
   * 描く。revision は配置が変わったら変わる値 (同じなら点の層を使い回す)。
   * view は本体の見えている範囲 (ツリーの px)。
   */
  draw(layout: TreeLayout, revision: unknown, g: MapGeometry, cell: Cell, view: { x0: number; x1: number; y0: number; y1: number }): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx || this.width <= 0 || this.height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    const W = this.canvas.width;
    const H = this.canvas.height;
    const key = `${String(revision)}|${g.left}|${g.top}|${g.scale}|${W}|${H}`;
    if (this.dots?.key !== key) this.dots = { key, image: this.paintDots(ctx, layout, g, cell, W, H, dpr) };
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.putImageData(this.dots.image, 0, 0);
    // いま見ている範囲 (本体の画面と同じ縦横比)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    let w = (view.x1 - view.x0) * g.scale;
    let h = (view.y1 - view.y0) * g.scale;
    const cx = ((view.x0 + view.x1) / 2 - g.left) * g.scale;
    const cy = ((view.y0 + view.y1) / 2 - g.top) * g.scale;
    // 大きいツリーでは枠が点ほどになるので、縦横比はそのままで見える大きさまで広げる (真ん中は同じ)
    const k = Math.max(1, FRAME_MIN / Math.max(w, h, 1e-9));
    w *= k;
    h *= k;
    ctx.strokeStyle = this.colors.frame;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(cx - w / 2) + 0.5, Math.round(cy - h / 2) + 0.5, Math.max(1, Math.round(w) - 1), Math.max(1, Math.round(h) - 1));
  }

  private paintDots(ctx: CanvasRenderingContext2D, layout: TreeLayout, g: MapGeometry, cell: Cell, W: number, H: number, dpr: number): ImageData {
    const image = ctx.createImageData(W, H);
    const px = new Uint32Array(image.data.buffer);
    // 背景は透かす (箱の背景は CSS で。下のノードがうっすら見える)
    px.fill(0);
    const k = g.scale * dpr;
    // ノードの形のまま縮める (1 画素より小さければ 1 画素)
    const dw = Math.max(1, Math.round(cell.nodeW * k));
    const dh = Math.max(1, Math.round(cell.nodeH * k));
    const rowStart = Math.floor(g.top / cell.rowH);
    const rowEnd = (g.top + g.windowH) / cell.rowH;
    const dot = this.dotPixel;
    const c0 = Math.max(0, Math.floor(g.left / cell.colW));
    for (let c = c0; c < layout.columns && c < layout.byColumn.length; c++) {
      const list = layout.byColumn[c];
      if (!list?.length) continue;
      const x = Math.floor((c * cell.colW - g.left) * k);
      if (x >= W) break;
      const xs = Math.max(0, x);
      const xe = Math.min(W, x + dw);
      if (xe <= xs) continue;
      for (let i = lowerBound(list, layout.row, rowStart); i < list.length; i++) {
        const row = layout.row[list[i]];
        if (row >= rowEnd) break;
        const y = Math.floor((row * cell.rowH - g.top) * k);
        if (y >= H) break;
        const ys = Math.max(0, y);
        const ye = Math.min(H, y + dh);
        for (let yy = ys; yy < ye; yy++) {
          const base = yy * W;
          for (let xx = xs; xx < xe; xx++) px[base + xx] = dot;
        }
      }
    }
    return image;
  }
}
