<script setup lang="ts">
// 開いている定跡のタブ。左の色は、ツリーで「ほかのタブにもある局面」の印と同じ色。
// 長い名前は TAB_NAME_MAX 文字で切り、全体はホバーで出す。ドラッグで並べ替える。
import { computed, ref, shallowRef } from "vue";
import { askConfirm } from "./confirm";
import { type Session, session, ui } from "./session";
import { closeTab, moveTab, selectTab, tabColor, tabs } from "./tabs";

/** タブに出す名前の文字数 (超えたら切って … を付ける) */
const TAB_NAME_MAX = 16;

function shortName(name: string): string {
  const chars = Array.from(name);
  return chars.length > TAB_NAME_MAX ? `${chars.slice(0, TAB_NAME_MAX - 1).join("")}…` : name;
}

const items = computed(() => {
  void ui.revision;
  return tabs.value.map((s) => ({ s, name: s.name, short: shortName(s.name), modified: s.modified, color: tabColor(s), active: s === session.value }));
});

async function close(s: Session): Promise<void> {
  if (s.modified && !(await askConfirm(`${s.name} の保存していない変更を破棄して閉じますか？`, "破棄"))) return;
  closeTab(s);
}

// ---- ドラッグで並べ替え ----
// 掴んだタブはポインタについて動き、ほかのタブは空いた所へ滑って詰める (離すまで並びは変えない)。離したら並びを確定する。
const bar = ref<HTMLElement>();
interface TabDrag {
  s: Session;
  from: number;
  startX: number;
  dx: number;
  /** 掴んだタブの幅 (+ 間隔): ほかのタブがずれる量 */
  shift: number;
  /** 掴み始めたときの、ほかのタブの中心 (並びの順) */
  centers: number[];
  /** 掴んだタブの中心 */
  center: number;
  /** 動かせる範囲 (掴んだタブの左端の移動量) */
  minDx: number;
  maxDx: number;
  target: number;
}
// 定跡 (Session) をリアクティブにしないよう shallowRef。動くたびに新しいオブジェクトに差し替えて描き直す
const drag = shallowRef<TabDrag | null>(null);
let press: { s: Session; x: number } | null = null;
/** 確定した直後は、ずらしを戻すのを動きで見せない */
const settling = ref(false);

function onDown(e: PointerEvent, s: Session): void {
  if (e.button !== 0 || (e.target as Element).closest(".close")) return;
  press = { s, x: e.clientX };
  (e.currentTarget as Element).setPointerCapture(e.pointerId);
}

function startDrag(s: Session, x: number): TabDrag | null {
  const els = Array.from(bar.value?.querySelectorAll<HTMLElement>(".tab") ?? []);
  const from = tabs.value.indexOf(s);
  if (from < 0 || els.length !== tabs.value.length) return null;
  const rects = els.map((el) => el.getBoundingClientRect());
  const me = rects[from];
  const gap = els.length > 1 ? Math.max(0, (from + 1 < rects.length ? rects[from + 1].left - me.right : me.left - rects[from - 1].right)) : 0;
  const centers = rects.filter((_, i) => i !== from).map((r) => r.left + r.width / 2);
  return {
    s,
    from,
    startX: x,
    dx: 0,
    shift: me.width + gap,
    centers,
    center: me.left + me.width / 2,
    minDx: rects[0].left - me.left,
    maxDx: rects[rects.length - 1].right - me.right,
    target: from,
  };
}

function onMove(e: PointerEvent): void {
  if (!press) return;
  if (!drag.value) {
    if (Math.abs(e.clientX - press.x) <= 5) return;
    drag.value = startDrag(press.s, press.x);
    if (!drag.value) return;
  }
  const d = drag.value;
  const dx = Math.max(d.minDx, Math.min(d.maxDx, e.clientX - d.startX));
  // 入る場所: 掴んだタブの中心より左にある、ほかのタブの数
  const c = d.center + dx;
  let t = 0;
  while (t < d.centers.length && d.centers[t] < c) t++;
  drag.value = { ...d, dx, target: t };
}

/** 並びの i 番目のタブの横のずらし */
function offsetOf(i: number): number {
  const d = drag.value;
  if (!d) return 0;
  if (i === d.from) return d.dx;
  if (d.from < d.target && i > d.from && i <= d.target) return -d.shift;
  if (d.target < d.from && i >= d.target && i < d.from) return d.shift;
  return 0;
}

/** 離したら、そのタブを選ぶ (ドラッグしたタブも選ぶ。ポインタを捕まえているのでボタンのクリックは来ないことがある) */
function onUp(): void {
  const d = drag.value;
  if (d && d.target !== d.from) {
    settling.value = true;
    moveTab(d.s, d.target);
    requestAnimationFrame(() => requestAnimationFrame(() => (settling.value = false)));
  }
  if (press) selectTab(press.s);
  press = null;
  drag.value = null;
}

function onCancel(): void {
  press = null;
  drag.value = null;
}
</script>

<template>
  <nav ref="bar" class="tabs" :class="{ sorting: !!drag, settling }" aria-label="開いている定跡">
    <div
      v-for="(t, i) in items"
      :key="t.name + t.color"
      class="tab"
      :class="{ active: t.active, dragging: drag?.s === t.s }"
      :style="drag ? { transform: `translateX(${offsetOf(i)}px)` } : undefined"
      :title="t.name"
      @pointerdown="onDown($event, t.s)"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onCancel"
    >
      <button class="pick" @click="selectTab(t.s)">
        <span class="mark" :style="{ background: t.color }" />
        <span class="name">{{ t.short }}</span>
        <span v-if="t.modified" class="mod" title="未保存">●</span>
      </button>
      <button class="close" :aria-label="`${t.name} を閉じる`" title="閉じる" @click="close(t.s)">×</button>
    </div>
  </nav>
</template>

<style scoped>
.tabs {
  display: flex;
  gap: 2px;
  padding: 2px 6px 0;
  overflow-x: auto;
  overscroll-behavior: contain;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  scrollbar-width: thin;
}
.tab {
  position: relative;
  display: flex;
  align-items: center;
  flex: none;
  max-width: 240px;
  border: 1px solid var(--border);
  border-bottom: none;
  border-radius: 4px 4px 0 0;
  background: var(--panel-2);
}
.tab.active {
  background: var(--bg);
}
/* 選んでいるタブの印: ボタンのホバーの地に隠れないよう、いちばん上に重ねる (タブの幅いっぱい、× の上も切れない) */
.tab.active::before {
  content: "";
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--accent);
  pointer-events: none;
  z-index: 1;
}
/* 並べ替え中: ほかのタブは滑って詰める。掴んだタブはポインタにそのままついて、ほかより手前 */
.tabs.sorting .tab {
  transition: transform 0.15s ease;
}
.tabs.sorting .tab.dragging {
  z-index: 2;
  transition: none;
  cursor: grabbing;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
}
.tabs.settling .tab {
  transition: none;
}
button {
  border: none;
  background: none;
}
.pick {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  padding: 2px 4px 2px 6px;
  font-size: 12px;
}
.mark {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 1px;
}
.name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mod {
  flex: none;
  font-size: 9px;
  color: var(--warn);
}
.close {
  padding: 0 5px;
  color: var(--text-dim);
}
</style>
