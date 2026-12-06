// 盤の候補手の矢印: どの手に出すかと、重なったときのずらし方 (画面から切り離してテストする)。

import { type CandidateOrder, type CandidateRow } from "./referenceRows";

/** 評価値優先: 最善からこの値以内の手に矢印を出す */
export const ARROW_SCORE_MARGIN = 0;
/** 前例数優先: 選択率がこの % 以上の手に矢印を出す */
export const ARROW_MIN_RATE = 10;

/**
 * 矢印を出す手を、優先する順に返す。候補手の表の並べ方に合わせる (混ぜない):
 * 評価値優先なら評価値だけ、前例数優先なら前例の選択率だけで決める。
 */
export function arrowMoves(rows: readonly CandidateRow[], order: CandidateOrder): string[] {
  if (order === "engine") {
    // エンジン順: エンジンの値 (指す側から見た値) だけで、最善から ARROW_SCORE_MARGIN 以内の手
    const scored = rows.filter((r) => r.engine !== null);
    if (!scored.length) return [];
    const best = Math.max(...scored.map((r) => r.engine!.sort));
    return scored
      .filter((r) => r.engine!.sort >= best - ARROW_SCORE_MARGIN)
      .sort((a, b) => b.engine!.sort - a.engine!.sort || (b.count ?? 0) - (a.count ?? 0))
      .map((r) => r.usi);
  }
  if (order === "score") {
    const scored = rows.filter((r) => r.sortScore !== null);
    if (!scored.length) return [];
    const best = Math.max(...scored.map((r) => r.sortScore!));
    return scored
      .filter((r) => r.sortScore! >= best - ARROW_SCORE_MARGIN)
      .sort((a, b) => b.sortScore! - a.sortScore! || (b.count ?? 0) - (a.count ?? 0))
      .map((r) => r.usi);
  }
  return rows
    .filter((r) => (r.rate ?? 0) >= ARROW_MIN_RATE)
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
    .map((r) => r.usi);
}

export interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const EPS = 1e-6;

/** 2 本が同じ直線の上で重なるか (端で接するだけなら重ならない)。向きは問わない。 */
export function overlapping(a: Segment, b: Segment): boolean {
  const dx = a.x2 - a.x1;
  const dy = a.y2 - a.y1;
  const len = Math.hypot(dx, dy);
  if (len < EPS) return false;
  const ux = dx / len;
  const uy = dy / len;
  const off = (x: number, y: number) => Math.abs((x - a.x1) * uy - (y - a.y1) * ux);
  if (off(b.x1, b.y1) > EPS * len + 1e-3 || off(b.x2, b.y2) > EPS * len + 1e-3) return false;
  const along = (x: number, y: number) => (x - a.x1) * ux + (y - a.y1) * uy;
  const s = along(b.x1, b.y1);
  const t = along(b.x2, b.y2);
  return Math.min(Math.max(s, t), len) - Math.max(Math.min(s, t), 0) > 1e-3;
}

/**
 * 重なる矢印のずらし量 (0 = ずらさない、±1, ±2 … = 矢印と直角な方向へ何段)。
 * 優先する順に並べて渡すと、優先度の高いものほど線の上に残る: 2 番目は片側、3 番目は逆側、4 番目は片側のさらに外。
 */
export function arrowSlots(segments: readonly Segment[]): number[] {
  const slots: number[] = [];
  segments.forEach((seg, i) => {
    for (let k = 0; ; k++) {
      const slot = k === 0 ? 0 : k % 2 === 1 ? (k + 1) / 2 : -k / 2;
      let free = true;
      for (let j = 0; j < i && free; j++) if (slots[j] === slot && overlapping(segments[j], seg)) free = false;
      if (free) {
        slots.push(slot);
        return;
      }
    }
  });
  return slots;
}

/**
 * ずらす向きの単位ベクトル。線の向きによらず同じ側になるようにそろえる
 * (同じ線の上を逆向きに通る矢印が、同じ段で同じ側へ寄るように)。
 */
export function arrowNormal(seg: Segment): [number, number] {
  let nx = -(seg.y2 - seg.y1);
  let ny = seg.x2 - seg.x1;
  const len = Math.hypot(nx, ny) || 1;
  if (nx < -EPS || (Math.abs(nx) <= EPS && ny < 0)) {
    nx = -nx;
    ny = -ny;
  }
  return [nx / len + 0, ny / len + 0];
}
