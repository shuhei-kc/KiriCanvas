// ツリーの Canvas 描画とクリック判定。見えている範囲だけを描く。
// 配置は core/layout/treeLayout.ts、配色は theme.css のトークン。

import { NODE_BODY, NODE_LOOP, NODE_MERGE, NODE_TERMINAL } from "../core/book/unfold";
import { decodeEval } from "../core/sbk/codec";
import { inlineComment, textUnits } from "../core/layout/treeLayout";
import { cssVar } from "./colors";
import { clearTextWidths, fitFontPx, textWidthPx } from "./fitText";
import { type RailSlot, childRail, insertionIndex } from "./childRail";
import { COL_W, COMMENT_UNIT_PX, type Follow, type Session } from "./session";
import type { SharedMark } from "./tabs";

export const NODE_W = 80;
export const NODE_H = 20;
export const ROW_H = 25;
export const HEADER_H = 22;
/**
 * 倍率の範囲。小さい方は 0.5 まで (2026-11-11。それより小さいと手の文字が読めず、文字を作るのに時間がかかる。
 * ツリー全体の形は全体図 treeMinimap.ts で見る)
 */
export const MIN_ZOOM = 0.5;
/** ノードの評価値の箱の不透明度 (2026-11-11 に 65〜100% を見比べて決めた) */
const EVAL_BOX_ALPHA = 0.8;
/** 重みが 1 より大きい手の、左端の帯の幅 (ノードの座標) */
const WEIGHTED_BAR = 3;
export const MAX_ZOOM = 3;
const FONT = '"BIZ UDGothic", monospace';
/** 合流の手数をノードの上に出すときの地の濃さ (1 で下の指し手が完全に隠れる) */
const MERGE_MARK_BG_ALPHA = 0.55;

interface Theme {
  bg: string;
  grid: string;
  gridSelected: string;
  line: string;
  path: string;
  accent: string;
  nodeBlack: string;
  nodeWhite: string;
  nodeText: string;
  groupSelected: string;
  hoverSibling: string;
  weighted: string;
  comment: string;
  fold: string;
  text: string;
  textDim: string;
  panel: string;
}

function readTheme(): Theme {
  return {
    bg: cssVar("--bg"),
    grid: cssVar("--grid"),
    gridSelected: cssVar("--grid-selected"),
    line: cssVar("--line"),
    path: cssVar("--path"),
    accent: cssVar("--accent"),
    nodeBlack: cssVar("--node-black"),
    nodeWhite: cssVar("--node-white"),
    nodeText: cssVar("--node-text"),
    groupSelected: cssVar("--group-selected"),
    hoverSibling: cssVar("--hover-sibling"),
    weighted: cssVar("--weighted"),
    comment: cssVar("--comment"),
    fold: cssVar("--fold"),
    text: cssVar("--text"),
    textDim: cssVar("--text-dim"),
    panel: cssVar("--panel"),
  };
}

export type Hit = { node: number; ghost: boolean } | null;

/** ノードをドラッグしているときの状態。候補の並び (slots) は掴んだときの配置で固定する */
interface NodeDrag {
  node: number;
  /** 動かしている子の、候補の並びの番号 */
  index: number;
  slots: RailSlot[];
  /** 列の左端 (画面) */
  x: number;
  /** 動かしているノードの上端 (画面) */
  y: number;
  /** 掴んだ位置とノードの上端の差 */
  grab: number;
  /** 動かしている子を除いた並びの、入る番号 */
  target: number;
}

/** 画面の上下の端からこの範囲にポインタがあるとスクロールする */
const EDGE_ZONE = 28;
const EDGE_SPEED = 10;

export class TreeRenderer {
  ox = 24;
  oy = 16;
  z = 1;
  hover = -1;
  /** 右クリックしたノード (メニューを開いている間、薄く強調する) */
  contextNode = -1;
  /** 右クリックしたのがゴーストなら、その位置 */
  contextGhost: { x: number; y: number } | null = null;
  /** 合流で本体へ移る前の視点 (← で戻ったときに戻す) */
  private jumpBack: { ox: number; oy: number; z: number } | null = null;
  /** ツリーの上に浮かせた全体図の箱 (canvas の座標)。ここに隠れたノードは「見えていない」と扱う */
  occluded: { x: number; y: number; w: number; h: number } | null = null;
  width = 0;
  height = 0;
  private theme: Theme = readTheme();
  ghostBoxes: Array<{ x: number; y: number; w: number; h: number; node: number }> = [];
  private evalCache = new Map<number, string>();
  private lastView: unknown = null;
  private lastEvals = -1;
  /** ドラッグ中のノード */
  drag: NodeDrag | null = null;

  /**
   * sharedTabs: その局面がほかのタブの定跡にもあれば、そのタブの色 (無ければ空)
   */
  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly sharedTabs: (s: Session, state: number) => readonly SharedMark[] = () => [],
  ) {}

  resize(width: number, height: number): void {
    const dpr = window.devicePixelRatio || 1;
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
  }

  // ---- 座標 -----------------------------------------------------------

  private sx(col: number): number {
    return this.ox + col * COL_W * this.z;
  }

  private sy(row: number): number {
    return HEADER_H + this.oy + row * ROW_H * this.z;
  }

  /** ノードが画面の見える範囲にあるか */
  isVisible(s: Session, node: number, margin = 0): boolean {
    const c = s.layout.col[node];
    if (c < 0) return false;
    const x = this.sx(c);
    const y = this.sy(s.layout.row[node]);
    return x + NODE_W * this.z > margin && x < this.width - margin && y + NODE_H * this.z > HEADER_H + margin && y < this.height - margin;
  }

  center(s: Session, node: number): void {
    const c = s.layout.col[node];
    if (c < 0) return;
    this.ox = this.width / 2 - (c * COL_W + NODE_W / 2) * this.z;
    this.oy = (this.height - HEADER_H) / 2 - (s.layout.row[node] * ROW_H + NODE_H / 2) * this.z;
  }

  private centerY(s: Session, node: number): void {
    this.oy = (this.height - HEADER_H) / 2 - (s.layout.row[node] * ROW_H + NODE_H / 2) * this.z;
  }

  /** 選択ノードが見えているか (「選択ノードへ」ボタンを出すかどうか。全体図の箱に隠れていたら見えていない) */
  selectedVisible(s: Session): boolean {
    return this.isVisible(s, s.cursor.node) && !this.covered(s, s.cursor.node);
  }

  /** ノードが全体図の箱に少しでも隠れているか */
  private covered(s: Session, node: number): boolean {
    const o = this.occluded;
    const c = s.layout.col[node];
    if (!o || c < 0) return false;
    const x = this.sx(c);
    const y = this.sy(s.layout.row[node]);
    return x < o.x + o.w && x + NODE_W * this.z > o.x && y < o.y + o.h && y + NODE_H * this.z > o.y;
  }

  /** ノードが画面に完全に収まっているか (軸ごと。少しでもはみ出していれば false) */
  private inside(s: Session, node: number, axis: "x" | "y"): boolean {
    const c = s.layout.col[node];
    if (node < 0 || node >= s.view.size || c < 0) return false;
    if (axis === "x") {
      // 全体図の箱 (右の 1/3 より右にある) に隠れていたら、横に収まっていないと扱う (真ん中へ寄せると箱から出る)
      const x = this.sx(c);
      return x >= 0 && x + NODE_W * this.z <= this.width && !this.covered(s, node);
    }
    const y = this.sy(s.layout.row[node]);
    return y >= HEADER_H && y + NODE_H * this.z <= this.height;
  }

  private centerX(s: Session, node: number): void {
    this.ox = this.width / 2 - (s.layout.col[node] * COL_W + NODE_W / 2) * this.z;
  }

  /** はみ出している軸だけ、ノードを画面の中央に持ってくる (端に寄せない)。 */
  private ensureInside(s: Session, node: number): void {
    if (!this.inside(s, node, "x")) this.centerX(s, node);
    if (!this.inside(s, node, "y")) this.centerY(s, node);
  }

  /** 操作のあとの視点の動かし方を適用する。 */
  applyFollow(s: Session, f: Follow | null): void {
    const node = s.cursor.node;
    if (f?.kind === "stay") {
      this.jumpBack = null;
      return;
    }
    if (f?.kind === "keep") {
      // 並べ替え: 動かしたノードが画面外 (一部でも) に出たときだけ同じ画面位置に戻す。編集 (always): 編集した所を常に同じ位置に。
      // どちらも選択ノードは追わない
      const n = f.node;
      if (n < s.view.size && s.layout.col[n] >= 0 && (f.always || !(this.inside(s, n, "x") && this.inside(s, n, "y")))) {
        this.ox += (f.col - s.layout.col[n]) * COL_W * this.z;
        if (f.y !== undefined) this.oy += f.y - this.sy(s.layout.row[n]);
        else this.oy += (f.row - s.layout.row[n]) * ROW_H * this.z;
      }
      this.jumpBack = null;
      return;
    }
    if (!f || s.layout.col[node] < 0) return;
    const z = this.z;
    switch (f.kind) {
      case "step": {
        // 前の選択ノードが画面に収まっていたら、ちょうど 1 列分だけ横に動かす (選択ノードが同じ横位置に留まる)
        if (this.inside(s, f.from, "x") && this.inside(s, f.from, "y")) {
          this.ox -= (s.layout.col[node] - s.layout.col[f.from]) * COL_W * z;
          // 開始局面の列より右へは行き過ぎない
          if (this.ox > 24) this.ox = 24;
        }
        break;
      }
      case "jump":
        this.jumpBack = { ox: this.ox, oy: this.oy, z: this.z };
        break;
      case "back":
        if (this.jumpBack && this.jumpBack.z === this.z) {
          this.ox = this.jumpBack.ox;
          this.oy = this.jumpBack.oy;
        }
        this.jumpBack = null;
        break;
      case "anchor":
        // 編集前と同じ画面位置に置く
        this.ox += (f.col - s.layout.col[node]) * COL_W * z;
        this.oy += (f.row - s.layout.row[node]) * ROW_H * z;
        break;
      case "place":
        this.ox += f.x - this.sx(s.layout.col[node]);
        this.oy += f.y - this.sy(s.layout.row[node]);
        break;
      case "nearest":
      case "center":
        break;
    }
    // どの操作でも、選択ノードが少しでもはみ出していれば、その軸だけ中央へ
    this.ensureInside(s, node);
    // 戻る先の視点は、合流で移った直後 (← で戻れる間) だけ覚えておく
    if (f.kind !== "jump" && f.kind !== "back" && f.kind !== "anchor") this.jumpBack = null;
  }

  zoomAt(factor: number, px = this.width / 2, py = this.height / 2): void {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.z * factor));
    const k = z / this.z;
    this.ox = px - (px - this.ox) * k;
    this.oy = py - HEADER_H - (py - HEADER_H - this.oy) * k;
    this.z = z;
  }

  // ---- 判定 -----------------------------------------------------------

  hit(s: Session, mx: number, my: number): Hit {
    for (const g of this.ghostBoxes) {
      if (mx >= g.x && mx <= g.x + g.w && my >= g.y && my <= g.y + g.h) return { node: g.node, ghost: true };
    }
    if (my < HEADER_H) return null;
    const wx = (mx - this.ox) / this.z;
    const wy = (my - HEADER_H - this.oy) / this.z;
    const c = Math.floor(wx / COL_W);
    const r = Math.floor(wy / ROW_H);
    if (c < 0 || c >= s.layout.columns || r < 0) return null;
    if (wx - c * COL_W > NODE_W + 14 || wy - r * ROW_H > NODE_H) return null;
    const list = s.layout.byColumn[c];
    const i = lowerBound(list, s.layout.row, r);
    if (i < list.length && s.layout.row[list[i]] === r) return { node: list[i], ghost: false };
    return null;
  }

  /**
   * ポインタの判定 (ホバー・クリック・ドラッグ・ダブルクリック・右クリックで共通)。隣り合う候補 (同じ親の子) の
   * 隙間 (5px) に入っても、近い方のノードを返す。候補の列をなぞっているときに隙間でハイライトが途切れず、
   * ハイライトされているノードがそのままクリックで選べる (ハイライトとクリックの範囲を一致させる)。
   */
  pointerHit(s: Session, mx: number, my: number): Hit {
    const h = this.hit(s, mx, my);
    if (h || my < HEADER_H) return h;
    const wx = (mx - this.ox) / this.z;
    const wy = (my - HEADER_H - this.oy) / this.z;
    const c = Math.floor(wx / COL_W);
    const r = Math.floor(wy / ROW_H);
    if (c < 0 || c >= s.layout.columns || r < 0 || wx - c * COL_W > NODE_W + 14) return null;
    const list = s.layout.byColumn[c];
    const i = lowerBound(list, s.layout.row, r);
    const above = i < list.length && s.layout.row[list[i]] === r ? list[i] : -1;
    if (above < 0) return null;
    const below = i + 1 < list.length && s.layout.row[list[i + 1]] === r + 1 ? list[i + 1] : -1;
    if (below < 0) return null;
    const parent = s.view.parent;
    if (parent[above] < 0 || parent[above] !== parent[below]) return null;
    const inGap = wy - r * ROW_H - NODE_H;
    return { node: inGap < (ROW_H - NODE_H) / 2 ? above : below, ghost: false };
  }

  // ---- 描画 -----------------------------------------------------------

  draw(s: Session): void {
    const ctx = this.canvas.getContext("2d")!;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const t = this.theme;
    const z = this.z;
    const W = this.width;
    const H = this.height;
    const { layout, view, cursor } = s;
    ctx.fillStyle = t.bg;
    ctx.fillRect(0, 0, W, H);
    if (this.lastView !== s.view || this.lastEvals !== s.evalRevision) {
      // 定跡を編集すると表示が作り直される
      this.evalCache.clear();
      this.lastView = s.view;
      this.lastEvals = s.evalRevision;
    }

    const c0 = Math.max(0, Math.floor(-this.ox / (COL_W * z)) - 1);
    const c1 = Math.min(layout.columns - 1, Math.ceil((W - this.ox) / (COL_W * z)) + 1);
    const r0 = Math.floor(-this.oy / (ROW_H * z)) - 1;
    const r1 = Math.ceil((H - HEADER_H - this.oy) / (ROW_H * z)) + 1;
    const selected = cursor.node;
    // 定跡に無い局面にいる間は、ツリーでは何も選ばない (外れる前の局面を選んでいるように見せない)
    const outside = s.outsideBook;
    const selCol = outside ? -1 : layout.col[selected];

    // 列の目盛り線
    for (let c = c0; c <= c1; c++) {
      const x = this.sx(c) + (NODE_W * z) / 2;
      ctx.strokeStyle = c === selCol ? t.gridSelected : t.grid;
      ctx.lineWidth = c === selCol ? 1.5 : 1;
      line(ctx, x, HEADER_H, x, H);
    }

    // 実際に辿った手順のノードと、選択ノードより下
    const route = this.routeNodes(s);
    // 選択ノードより下か: 見えている枝ごとに親をたどって調べる (下にあるノードを全部たどって印を付けると、
    // 大きな定跡のルート近くを選んでいるとき、描くたびに全ノードをなめることになる)
    const selDepth = outside ? -1 : view.depth[selected];
    const below = (i: number): boolean => {
      if (selDepth < 0) return false;
      let d = view.depth[i] - selDepth;
      if (d <= 0) return false;
      let n = i;
      while (d-- > 0) n = view.parent[n];
      return n === selected;
    };

    // 枝。見えている行の範囲だけを見る: 列の中は行の昇順で、親の行も昇順、子の行は親の行以上なので、
    // 「子が画面の上端より下」から始めて「親が画面の下端より下」になったらやめれば、画面を横切る枝をすべて拾える
    ctx.lineWidth = Math.max(1, z);
    for (let c = Math.max(1, c0); c <= Math.min(layout.columns - 1, c1 + 1); c++) {
      const list = layout.byColumn[c];
      for (let k = lowerBound(list, layout.row, r0); k < list.length; k++) {
        const i = list[k];
        const p = view.parent[i];
        if (layout.row[p] > r1) break;
        const x1 = this.sx(c - 1) + NODE_W * z;
        const y1 = this.sy(layout.row[p]) + (NODE_H * z) / 2;
        const x2 = this.sx(c);
        const y2 = this.sy(layout.row[i]) + (NODE_H * z) / 2;
        if (Math.max(y1, y2) < HEADER_H || Math.min(y1, y2) > H) continue;
        const hi = (route.has(i) && route.has(p)) || below(i);
        ctx.strokeStyle = hi ? t.path : t.line;
        ctx.lineWidth = hi ? Math.max(1.5, 1.5 * z) : Math.max(1, z);
        line(ctx, x1, y1, x2, y2);
      }
    }

    // 同一局面グループの強調 (選択中とホバー中)
    const selState = view.state[selected];
    const hoverState = this.hover >= 0 ? view.state[this.hover] : -1;
    const hl = new Set<number>();
    if (!outside && s.groupColorOf(selState)) hl.add(selState);
    if (s.groupColorOf(hoverState)) hl.add(hoverState);
    for (const st of hl) this.drawGroupLinks(ctx, s, st, st === hoverState ? this.hover : view.bodyNode[st]);

    // 合流で本体へ移った直後: 元のスタブから本体への線
    if (!outside && cursor.arrival >= 0) {
      const a = cursor.arrival;
      ctx.save();
      ctx.setLineDash([4 * z, 3 * z]);
      ctx.strokeStyle = t.accent;
      ctx.lineWidth = Math.max(1.5, 2 * z);
      line(ctx, this.sx(layout.col[a]) + (NODE_W * z) / 2, this.sy(layout.row[a]) + (NODE_H * z) / 2, this.sx(layout.col[selected]) + (NODE_W * z) / 2, this.sy(layout.row[selected]) + (NODE_H * z) / 2);
      ctx.restore();
    }

    // ノード
    const hoverParent = this.hover >= 0 ? view.parent[this.hover] : -2;
    for (let c = c0; c <= c1; c++) {
      const list = layout.byColumn[c];
      for (let k = lowerBound(list, layout.row, r0); k < list.length; k++) {
        const i = list[k];
        if (layout.row[i] > r1) break;
        this.drawNode(ctx, s, i, {
          group: hl.has(view.state[i]),
          hovered: i === this.hover,
          hoverSibling: hoverParent >= 0 && view.parent[i] === hoverParent && i !== this.hover,
        });
      }
    }

    // 合流の手数は右の列のノードに隠れることがある。スタブより左の列を選んでいる間は、これから進む先なので前に出す
    // (スタブと同じ列を選んでいるときは出さない。右の列はいまの局面の子なので、そちらを隠さない)
    for (let c = Math.max(c0, selCol + 1); c <= c1; c++) {
      const list = layout.byColumn[c];
      for (let k = lowerBound(list, layout.row, r0); k < list.length; k++) {
        const i = list[k];
        if (layout.row[i] > r1) break;
        if (view.kind[i] === NODE_MERGE) this.drawMergeMark(ctx, s, i, this.sx(c), this.sy(layout.row[i]), true);
      }
    }

    // 選択枠
    if (!outside && layout.col[selected] >= 0) {
      const off = Math.max(1.5, 2 * z);
      ctx.strokeStyle = t.accent;
      ctx.lineWidth = Math.max(2, 3 * z);
      ctx.strokeRect(this.sx(selCol) - off, this.sy(layout.row[selected]) - off, NODE_W * z + off * 2, NODE_H * z + off * 2);
    }
    if (!outside && cursor.arrival >= 0) {
      const a = cursor.arrival;
      ctx.save();
      ctx.setLineDash([3 * z, 3 * z]);
      ctx.strokeStyle = t.accent;
      ctx.lineWidth = Math.max(1, 1.5 * z);
      ctx.strokeRect(this.sx(layout.col[a]) - 2, this.sy(layout.row[a]) - 2, NODE_W * z + 4, NODE_H * z + 4);
      ctx.restore();
    }

    if (this.drag) this.drawDrag(ctx, s, this.drag);
    else if (!outside) this.drawChildGhosts(ctx, s);
    this.drawContextTarget(ctx, s);
    this.drawHeader(ctx, s, c0, c1);
  }

  /** 実際に辿った手順 (棋譜のいまの位置まで) がツリーで通るノード。合流スタブを通るときは、スタブと本体の両方。 */
  private routeNodes(s: Session): Set<number> {
    const out = new Set<number>([0]);
    const { view, cursor, book } = s;
    const links = cursor.treeLinks;
    let node = 0;
    for (const usi of cursor.path) {
      const from = view.kind[node] === NODE_MERGE || view.kind[node] === NODE_LOOP ? view.bodyNode[view.state[node]] : node;
      if (from < 0) break;
      out.add(from);
      let c = links.firstChild[from];
      while (c >= 0 && book.usiOf(view.state[from], view.moveIndex[c]) !== usi) c = links.nextSibling[c];
      if (c < 0) break;
      out.add(c);
      node = c;
    }
    return out;
  }

  private drawGroupLinks(ctx: CanvasRenderingContext2D, s: Session, state: number, from: number): void {
    const { layout } = s;
    const z = this.z;
    const color = s.groupColorOf(state) ?? this.theme.textDim;
    const fx = this.sx(layout.col[from]) + (NODE_W * z) / 2;
    const fy = this.sy(layout.row[from]) + (NODE_H * z) / 2;
    for (const i of s.occurrences(state)) {
      if (i === from || layout.col[i] < 0) continue;
      const tx = this.sx(layout.col[i]) + (NODE_W * z) / 2;
      const ty = this.sy(layout.row[i]) + (NODE_H * z) / 2;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(2, 3 * z);
      line(ctx, fx, fy, tx, ty);
      ctx.setLineDash([5 * z, 3 * z]);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(1, 1.2 * z);
      line(ctx, fx, fy, tx, ty);
      ctx.restore();
    }
  }

  /** 指した後の手番 (先手番なら true)。ルートは開始局面の手番。 */
  private blackToMove(s: Session, node: number): boolean {
    const p = s.view.parent[node];
    if (p < 0) return / b /.test(` ${s.rootSfen} `);
    // 後手の手 (指し手コードが負) を指した後は先手番
    return s.book.codeOf(s.view.state[p], s.view.moveIndex[node]) < 0;
  }

  private weightOf(s: Session, node: number): number {
    const p = s.view.parent[node];
    if (p < 0) return 1;
    return s.book.weightOf(s.view.state[p], s.view.moveIndex[node]);
  }

  private evalText(s: Session, state: number): string {
    let v = this.evalCache.get(state);
    if (v === undefined) {
      const ev = s.book.evalsRaw(state);
      v = ev.length ? String(decodeEval(ev[0]).value) : "";
      this.evalCache.set(state, v);
    }
    return v;
  }

  private drawNode(ctx: CanvasRenderingContext2D, s: Session, i: number, o: { group: boolean; hoverSibling: boolean; hovered?: boolean }, ghost = false, at?: { x: number; y: number }): void {
    const t = this.theme;
    const z = this.z;
    const { view, layout } = s;
    const x = at?.x ?? this.sx(layout.col[i]);
    const y = at?.y ?? this.sy(layout.row[i]);
    const w = NODE_W * z;
    const h = NODE_H * z;
    const kind = view.kind[i];
    const state = view.state[i];
    if (kind === NODE_TERMINAL) {
      ctx.fillStyle = t.panel;
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = t.textDim;
      const text = `${s.label(i)} (終端)`;
      ctx.font = `${fitFontPx(ctx, text, 12 * z, w - 8 * z, 400, FONT)}px ${FONT}`;
      ctx.textBaseline = "middle";
      ctx.fillText(text, x + 4 * z, y + h / 2);
      return;
    }
    const nodeWeight = this.weightOf(s, i);
    const disabled = nodeWeight === 0;
    // 重みが 1 より大きい手: 左端に帯を重ね、指し手を太字にする (塗りは変えない)
    const weighted = nodeWeight > 1;
    const base = this.blackToMove(s, i) ? t.nodeBlack : t.nodeWhite;
    // ゴースト: 手番の色はそのまま、少し落ち着かせる (本物より薄く、破線の枠)
    const alpha = ghost ? (disabled ? 0.5 : 0.8) : disabled ? 0.6 : 1;
    ctx.save();
    if (ghost) {
      ctx.fillStyle = t.bg;
      ctx.fillRect(x, y, w, h);
    }
    ctx.globalAlpha = alpha;
    ctx.fillStyle = o.group ? t.groupSelected : base;
    ctx.fillRect(x, y, w, h);
    if (o.hoverSibling || (o.hovered && !o.group)) {
      ctx.fillStyle = t.hoverSibling;
      ctx.globalAlpha = alpha * (o.hovered ? 0.75 : 0.35);
      ctx.fillRect(x, y, w, h);
      ctx.globalAlpha = alpha;
    }
    // 枠: 同一局面グループの色 / ゴーストは破線
    const g = s.groupColorOf(state);
    if (ghost) {
      ctx.setLineDash([3 * z, 2 * z]);
      ctx.strokeStyle = t.text;
      ctx.lineWidth = Math.max(1, z);
      ctx.globalAlpha = 0.85;
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.92;
    } else if (o.hovered) {
      ctx.strokeStyle = g ?? t.text;
      ctx.lineWidth = Math.max(2, 2.5 * z);
      ctx.strokeRect(x, y, w, h);
    } else if (g) {
      ctx.strokeStyle = g;
      ctx.lineWidth = Math.max(1.5, 2.5 * z);
      ctx.strokeRect(x, y, w, h);
    } else if (o.hoverSibling) {
      ctx.strokeStyle = t.hoverSibling;
      ctx.lineWidth = Math.max(1, 1.5 * z);
      ctx.strokeRect(x, y, w, h);
    }
    // 指し手: ノードの幅に入り切らなければ (「５五銀右上不成」など) 文字を小さくして、ちょうど入り切るようにする。
    // 評価値の長さでは変えない (評価値は右端の箱を上に重ねる。手の位置・大きさは評価値に関係なく同じ)
    const label = s.label(i);
    const weight = o.group || weighted ? 700 : 400;
    // 帯は指し手の左の余白に収める (指し手の位置は、ほかのノードと同じ)
    if (weighted) {
      ctx.fillStyle = t.weighted;
      ctx.fillRect(x, y, WEIGHTED_BAR * z, h);
    }
    const size = fitFontPx(ctx, label, 13 * z, w - 7 * z, weight, FONT);
    ctx.fillStyle = t.nodeText;
    ctx.font = `${weight} ${size}px ${FONT}`;
    ctx.textBaseline = "middle";
    ctx.fillText(label, x + 4 * z, y + h / 2 + 0.5);
    if (disabled) {
      // 取り消し線: 細く半透明に (文字を隠しすぎない)
      ctx.strokeStyle = t.nodeText;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = Math.max(0.75, z);
      const lw = textWidthPx(ctx, label, size, weight, FONT);
      line(ctx, x + 3 * z, y + h / 2 + 0.5, x + 5 * z + lw, y + h / 2 + 0.5);
    }
    ctx.restore();
    // 評価値 (右端の箱。長い手の右側には重なる)
    const ev = state >= 0 && kind !== NODE_LOOP ? this.evalText(s, state) : "";
    if (ev) {
      // 箱は文字の幅を測って、左右 3 px ずつ (文字数から見積もると、桁が多いほど左が空いていた)
      const ew = textWidthPx(ctx, ev, 10 * z, 400, FONT) + 6 * z;
      ctx.font = `${10 * z}px ${FONT}`;
      // 少し透かす (長い手の隠れた所がうっすら見える。これより透かすと数字と字が重なって読みにくい)
      ctx.fillStyle = t.bg;
      ctx.globalAlpha = EVAL_BOX_ALPHA;
      ctx.fillRect(x + w - ew - 2 * z, y + 3 * z, ew, h - 6 * z);
      ctx.globalAlpha = 1;
      ctx.fillStyle = t.text;
      ctx.textAlign = "right";
      ctx.fillText(ev, x + w - 5 * z, y + h / 2 + 0.5);
      ctx.textAlign = "left";
    }
    // ノードの上の隙間の印:
    // - この定跡のほかの開始局面: 文字の色の ▼ (そこからのツリーに切り替えられる)
    // - ほかのタブの定跡にもある局面: タブの色の小さな帯。そのタブの開始局面なら帯の代わりに ▼
    if (state >= 0 && kind !== NODE_LOOP) {
      const marks: Array<{ color: string; root: boolean }> = [];
      if (s.isOtherRoot(state)) marks.push({ color: t.text, root: true });
      marks.push(...this.sharedTabs(s, state));
      marks.forEach((m, k) => {
        const mx = x + (2 + k * 9) * z;
        ctx.fillStyle = m.color;
        if (m.root) {
          ctx.beginPath();
          ctx.moveTo(mx, y - 6 * z);
          ctx.lineTo(mx + 8 * z, y - 6 * z);
          ctx.lineTo(mx + 4 * z, y);
          ctx.closePath();
          ctx.fill();
        } else ctx.fillRect(mx, y - 3 * z, 7 * z, 3 * z);
      });
    }
    if (ghost) return;
    // 右側の印
    ctx.font = `${11 * z}px ${FONT}`;
    ctx.textBaseline = "middle";
    if (kind === NODE_MERGE) {
      this.drawMergeMark(ctx, s, i, x, y, false);
    } else if (kind === NODE_LOOP) {
      ctx.fillStyle = t.textDim;
      ctx.fillText("↺", x + w + 2 * z, y + h / 2);
    } else if (layout.folded[i]) {
      let n = 0;
      for (let c = s.cursor.treeLinks.firstChild[i]; c >= 0; c = s.cursor.treeLinks.nextSibling[c]) n++;
      // 畳んだ印は地の色を付ける (文字だけだと、合流の手数の色と見分けにくいことがある)
      const text = `+${n}`;
      ctx.fillStyle = t.fold;
      ctx.fillRect(x + w + 2 * z, y + 3 * z, (textUnits(text) * 6.5 + 4) * z, h - 6 * z);
      ctx.fillStyle = t.nodeText;
      ctx.fillText(text, x + w + 4 * z, y + h / 2 + 0.5);
    } else if (kind === NODE_BODY && state >= 0) {
      const text = inlineComment(s.book.comment(state));
      if (text) {
        ctx.fillStyle = t.comment;
        ctx.font = `${12 * z}px ${FONT}`;
        const maxUnits = Math.max(4, Math.floor(((COL_W * 8 - NODE_W) * z) / (COMMENT_UNIT_PX * z)));
        ctx.fillText(truncate(text, maxUnits), x + w + 6 * z, y + h / 2);
      }
    }
  }

  /**
   * 合流スタブの右の印 (↪ と本体の手数)。front ならノードの上に重ねるので、読めるように地を敷く。
   * 地は半透明にして、下のノードの指し手も透けて見えるようにする (完全には隠さない)。
   */
  private drawMergeMark(ctx: CanvasRenderingContext2D, s: Session, i: number, x: number, y: number, front: boolean): void {
    const z = this.z;
    const w = NODE_W * z;
    const h = NODE_H * z;
    const state = s.view.state[i];
    const body = s.view.bodyNode[state];
    const text = `↪${body >= 0 ? s.layout.col[body] : ""}`;
    ctx.font = `${11 * z}px ${FONT}`;
    ctx.textBaseline = "middle";
    if (front) {
      ctx.save();
      ctx.globalAlpha = MERGE_MARK_BG_ALPHA;
      ctx.fillStyle = this.theme.bg;
      ctx.fillRect(x + w + 1 * z, y + 3 * z, (textUnits(text) * 6.5 + 3) * z, h - 6 * z);
      ctx.restore();
    }
    ctx.fillStyle = s.groupColorOf(state) ?? this.theme.textDim;
    ctx.fillText(text, x + w + 2 * z, y + h / 2);
  }

  /** ノードの子 (候補) を候補順に並べた行 (childRail.ts)。子の列が画面に無ければ null。 */
  private railOf(s: Session, b: number): RailSlot[] | null {
    const { layout } = s;
    const links = s.cursor.treeLinks;
    if (b < 0 || layout.col[b] < 0 || layout.folded[b]) return null;
    const kids: number[] = [];
    for (let c = links.firstChild[b]; c >= 0; c = links.nextSibling[c]) if (layout.col[c] >= 0) kids.push(c);
    if (kids.length < 2) return null;
    const z = this.z;
    const col = layout.col[b] + 1;
    const cx = this.sx(col);
    if (cx > this.width || cx + NODE_W * z < 0) return null;
    const list = layout.byColumn[col];
    const rowAt = (y: number) => (y - HEADER_H - this.oy) / (ROW_H * z);
    return childRail({
      kids,
      rowOf: (n) => layout.row[n],
      isVisible: (n) => this.isVisible(s, n),
      occupied: (r) => {
        const i = lowerBound(list, layout.row, r);
        return i < list.length && layout.row[list[i]] === r;
      },
      parentRow: layout.row[b],
      topRow: Math.ceil(rowAt(HEADER_H)),
      bottomRow: Math.floor(rowAt(this.height - NODE_H * z)),
    });
  }

  /** ゴーストを 1 つ描く。index は候補の番号 (0 から)。 */
  private drawGhost(ctx: CanvasRenderingContext2D, s: Session, slot: RailSlot, index: number, cx: number): void {
    const z = this.z;
    const y = this.sy(slot.row);
    this.drawNode(ctx, s, slot.node, { group: false, hoverSibling: false }, true, { x: cx, y });
    ctx.save();
    ctx.font = `${10 * z}px ${FONT}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    ctx.fillStyle = this.theme.textDim;
    ctx.fillText(String(index + 1), cx - 3 * z, y + (NODE_H * z) / 2);
    ctx.restore();
  }

  /**
   * 子のゴースト: 選択ノードの子 (候補) のうち画面外にあるものを、候補順のまま、見えている子のすぐ上・すぐ下の
   * 空いている行に出す。画面に入りきらない分は列の端に数を出す。本物のノードとは重ならない。
   */
  private drawChildGhosts(ctx: CanvasRenderingContext2D, s: Session): void {
    this.ghostBoxes = [];
    const { view, layout } = s;
    let b = s.cursor.node;
    if (view.kind[b] === NODE_MERGE || view.kind[b] === NODE_LOOP) b = view.bodyNode[view.state[b]];
    if (b < 0 || !this.isVisible(s, b)) return;
    const rail = this.railOf(s, b);
    if (!rail || !rail.some((r) => r.ghost)) return;
    const z = this.z;
    const cx = this.sx(layout.col[b] + 1);
    let above = 0;
    let below = 0;
    rail.forEach((slot, k) => {
      if (!slot.ghost) return;
      const y = this.sy(slot.row);
      if (y + NODE_H * z <= HEADER_H) above++;
      else if (y >= this.height) below++;
      else {
        this.drawGhost(ctx, s, slot, k, cx);
        this.ghostBoxes.push({ x: cx, y, w: NODE_W * z, h: NODE_H * z, node: slot.node });
      }
    });
    if (above) this.drawRailCount(ctx, cx, HEADER_H + 1, `▲${above}`);
    if (below) this.drawRailCount(ctx, cx, this.height - 15, `▼${below}`);
  }

  /** 画面に入りきらないゴーストの数 */
  private drawRailCount(ctx: CanvasRenderingContext2D, cx: number, y: number, text: string): void {
    ctx.save();
    ctx.font = `11px ${FONT}`;
    ctx.textBaseline = "middle";
    const w = textUnits(text) * 6.5 + 8;
    ctx.fillStyle = this.theme.panel;
    ctx.fillRect(cx, y, w, 14);
    ctx.strokeStyle = this.theme.textDim;
    ctx.lineWidth = 1;
    ctx.strokeRect(cx + 0.5, y + 0.5, w - 1, 13);
    ctx.fillStyle = this.theme.text;
    ctx.fillText(text, cx + 4, y + 7.5);
    ctx.restore();
  }

  // ---- ノードのドラッグ (候補の並べ替え) ------------------------------------

  /**
   * ノードを掴む。候補の並びが 2 つ以上あるノードだけ。並びはこの時点の配置で固定する
   * (スクロールしても並びが組み変わらないように)。
   */
  beginDrag(s: Session, node: number, ghostY: number | null, pointerY: number): boolean {
    const parent = s.view.parent[node];
    if (parent < 0) return false;
    const slots = this.railOf(s, parent);
    if (!slots) return false;
    const index = slots.findIndex((r) => r.node === node);
    if (index < 0 || slots.length !== s.book.moveCount(s.view.state[parent])) return false;
    const y = ghostY ?? this.sy(slots[index].row);
    this.ghostBoxes = [];
    this.hover = -1;
    this.drag = { node, index, slots, x: this.sx(s.layout.col[parent] + 1), y, grab: pointerY - y, target: index };
    return true;
  }

  private others(d: NodeDrag): RailSlot[] {
    return d.slots.filter((_, i) => i !== d.index);
  }

  /** ポインタの高さで、動かしているノードの位置と入る場所を決める。 */
  moveDrag(pointerY: number): void {
    const d = this.drag;
    if (!d) return;
    const h = NODE_H * this.z;
    d.y = Math.max(HEADER_H - h / 2, Math.min(this.height - h / 2, pointerY - d.grab));
    d.target = insertionIndex(
      this.others(d).map((r) => this.sy(r.row) + h / 2),
      d.y + h / 2,
    );
  }

  /** 画面の端の近くで、そちらの画面外にもまだ候補があるときだけスクロールする。動いたら true。 */
  edgeScroll(pointerY: number): boolean {
    const d = this.drag;
    if (!d) return false;
    const h = NODE_H * this.z;
    const rest = this.others(d);
    if (!rest.length) return false;
    const top = this.sy(rest[0].row);
    const bottom = this.sy(rest[rest.length - 1].row) + h;
    let dy = 0;
    if (pointerY < HEADER_H + EDGE_ZONE && top < HEADER_H) dy = Math.min(EDGE_SPEED, HEADER_H + 2 - top);
    else if (pointerY > this.height - EDGE_ZONE && bottom > this.height) dy = -Math.min(EDGE_SPEED, bottom - this.height + 2);
    if (!dy) return false;
    this.oy += dy;
    this.moveDrag(pointerY);
    return true;
  }

  private drawDrag(ctx: CanvasRenderingContext2D, s: Session, d: NodeDrag): void {
    const t = this.theme;
    const z = this.z;
    const w = NODE_W * z;
    const h = NODE_H * z;
    d.slots.forEach((slot, k) => {
      const y = this.sy(slot.row);
      if (k === d.index) {
        // 元の場所は薄くする
        if (!slot.ghost) {
          ctx.save();
          ctx.globalAlpha = 0.65;
          ctx.fillStyle = t.bg;
          ctx.fillRect(d.x - 1, y - 1, w + 2, h + 2);
          ctx.restore();
        }
        return;
      }
      if (slot.ghost && y + h > HEADER_H && y < this.height) this.drawGhost(ctx, s, slot, k, d.x);
    });
    // 入る場所
    const rest = this.others(d);
    if (d.target !== d.index) {
      const y = d.target === 0 ? this.sy(rest[0].row) - 3 * z : this.sy(rest[d.target - 1].row) + h + 2.5 * z;
      ctx.save();
      ctx.strokeStyle = t.accent;
      ctx.fillStyle = t.accent;
      ctx.lineWidth = Math.max(2, 2.5 * z);
      line(ctx, d.x - 4 * z, y, d.x + w + 4 * z, y);
      ctx.beginPath();
      ctx.moveTo(d.x - 9 * z, y - 4 * z);
      ctx.lineTo(d.x - 3 * z, y);
      ctx.lineTo(d.x - 9 * z, y + 4 * z);
      ctx.fill();
      ctx.restore();
    }
    // 動かしているノード
    ctx.save();
    ctx.shadowColor = "rgb(0 0 0 / 60%)";
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = t.bg;
    ctx.fillRect(d.x, d.y, w, h);
    ctx.restore();
    this.drawNode(ctx, s, d.node, { group: false, hoverSibling: false }, false, { x: d.x, y: d.y });
    ctx.strokeStyle = t.accent;
    ctx.lineWidth = Math.max(1.5, 2 * z);
    ctx.strokeRect(d.x - 1, d.y - 1, w + 2, h + 2);
  }

  /** 右クリックしたノード (またはゴースト) を薄く強調する。 */
  private drawContextTarget(ctx: CanvasRenderingContext2D, s: Session): void {
    const n = this.contextNode;
    if (n < 0 || n >= s.view.size) return;
    let x: number;
    let y: number;
    if (this.contextGhost) ({ x, y } = this.contextGhost);
    else {
      if (s.layout.col[n] < 0) return;
      x = this.sx(s.layout.col[n]);
      y = this.sy(s.layout.row[n]);
    }
    const z = this.z;
    ctx.save();
    ctx.fillStyle = this.theme.text;
    ctx.globalAlpha = 0.14;
    ctx.fillRect(x, y, NODE_W * z, NODE_H * z);
    ctx.globalAlpha = 0.75;
    ctx.strokeStyle = this.theme.text;
    ctx.lineWidth = Math.max(1, 1.5 * z);
    ctx.strokeRect(x - 1, y - 1, NODE_W * z + 2, NODE_H * z + 2);
    ctx.restore();
  }

  private drawHeader(ctx: CanvasRenderingContext2D, s: Session, c0: number, c1: number): void {
    const t = this.theme;
    ctx.fillStyle = t.panel;
    ctx.fillRect(0, 0, this.width, HEADER_H);
    const ply0 = Number(s.rootSfen.split(" ")[3] ?? 1) - 1;
    ctx.fillStyle = t.text;
    ctx.font = `12px ${FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let c = c0; c <= c1; c++) {
      const x = this.sx(c) + (NODE_W * this.z) / 2;
      ctx.fillText(c === 0 ? `(${ply0})` : String(ply0 + c), x, HEADER_H / 2);
    }
    ctx.textAlign = "left";
  }

  refreshTheme(): void {
    this.theme = readTheme();
    // Web フォントを読み終えたら、文字の幅を測り直す
    clearTextWidths();
  }
}

function line(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number): void {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

function lowerBound(list: Int32Array, row: Int32Array, r: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (row[list[mid]] < r) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function truncate(text: string, units: number): string {
  let w = 0;
  let out = "";
  for (const ch of text) {
    const u = textUnits(ch);
    if (w + u > units) return out + "…";
    w += u;
    out += ch;
  }
  return out;
}
