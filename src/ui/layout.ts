// 画面の区切りの位置 (この端末に覚える。定跡のデータではない)。null は既定の配置。

import { reactive, ref, watch } from "vue";

const KEY = "kiricanvas.layout";

export interface PaneLayout {
  /** 左 (盤と棋譜) の幅 */
  left: number | null;
  /** 右 (定跡パネル) の幅 */
  right: number | null;
  rightMinimized: boolean;
  /** 下 (前例・候補手) の高さ */
  bottom: number | null;
  bottomMinimized: boolean;
  /** 検討欄 (浮かせて出す) の位置と大きさ (main の左上からの px。null は既定) */
  engineFloat: { x: number; y: number; w: number; h: number } | null;
}

const DEFAULTS: PaneLayout = {
  left: null,
  right: null,
  // 定跡パネルは、既定では閉じておく (2026-11-29。帯か B で開く。開け閉めはこの端末に覚える)
  rightMinimized: true,
  bottom: null,
  bottomMinimized: false,
  engineFloat: null,
};

function load(): PaneLayout {
  try {
    return { ...DEFAULTS, ...(JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "null") as Partial<PaneLayout> | null) };
  } catch {
    return { ...DEFAULTS };
  }
}

export const paneLayout = reactive<PaneLayout>(load());

watch(paneLayout, (v) => {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(v));
  } catch {
    // 覚えられなくても、開いている間は効く
  }
});

export function resetLayout(): void {
  Object.assign(paneLayout, DEFAULTS);
}

/** 幅の狭い窓 (縦に積む配置。App.vue が窓の幅から決める)。区切りが無いので最小化は効かず、下段も定跡パネルもいつも出ている */
export const narrowLayout = ref(false);

/** 下段 (前例・候補手の表) を最小化していて、見えていないか (縦に積む配置では、最小化していても出ている) */
export function bottomHidden(): boolean {
  return paneLayout.bottomMinimized && !narrowLayout.value;
}

export const MIN_LEFT = 320;
export const MIN_TREE = 200;
/** 右の幅をここより狭くしたら最小化する */
export const RIGHT_SNAP = 120;
/** 下の高さをここより低くしたら最小化する */
export const BOTTOM_SNAP = 70;
export const RIGHT_DEFAULT = 300;

/** 左の幅 (ツリーの幅を残す) */
export const clampLeft = (px: number, mainWidth: number, rightWidth: number): number =>
  Math.round(Math.max(MIN_LEFT, Math.min(px, mainWidth - rightWidth - MIN_TREE - 10)));

/** 右の幅。最小化するなら null */
export const clampRight = (px: number, mainWidth: number, leftWidth: number): number | null =>
  px < RIGHT_SNAP ? null : Math.round(Math.min(px, mainWidth - leftWidth - MIN_TREE - 10));

/** 下の高さ。最小化するなら null */
export const clampBottom = (px: number, mainHeight: number): number | null =>
  px < BOTTOM_SNAP ? null : Math.round(Math.min(px, mainHeight - 120));

/** 浮かせた欄をドラッグで端からはみ出させても残す、掴める所の幅と高さ */
export const FLOAT_GRAB_W = 120;
export const FLOAT_GRAB_H = 40;

/**
 * 浮かせた欄 (rect) の位置を入れ物 (size) の中に寄せる。大きさは変えない。
 * whole なら全体が見えるように (入れ物より大きければ左上をそろえる)、でなければ掴める所を残すだけ。
 */
export function placeInside(
  rect: { x: number; y: number; w: number; h: number },
  size: { w: number; h: number },
  whole: boolean,
): { x: number; y: number } {
  const maxX = whole ? size.w - rect.w : size.w - FLOAT_GRAB_W;
  const maxY = whole ? size.h - rect.h : size.h - FLOAT_GRAB_H;
  return { x: Math.round(Math.max(0, Math.min(rect.x, maxX))), y: Math.round(Math.max(0, Math.min(rect.y, maxY))) };
}
