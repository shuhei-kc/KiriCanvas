<script setup lang="ts">
// 画面の区切り。ドラッグで動かす。最小化しているパネルの区切りは、それと分かる帯になり、押すと戻す。
const props = defineProps<{ axis: "x" | "y"; minimized?: boolean; label?: string }>();
const emit = defineEmits<{ start: []; move: [x: number, y: number]; restore: [] }>();

let press: { x: number; y: number; moved: boolean } | null = null;

function onDown(e: PointerEvent): void {
  if (e.button !== 0) return;
  (e.target as HTMLElement).setPointerCapture(e.pointerId);
  press = { x: e.clientX, y: e.clientY, moved: false };
  e.preventDefault();
}

function onMove(e: PointerEvent): void {
  if (!press) return;
  if (e.buttons === 0) {
    press = null;
    return;
  }
  if (!press.moved && Math.abs(e.clientX - press.x) + Math.abs(e.clientY - press.y) < 3) return;
  if (!press.moved) emit("start");
  press.moved = true;
  emit("move", e.clientX, e.clientY);
}

function onUp(): void {
  if (press && !press.moved && props.minimized) emit("restore");
  press = null;
}
</script>

<template>
  <div
    class="splitter"
    :class="[axis, { minimized }]"
    role="separator"
    :aria-orientation="axis === 'x' ? 'vertical' : 'horizontal'"
    :title="minimized ? `${label} を最小化しています (押すと戻す)` : 'ドラッグで大きさを変える'"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="press = null"
  >
    <span v-if="minimized" class="label">{{ label }}</span>
  </div>
</template>

<style scoped>
.splitter {
  position: relative;
  background: var(--border);
  touch-action: none;
  user-select: none;
  z-index: 1;
}
/* 細い線でも掴みやすいように、当たりを少し広げる */
.splitter::after {
  content: "";
  position: absolute;
}
.splitter.x::after {
  inset: 0 -3px;
}
.splitter.y::after {
  inset: -3px 0;
}
.splitter:hover {
  background: var(--accent);
}
.x {
  cursor: col-resize;
}
.y {
  cursor: row-resize;
}
.minimized {
  background: var(--panel-3);
  color: var(--text);
  font-size: 11px;
  cursor: pointer;
}
.minimized:hover {
  background: color-mix(in srgb, var(--accent) 35%, var(--panel-3));
}
.label {
  position: absolute;
  inset: 0;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
}
.minimized.x .label {
  writing-mode: vertical-rl;
  letter-spacing: 1px;
}
</style>
