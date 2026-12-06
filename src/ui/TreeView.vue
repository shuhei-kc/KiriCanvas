<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NODE_BODY } from "../core/book/unfold";
import { watchPixelRatio } from "./pixelRatio";
import { COL_W, type Session, saveTreeMap, session, ui } from "./session";
import { sharedTabMarks } from "./tabs";
import { MIN_BOX, type MapBox, type MapGeometry, TreeMinimap, mapBox, mapGeometry, mapToTree } from "./treeMinimap";
import { HEADER_H, MAX_ZOOM, MIN_ZOOM, NODE_H, NODE_W, ROW_H, TreeRenderer } from "./treeRenderer";

const emit = defineEmits<{ context: [node: number, x: number, y: number] }>();
const wrap = ref<HTMLDivElement>();
const canvas = ref<HTMLCanvasElement>();
/** 選択ノードが画面外にあるか (「選択ノードへ」ボタンを出す) */
const offscreen = ref(false);
let renderer: TreeRenderer | null = null;
let frame = 0;
let observer: ResizeObserver | null = null;
let stopPixelRatio: (() => void) | null = null;

// ---- 全体図 (ツリーの右下に浮かせる。出す・隠すはツールバーの「表示」。既定は出さない。この端末に覚える) ----
// 箱の形はツリーの形に合わせる (縦長なら細く高く、横長なら低く広く)。大きさは本体の幅の 1/3・高さの 2/3 まで。
// ドラッグで視点を動かす (押した所を真ん中に出し、動かす間は付いていく。離すと決まり、Esc で元に戻す)。ホバーでは動かさない。
/** 箱の置き場所: 右端から、下端から (「選択ノードへ」ボタンの上) */
const MAP_RIGHT = 12;
const MAP_BOTTOM = 46;
const MAP_BORDER = 1;
const MAP_CELL = { colW: COL_W, rowH: ROW_H, nodeW: NODE_W, nodeH: NODE_H };
const mapOn = computed(() => ui.treeMap);
const mapCanvas = ref<HTMLCanvasElement>();
let minimap: TreeMinimap | null = null;
/** いまの箱 (ツリーの形と本体の大きさで決まる) */
let mapBoxNow: MapBox | null = null;
const mapSize = ref({ w: 0, h: 0 });
/** 最後に描いた全体図の縮め方 (ポインタの位置をツリーの位置に直すのに使う) */
let mapGeo: MapGeometry | null = null;
/** ポインタが全体図の上にある間・ドラッグの間は出す範囲を止める (null = 本体の視点に付いていく) */
let mapOrigin: { left: number; top: number } | null = null;
let mapHover = false;
/** ドラッグ中: 押す前の視点 (Esc で戻す) */
let mapDrag: { pointerId: number; ox: number; oy: number } | null = null;
const layoutIds = new WeakMap<object, number>();
let nextLayoutId = 1;

// ツールバーで出す・隠す: ドラッグの途中ならそこで決めて、この端末に覚える
watch(
  () => ui.treeMap,
  (on) => {
    endMapDrag(false);
    saveTreeMap(on);
    redraw();
  },
);

/** ツリー全体の大きさ (倍率 1 の px) */
function treeSize(s: Session): { w: number; h: number } {
  return { w: Math.max(0, s.layout.columns - 1) * COL_W + NODE_W, h: s.layout.rows * ROW_H };
}

/** 箱の大きさを決め、本体に「隠れている所」を知らせる (視点を動かす前に) */
function layoutMap(s: Session): void {
  if (!renderer) return;
  if (!mapOn.value) {
    renderer.occluded = null;
    mapBoxNow = null;
    return;
  }
  const t = treeSize(s);
  const maxW = Math.floor(renderer.width / 3);
  const maxH = Math.max(MIN_BOX, Math.floor(Math.min((renderer.height * 2) / 3, renderer.height - MAP_BOTTOM - HEADER_H - 8)));
  const box = (mapBoxNow = mapBox(t.w, t.h, maxW, maxH, ROW_H));
  if (mapSize.value.w !== box.width || mapSize.value.h !== box.height) mapSize.value = { w: box.width, h: box.height };
  if (minimap && (minimap.width !== box.width || minimap.height !== box.height)) minimap.resize(box.width, box.height);
  const w = box.width + MAP_BORDER * 2;
  const h = box.height + MAP_BORDER * 2;
  renderer.occluded = { x: renderer.width - MAP_RIGHT - w, y: renderer.height - MAP_BOTTOM - h, w, h };
}

function drawMap(s: Session): void {
  if (!renderer || !minimap || !mapOn.value || !mapBoxNow) return;
  const z = renderer.z;
  const x0 = -renderer.ox / z;
  const y0 = -renderer.oy / z;
  const x1 = x0 + renderer.width / z;
  const y1 = y0 + (renderer.height - HEADER_H) / z;
  const { layout } = s;
  let id = layoutIds.get(layout);
  if (!id) layoutIds.set(layout, (id = nextLayoutId++));
  const t = treeSize(s);
  mapGeo = mapGeometry(t.w, t.h, mapBoxNow, { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, mapOrigin ?? undefined);
  minimap.draw(layout, id, mapGeo, MAP_CELL, { x0, x1, y0, y1 });
}

/** 全体図の (x, y) の場所を本体の真ん中に出す */
function mapCenterAt(x: number, y: number): void {
  if (!renderer || !mapGeo) return;
  const t = treeSize(session.value);
  const p = mapToTree(mapGeo, x, y, t.w, t.h);
  renderer.ox = renderer.width / 2 - p.x * renderer.z;
  renderer.oy = (renderer.height - HEADER_H) / 2 - p.y * renderer.z;
  redraw();
}

function freezeMap(): void {
  if (!mapOrigin && mapGeo) mapOrigin = { left: mapGeo.left, top: mapGeo.top };
}

/** ドラッグを終える。cancel なら押す前の視点に戻す */
function endMapDrag(cancel: boolean): void {
  if (!mapDrag) return;
  if (cancel && renderer) {
    renderer.ox = mapDrag.ox;
    renderer.oy = mapDrag.oy;
  }
  try {
    mapCanvas.value?.releasePointerCapture(mapDrag.pointerId);
  } catch {
    // もう離れている
  }
  mapDrag = null;
  window.removeEventListener("keydown", onMapKey, true);
  if (!mapHover) mapOrigin = null;
  redraw();
}

function onMapKey(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  e.preventDefault();
  e.stopPropagation();
  endMapDrag(true);
}

function mapLocal(e: PointerEvent | WheelEvent): { x: number; y: number } {
  const r = mapCanvas.value!.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

function onMapEnter(): void {
  mapHover = true;
  freezeMap();
}

function onMapLeave(): void {
  mapHover = false;
  // ドラッグ中は止めたまま (離したときに外なら戻す)
  if (!mapDrag) {
    mapOrigin = null;
    redraw();
  }
}

function onMapDown(e: PointerEvent): void {
  if (e.button !== 0 || !renderer) return;
  e.preventDefault();
  freezeMap();
  mapDrag = { pointerId: e.pointerId, ox: renderer.ox, oy: renderer.oy };
  mapCanvas.value?.setPointerCapture(e.pointerId);
  window.addEventListener("keydown", onMapKey, true);
  const p = mapLocal(e);
  mapCenterAt(p.x, p.y);
}

function onMapMove(e: PointerEvent): void {
  if (!mapDrag || e.pointerId !== mapDrag.pointerId) return;
  const p = mapLocal(e);
  mapCenterAt(p.x, p.y);
}

function onMapUp(e: PointerEvent): void {
  if (!mapDrag || e.pointerId !== mapDrag.pointerId) return;
  endMapDrag(false);
}

/** ホイール: 大きいツリーで、全体図に出す範囲を上下 (Shift で左右) に動かす */
function onMapWheel(e: WheelEvent): void {
  e.preventDefault();
  if (!mapGeo || (!mapGeo.windowedX && !mapGeo.windowedY)) return;
  const d = (e.deltaMode === 1 ? 16 : 1) / mapGeo.scale;
  const o = mapOrigin ?? { left: mapGeo.left, top: mapGeo.top };
  mapOrigin = e.shiftKey ? { left: o.left + (e.deltaY || e.deltaX) * d, top: o.top } : { left: o.left + e.deltaX * d, top: o.top + e.deltaY * d };
  redraw();
}

function paint(): void {
  if (!renderer) return;
  const s = session.value;
  layoutMap(s);
  // 操作ごとの視点の動かし方 (session.follow) を、描く直前に適用する
  if (s.follow) {
    // 定跡に無い局面にいる間は何も選んでいないので、視点も動かさない
    if (!s.outsideBook) renderer.applyFollow(s, s.follow);
    s.follow = null;
  }
  if (renderer.drag && !dragStillValid()) cancelNodeDrag();
  renderer.draw(s);
  drawMap(s);
  offscreen.value = !s.outsideBook && !renderer.selectedVisible(s);
}

function redraw(): void {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    paint();
  });
}

/** 選択ノードを中央へ (「選択ノードへ」ボタン)。 */
function reveal(): void {
  if (!renderer) return;
  renderer.center(session.value, session.value.cursor.node);
  redraw();
}

/** Space: 選択ノードが画面から外れているときだけ中央へ (見えているなら動かさない) */
function revealIfOffscreen(): void {
  if (offscreen.value) reveal();
}

function zoom(factor: number): void {
  renderer?.zoomAt(factor);
  redraw();
}

/** 右クリックメニューを閉じたとき */
function clearContext(): void {
  if (!renderer) return;
  renderer.contextNode = -1;
  renderer.contextGhost = null;
  redraw();
}

/** いまの視点 (動作確認用) */
function viewport(): { ox: number; oy: number; z: number } | null {
  return renderer ? { ox: renderer.ox, oy: renderer.oy, z: renderer.z } : null;
}

defineExpose({ reveal, revealIfOffscreen, zoom, redraw, clearContext, viewport });

/** 空いている所のドラッグ = 視点を動かす */
let drag: { x: number; y: number; ox: number; oy: number; moved: boolean } | null = null;

/**
 * ノードの上から始めたドラッグ = 候補の並べ替え。ノードは縦にだけ動く。
 * 候補が 1 つだけのノードとルートは並べ替えられないので、視点のドラッグになる。
 */
let press: { node: number; ghostY: number | null; x: number; y: number; pointerId: number } | null = null;
/** 掴んでいる間の定跡 (編集で配置が変わったらやめる) */
let held: { session: Session; layout: unknown; lastY: number } | null = null;
/** 横に逸れて無効にした (ボタンを離すまで何もしない) */
let abandoned = false;
let edgeFrame = 0;

function dragStillValid(): boolean {
  return !!held && held.session === session.value && held.layout === session.value.layout;
}

function cancelNodeDrag(): void {
  if (renderer) renderer.drag = null;
  held = null;
  cancelAnimationFrame(edgeFrame);
  edgeFrame = 0;
  window.removeEventListener("keydown", onDragKey, true);
  window.removeEventListener("pointerup", onWindowPointerUp, true);
}

/** 掴んでいるノードを離した: 入る場所へ並べ替える (動かしたノードは置いた画面の高さに保つ) */
function dropNode(): void {
  const d = renderer?.drag;
  if (!d) return;
  cancelNodeDrag();
  drag = null;
  press = null;
  if (d.target !== d.index) session.value.reorderNodeTo(d.node, d.target, d.y);
  redraw();
}

/**
 * ツリーの外で離しても置く。ポインタの捕捉が外れて (環境による) ツリーに離した知らせが来ないと、
 * 掴んだまま止まり、次に戻ってきたときに取りやめになっていた (離したのに戻される)。
 */
function onWindowPointerUp(): void {
  dropNode();
}

function onDragKey(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  e.preventDefault();
  e.stopPropagation();
  cancelNodeDrag();
  abandoned = true;
  redraw();
}

/** 掴んでいる間、画面の端でスクロールを続ける */
function edgeTick(): void {
  if (!renderer?.drag || !held) return;
  if (renderer.edgeScroll(held.lastY)) redraw();
  edgeFrame = requestAnimationFrame(edgeTick);
}

/** 横に逸れたと見なす距離 */
function strayLimit(): number {
  return Math.max(120, NODE_W * 1.5 * (renderer?.z ?? 1));
}

function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0 || !renderer) return;
  canvas.value!.setPointerCapture(e.pointerId);
  abandoned = false;
  const [x, y] = local(e);
  const hit = renderer.pointerHit(session.value, x, y);
  if (hit && session.value.view.parent[hit.node] >= 0) {
    const box = hit.ghost ? renderer.ghostBoxes.find((g) => g.node === hit.node) : undefined;
    press = { node: hit.node, ghostY: box?.y ?? null, x: e.clientX, y: e.clientY, pointerId: e.pointerId };
  } else press = null;
  drag = { x: e.clientX, y: e.clientY, ox: renderer.ox, oy: renderer.oy, moved: false };
}

function local(e: MouseEvent): [number, number] {
  const r = canvas.value!.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

function onPointerMove(e: PointerEvent): void {
  if (!renderer) return;
  // ボタンを離した通知を取りこぼしたまま動かし続けないように。ノードを掴んでいたなら、離した所に置く (取りやめない)
  if ((drag || abandoned) && e.buttons === 0) {
    if (renderer.drag && held && !abandoned) {
      dropNode();
      return;
    }
    drag = null;
    press = null;
    abandoned = false;
    cancelNodeDrag();
  }
  if (abandoned) return;
  if (renderer.drag && held) {
    if (Math.abs(e.clientX - drag!.x) > strayLimit()) {
      cancelNodeDrag();
      abandoned = true;
      redraw();
      return;
    }
    const y = local(e)[1];
    held.lastY = y;
    renderer.moveDrag(y);
    redraw();
    return;
  }
  if (drag) {
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) {
      drag.moved = true;
      if (press) {
        const y = local(e)[1];
        const grabbed = y - dy;
        if (renderer.beginDrag(session.value, press.node, press.ghostY, grabbed)) {
          held = { session: session.value, layout: session.value.layout, lastY: y };
          renderer.moveDrag(y);
          window.addEventListener("keydown", onDragKey, true);
          window.addEventListener("pointerup", onWindowPointerUp, true);
          edgeFrame = requestAnimationFrame(edgeTick);
          redraw();
          return;
        }
      }
    }
    if (drag.moved) {
      renderer.ox = drag.ox + dx;
      renderer.oy = drag.oy + dy;
      redraw();
    }
    return;
  }
  const [x, y] = local(e);
  const hit = renderer.pointerHit(session.value, x, y);
  const h = hit && !hit.ghost ? hit.node : -1;
  if (h !== renderer.hover) {
    renderer.hover = h;
    redraw();
  }
}

function onPointerUp(e: PointerEvent): void {
  if (!renderer) return;
  if (abandoned) {
    abandoned = false;
    drag = null;
    press = null;
    return;
  }
  if (renderer.drag) {
    dropNode();
    return;
  }
  if (!drag) return;
  const wasDrag = drag.moved;
  drag = null;
  press = null;
  if (wasDrag || e.button !== 0) return;
  const [x, y] = local(e);
  const hit = renderer.pointerHit(session.value, x, y);
  if (!hit) return;
  if (hit.ghost) {
    // ゴースト: 本物のノードを選び、ゴーストのあった位置に持ってくる
    const box = renderer.ghostBoxes.find((g) => g.node === hit.node);
    session.value.select(hit.node, box ? { x: box.x, y: box.y } : undefined);
  } else session.value.select(hit.node, undefined, { stay: true });
}

function onPointerCancel(): void {
  drag = null;
  press = null;
  abandoned = false;
  cancelNodeDrag();
  redraw();
}

function onDblClick(e: MouseEvent): void {
  if (!renderer) return;
  const [x, y] = local(e);
  const hit = renderer.pointerHit(session.value, x, y);
  if (!hit || hit.ghost) return;
  const s = session.value;
  if (s.view.kind[hit.node] === NODE_BODY && s.cursor.treeLinks.firstChild[hit.node] >= 0) {
    s.toggleCollapse(s.view.state[hit.node]);
  }
}

function onWheel(e: WheelEvent): void {
  if (!renderer) return;
  e.preventDefault();
  if (renderer.drag) return;
  if (e.ctrlKey || e.metaKey) {
    const [x, y] = local(e);
    // トラックパッドのピンチは小さな deltaY が細かく来る。マウスのホイールは 1 目盛りが大きい
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const k = Math.abs(dy) < 40 ? 0.012 : 0.0025;
    const factor = Math.exp(Math.max(-0.35, Math.min(0.35, -dy * k)));
    renderer.zoomAt(factor, x, y);
  } else if (e.shiftKey) {
    renderer.ox -= e.deltaY || e.deltaX;
  } else {
    renderer.ox -= e.deltaX;
    renderer.oy -= e.deltaY;
  }
  redraw();
}

function onContextMenu(e: MouseEvent): void {
  e.preventDefault();
  if (!renderer) return;
  const [x, y] = local(e);
  const hit = renderer.pointerHit(session.value, x, y);
  if (!hit) return;
  renderer.contextNode = hit.node;
  const box = hit.ghost ? renderer.ghostBoxes.find((g) => g.node === hit.node) : undefined;
  renderer.contextGhost = box ? { x: box.x, y: box.y } : null;
  redraw();
  emit("context", hit.node, e.clientX, e.clientY);
}

function onLeave(): void {
  if (renderer && renderer.hover >= 0) {
    renderer.hover = -1;
    redraw();
  }
}

onMounted(async () => {
  renderer = new TreeRenderer(canvas.value!, sharedTabMarks);
  const resize = () => {
    const r = wrap.value!.getBoundingClientRect();
    // 全体図は浮かせるので、本体は狭くしない (箱に隠れたノードは renderer.occluded で「見えていない」と扱う)
    renderer!.resize(r.width, r.height);
    // 大きさを変えると Canvas は消える。次のフレームに回すと、消えたままの画面が 1 回見えてチカチカする
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    paint();
  };
  observer = new ResizeObserver(resize);
  observer.observe(wrap.value!);
  stopPixelRatio = watchPixelRatio(resize);
  // 全体図を出す・隠す: 本体の幅が変わる
  watch(
    [mapOn, mapCanvas],
    () =>
      void nextTick(() => {
        minimap = mapOn.value && mapCanvas.value ? (minimap?.canvas === mapCanvas.value ? minimap : new TreeMinimap(mapCanvas.value)) : null;
        resize();
      }),
    { immediate: true },
  );
  await document.fonts.ready;
  renderer.refreshTheme();
  redraw();
});

onBeforeUnmount(() => {
  observer?.disconnect();
  stopPixelRatio?.();
  cancelNodeDrag();
  window.removeEventListener("keydown", onMapKey, true);
  if (frame) cancelAnimationFrame(frame);
});

watch(
  () => ui.revision,
  () => redraw(),
);
// タブごとに視点を覚えておく
watch(session, (now, old) => {
  if (renderer) {
    // 全体図をドラッグしている途中なら、やめて押す前の視点に戻す (覚えるのはその視点)
    endMapDrag(true);
    old.treeView = { ox: renderer.ox, oy: renderer.oy, z: renderer.z };
    const v = now.treeView ?? { ox: 24, oy: 16, z: renderer.z };
    renderer.ox = v.ox;
    renderer.oy = v.oy;
    renderer.z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.z));
    renderer.contextNode = -1;
    renderer.contextGhost = null;
  }
  redraw();
});
</script>

<template>
  <div ref="wrap" class="tree">
    <canvas
      ref="canvas"
      tabindex="0"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @dblclick="onDblClick"
      @wheel="onWheel"
      @contextmenu="onContextMenu"
      @pointerleave="onLeave"
    />
    <div v-if="mapOn" class="map-box" :style="{ right: `${MAP_RIGHT}px`, bottom: `${MAP_BOTTOM}px`, borderWidth: `${MAP_BORDER}px` }">
      <canvas
        ref="mapCanvas"
        class="map"
        :style="{ width: `${mapSize.w}px`, height: `${mapSize.h}px` }"
        @pointerenter="onMapEnter"
        @pointerleave="onMapLeave"
        @pointerdown="onMapDown"
        @pointermove="onMapMove"
        @pointerup="onMapUp"
        @pointercancel="endMapDrag(true)"
        @wheel="onMapWheel"
        @contextmenu.prevent
      />
    </div>
    <button v-if="offscreen" class="back" title="選択中のノードを画面の中央に出す" @click="reveal">選択ノードへ</button>
  </div>
</template>

<style scoped>
.tree {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
}
canvas {
  display: block;
  cursor: default;
  outline: none;
}
/* 浮かせた全体図。背景は透かす (下のノードがうっすら見える) */
.map-box {
  position: absolute;
  border-style: solid;
  border-color: var(--border);
  border-radius: 3px;
  background: color-mix(in srgb, var(--panel) 80%, transparent);
  box-shadow: 0 2px 8px rgb(0 0 0 / 35%);
  line-height: 0;
}
.map {
  display: block;
  cursor: grab;
  touch-action: none;
}
.map:active {
  cursor: grabbing;
}
.back {
  position: absolute;
  right: 12px;
  bottom: 12px;
  padding: 4px 10px;
  background: var(--panel-2, var(--panel));
  border: 1px solid var(--accent);
  color: var(--text);
  border-radius: 4px;
  box-shadow: 0 2px 8px rgb(0 0 0 / 40%);
}
</style>
