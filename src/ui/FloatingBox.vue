<script setup lang="ts">
// 浮かせたパネル。`data-drag` を付けた所 (見出しの帯など) のどこを掴んでも動かせ、左右の端・下端・下の両角の取っ手で大きさを変える
// (WebView によって CSS の resize が効かないことがあるので自前で)。位置と大きさはこの端末に覚え、
// 「レイアウトリセット」で既定 (ツリーの左上あたり、既定の大きさ) に戻る。
// 窓の大きさが変わって入れ物からはみ出したら、中へ寄せる (見失わないように。fitInside)。
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { FLOAT_GRAB_H, FLOAT_GRAB_W, paneLayout, placeInside } from "./layout";

const props = defineProps<{ defaultWidth: number; defaultHeight: number }>();
const box = ref<HTMLElement>();
const MIN_W = 360;
const MIN_H = 120;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 入れ物 (main) の見えている所の大きさと、画面の中の位置 (既定の位置と、はみ出さない範囲を決める) */
const parentSize = ref({ w: 1200, h: 700 });
const parentAt = ref({ left: 0, top: 0 });

function measureParent(): void {
  const p = box.value?.parentElement?.getBoundingClientRect();
  if (p && p.width && p.height) {
    parentSize.value = { w: p.width, h: p.height };
    parentAt.value = { left: p.left, top: p.top };
  }
}

/** 既定: ツリーの上 (左の盤を隠さない所) */
const defaultRect = computed<Rect>(() => {
  const { w: pw, h: ph } = parentSize.value;
  const w = Math.min(props.defaultWidth, Math.max(MIN_W, pw - 48));
  const h = Math.min(props.defaultHeight, Math.max(MIN_H, ph - 80));
  return { x: Math.max(16, Math.min(Math.round(pw * 0.34), pw - w - 16)), y: 40, w, h };
});

const rect = computed<Rect>(() => paneLayout.engineFloat ?? defaultRect.value);

type Mode = "move" | "l" | "r" | "b" | "br" | "bl";
let op: { mode: Mode; x: number; y: number; start: Rect } | null = null;

function begin(e: PointerEvent, mode: Mode): void {
  op = { mode, x: e.clientX, y: e.clientY, start: { ...rect.value } };
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  e.preventDefault();
  e.stopPropagation();
}

function onDown(e: PointerEvent): void {
  const target = e.target as HTMLElement;
  if (e.button !== 0 || !target.closest("[data-drag]") || target.closest("button, select, input, a, textarea, summary, details")) return;
  begin(e, "move");
}

function onMove(e: PointerEvent): void {
  if (!op) return;
  measureParent();
  const { w: pw, h: ph } = parentSize.value;
  const dx = e.clientX - op.x;
  const dy = e.clientY - op.y;
  const s = op.start;
  if (op.mode === "move") {
    paneLayout.engineFloat = { ...s, x: Math.round(Math.max(0, Math.min(s.x + dx, pw - FLOAT_GRAB_W))), y: Math.round(Math.max(0, Math.min(s.y + dy, ph - FLOAT_GRAB_H))) };
    return;
  }
  const h = op.mode === "r" || op.mode === "l" ? s.h : Math.round(Math.max(MIN_H, Math.min(s.h + dy, ph - s.y)));
  if (op.mode === "l" || op.mode === "bl") {
    // 左端: 右端を動かさずに幅を変える
    const w = Math.round(Math.max(MIN_W, Math.min(s.w - dx, s.x + s.w)));
    paneLayout.engineFloat = { ...s, x: s.x + s.w - w, w, h };
    return;
  }
  const w = op.mode === "b" ? s.w : Math.round(Math.max(MIN_W, Math.min(s.w + dx, pw - s.x)));
  paneLayout.engineFloat = { ...s, w, h };
}

function onUp(): void {
  op = null;
}

let observer: ResizeObserver | null = null;
let shown = false;
onMounted(() => {
  measureParent();
  const parent = box.value?.parentElement;
  if (!parent) return;
  // 窓の大きさを変えたとき (入れ物の大きさが変わったとき)。最初の 1 回は出したとき
  observer = new ResizeObserver(() => {
    const before = parentSize.value;
    measureParent();
    fitInside(before, !shown);
    shown = true;
  });
  observer.observe(parent);
});
onBeforeUnmount(() => observer?.disconnect());

/**
 * 入れ物 (大きさ size) からはみ出した箱を中へ寄せる。大きさは変えない (窓を戻したときに元の大きさで出る)。
 * 全体が見えていた箱 (before の大きさで収まっていた) と、出したとき (whole) は全体が見えるように寄せる。
 * ドラッグで端からはみ出させて置いていた箱は、掴める所が残るように寄せるだけ (ドラッグと同じ)。
 */
function fitInside(before: { w: number; h: number }, whole: boolean): void {
  const s = paneLayout.engineFloat;
  if (!s) return; // 既定の位置は入れ物の大きさから決まる
  const next = placeInside(s, parentSize.value, whole || (s.x + s.w <= before.w && s.y + s.h <= before.h));
  if (next.x !== s.x || next.y !== s.y) paneLayout.engineFloat = { ...s, ...next };
}
</script>

<template>
  <div
    ref="box"
    class="float"
    :style="{
      left: `${parentAt.left + rect.x}px`,
      top: `${parentAt.top + rect.y}px`,
      width: `${rect.w}px`,
      height: `${rect.h}px`,
      maxWidth: `${parentSize.w}px`,
      maxHeight: `${parentSize.h}px`,
    }"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
  >
    <div class="body"><slot /></div>
    <div class="handle l" title="幅を変える" @pointerdown="begin($event, 'l')" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp" />
    <div class="handle r" title="幅を変える" @pointerdown="begin($event, 'r')" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp" />
    <div class="handle bl" title="大きさを変える" @pointerdown="begin($event, 'bl')" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp" />
    <div class="handle b" title="高さを変える" @pointerdown="begin($event, 'b')" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp" />
    <div class="handle br" title="大きさを変える" @pointerdown="begin($event, 'br')" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp" />
  </div>
</template>

<style scoped>
/* 画面に固定する (狭い窓で縦に積んだときは入れ物がスクロールするので、一緒に流れて見失わないように) */
.float {
  position: fixed;
  z-index: 20;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 6px 24px rgb(0 0 0 / 50%);
  overflow: hidden;
  touch-action: none;
}
.body {
  position: absolute;
  inset: 0;
}
.handle {
  position: absolute;
  z-index: 2;
  touch-action: none;
}
.handle.l,
.handle.r {
  top: 0;
  bottom: 12px;
  width: 6px;
  cursor: ew-resize;
}
.handle.l {
  left: 0;
}
.handle.r {
  right: 0;
}
.handle.b {
  left: 12px;
  right: 12px;
  bottom: 0;
  height: 6px;
  cursor: ns-resize;
}
.handle.bl {
  left: 0;
  bottom: 0;
  width: 14px;
  height: 14px;
  cursor: nesw-resize;
}
.handle.br {
  right: 0;
  bottom: 0;
  width: 14px;
  height: 14px;
  cursor: nwse-resize;
  background: linear-gradient(135deg, transparent 50%, var(--border) 50%, var(--border) 60%, transparent 60%, transparent 75%, var(--border) 75%, var(--border) 85%, transparent 85%);
}
.handle:hover {
  background-color: color-mix(in srgb, var(--accent) 30%, transparent);
}
</style>
