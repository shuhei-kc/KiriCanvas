<script setup lang="ts">
// 棋譜欄 = 履歴。ツリーの選択とは独立していて、ここで動かすとツリーの選択がついてくる。
// 欄をクリックするとフォーカスが入り (枠が光る)、その間は ↑↓ で 1 手ずつ、← → (Home End) で先頭・終端へ、PageUp PageDown で 10 手ずつ。
import { computed, nextTick, ref, watch } from "vue";
import { pathToJapaneseList } from "../core/book/path";
import type { VariationNode } from "../core/book/record";
import { endReasonLabel, winnerLabel } from "../core/formats/gameEnd";
import { copyToClipboard } from "../platform/files";
import { COPY_LABELS, type CopyKind, notify, session, setCopyKind, ui } from "./session";
import { followDetached, followUi, resumeFollow, stopFollow } from "./tools";

const emit = defineEmits<{ paste: []; more: [e: MouseEvent] }>();
const list = ref<HTMLOListElement>();
const focused = ref(false);

/**
 * 棋譜欄の行。本譜を上から並べ、変化は分かれた手のすぐ下に字下げで出す。
 * いまの手順を含まない変化は 1 行 (fold) に畳む。
 */
interface Row {
  key: string;
  /** end = 終局 (投了・千日手…。その手順の最後の手の下に出す。盤の局面は最後の手と同じ) */
  kind: "move" | "fold" | "head" | "end";
  /** 開始局面からこの手を指した局面までの手順 (fold・head は変化の最初の手まで) */
  path: string[];
  depth: number;
  ply: number;
  label: string;
  /** いまの手順の上にある (いまの局面より先も含む) */
  onLine: boolean;
  /** いまの局面 */
  current: boolean;
  /** 薄く出す: いまの局面より先の手、いまの手順に無い手 */
  dim: boolean;
  /** いまの局面で、この下に先の手がある (区切り線) */
  here: boolean;
  offBook: boolean;
  comment: string;
}

const width = (t: string) => [...t].reduce((n, c) => n + (c.charCodeAt(0) > 0x7f ? 2 : 1), 0);

const rows = computed<Row[]>(() => {
  void ui.revision;
  const s = session.value;
  const rec = s.record;
  const moves = rec.moves;
  const ply0 = Number(s.rootSfen.split(" ")[3] ?? 1) - 1;
  const out: Row[] = [];
  const onLine = (path: readonly string[]) => path.length <= moves.length && path.every((m, i) => moves[i] === m);
  const labelsOf = (full: string[], from: number): string[] => {
    try {
      return pathToJapaneseList(s.pathOf(full)).slice(from);
    } catch {
      return full.slice(from);
    }
  };
  /** level[0] から本筋をたどって並べ、各手の変化 (level[1..]) をその手の下に差し込む */
  const walk = (level: readonly VariationNode[], prefix: string[], depth: number) => {
    const chain: VariationNode[] = [];
    for (let l = level; l.length; l = l[0].children) chain.push(l[0]);
    const full = [...prefix, ...chain.map((n) => n.usi)];
    const labels = labelsOf(full, prefix.length);
    const offBook = s.offBookMoves(full).slice(prefix.length);
    let lvl = level;
    for (let i = 0; i < chain.length; i++) {
      const path = full.slice(0, prefix.length + i + 1);
      const line = onLine(path);
      out.push({
        key: `m:${path.join(" ")}`,
        kind: "move",
        path,
        depth,
        ply: ply0 + path.length,
        label: labels[i] ?? chain[i].usi,
        onLine: line,
        current: line && path.length === rec.ply,
        dim: !line || path.length > rec.ply,
        here: line && path.length === rec.ply && rec.ply < moves.length,
        offBook: offBook[i] === true,
        comment: s.recordCommentOf(path),
      });
      const base = path.slice(0, -1);
      for (const alt of lvl.slice(1)) {
        const first = [...base, alt.usi];
        let n = 0;
        for (let l: readonly VariationNode[] = [alt]; l.length; l = l[0].children) n++;
        const altLabel = labelsOf(first, base.length)[0] ?? alt.usi;
        if (onLine(first)) {
          out.push({ ...blank(first, depth + 1, ply0), key: `h:${first.join(" ")}`, kind: "head", label: `変化 ${ply0 + first.length} 手目から` });
          walk([alt], base, depth + 1);
        } else {
          out.push({ ...blank(first, depth + 1, ply0), key: `f:${first.join(" ")}`, kind: "fold", label: `変化 ${ply0 + first.length} 手目 ${altLabel}${n > 1 ? ` (${n} 手)` : ""}` });
        }
      }
      lvl = chain[i].children;
    }
    // 終局 (読み込んだ・届いた棋譜のもの): この手順の最後の手の下に 1 行。押すと最後の手の局面へ
    const end = chain.length ? s.recordEndOf(full) : null;
    if (end) {
      const line = onLine(full);
      out.push({
        ...blank(full, depth, ply0),
        key: `e:${full.join(" ")}`,
        kind: "end",
        ply: ply0 + full.length + 1,
        label: endReasonLabel(end.reason),
        onLine: line,
        dim: !line || full.length > rec.ply,
        comment: winnerLabel(end.winner),
      });
    }
  };
  walk(rec.variations, [], 0);
  return out;
});

function blank(path: string[], depth: number, ply0: number): Row {
  return { key: "", kind: "move", path, depth, ply: ply0 + path.length, label: "", onLine: false, current: false, dim: true, here: false, offBook: false, comment: "" };
}

/** 指し手の列の幅 (ch): いま並んでいる指し手でいちばん長いもの (字下げ込み) に合わせる (全角は 2) */
const mvWidth = computed(() =>
  Math.max(width("開始局面"), ...rows.value.filter((r) => r.kind === "move" || r.kind === "end").map((r) => r.depth * 2 + width(r.label))),
);

/** 本譜でない手順にいる (「この手順を本譜にする」を出す) */
const offMain = computed(() => {
  void ui.revision;
  return !session.value.record.onMainLine;
});

/** 棋譜欄の列に出すコメント: 改行を「 / 」でつないで 1 行に (全文は行に重ねると出る・局面パネル) */
const oneLine = (text: string) => text.split("\n").join(" / ");

const startComment = computed(() => {
  void ui.revision;
  return session.value.recordCommentAt(0);
});

const state = computed(() => {
  void ui.revision;
  const r = session.value.record;
  return { ply: r.ply, length: r.length, atStart: r.ply === 0 };
});

// いまの位置が変わったときだけ、その行が見えるようにする
// (フォーカスが入っただけで動かすと、クリックした行がずれてクリックが外れる)
watch(
  () => [state.value.ply, state.value.length, session.value],
  async () => {
    await nextTick();
    list.value?.querySelector(".current")?.scrollIntoView({ block: "nearest" });
  },
);

/** いまの手順の最後の手にいるときの、その手順の終局の行 (無ければ "") */
const tipEnd = computed(() => rows.value.find((r) => r.kind === "end" && !r.dim)?.key ?? "");

// 最後の手を見ているところへ終局が付いたら、その行が見えるようにする
// (終局では手が増えないので、上の見張りでは動かない)
watch(tipEnd, async (key) => {
  if (!key) return;
  await nextTick();
  list.value?.querySelector(".end.tip")?.scrollIntoView({ block: "nearest" });
});

function go(ply: number): void {
  session.value.seek(ply);
}

function onKey(e: KeyboardEvent): void {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const s = session.value;
  const ply = s.record.ply;
  let to: number | null = null;
  if (e.key === "ArrowUp") to = ply - 1;
  else if (e.key === "ArrowDown") to = ply + 1;
  else if (e.key === "PageUp") to = ply - 10;
  else if (e.key === "PageDown") to = ply + 10;
  else if (e.key === "Home" || e.key === "ArrowLeft") to = 0;
  else if (e.key === "End" || e.key === "ArrowRight") to = s.record.length;
  else if (e.key === "Escape") {
    list.value?.blur();
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (to === null) return;
  e.preventDefault();
  e.stopPropagation();
  go(to);
}

function onRowClick(ply: number): void {
  go(ply);
  list.value?.focus();
}

/** 本譜・変化の行を押した: その手順の局面へ (いまの手順の中なら位置だけ動かす)。畳んだ変化はその最初の手へ移って開く */
function onPathClick(path: string[]): void {
  session.value.goToRecordPath(path);
  list.value?.focus();
}

function rowTitle(r: Row): string {
  if (r.kind === "fold") return "この変化へ移る (押すと開く)";
  if (r.kind === "head") return "この変化の最初の手へ";
  if (r.kind === "end") return `まで ${r.ply - 1} 手で${r.label}${r.comment ? ` (${r.comment})` : ""}\n押すと最後の手の局面へ`;
  const parts = [r.comment, r.offBook ? "○ = 定跡に無い手" : "", !r.onLine ? "いまの手順に無い手 (押すとこの手順へ)" : r.dim ? "履歴の続き (棋譜欄で ↓ で進む)" : ""];
  return parts.filter(Boolean).join("\n");
}

const KINDS = (["usi", "csa", "kif", "ki2", "ja", "sfen"] as CopyKind[]).map((k) => [k, COPY_LABELS[k]] as const);

async function copy(kind: CopyKind, label: string): Promise<void> {
  // Ctrl/⌘+C もこの形式になる
  setCopyKind(kind);
  const text = session.value.copyText(kind);
  const ok = await copyToClipboard(text);
  notify(ok ? `${label} をコピーしました` : "コピーできませんでした", ok ? "info" : "error");
}

const canReflect = computed(() => {
  void ui.revision;
  return session.value.canReflect;
});
</script>

<template>
  <section class="kifu" :class="{ focused }">
    <header>
      <span class="title">棋譜</span>
      <span class="hint">{{ focused ? "↑↓ で履歴を移動 / Esc でツリーへ" : "履歴 (クリックで ↑↓ 操作)" }}</span>
      <span class="nav">
        <button title="最初の局面へ (棋譜欄で Home)" aria-label="最初の局面へ" :disabled="state.atStart" @click="go(0)">|◀</button>
        <button title="1 手戻る (棋譜欄で ↑)" aria-label="1 手戻る" :disabled="state.atStart" @click="go(state.ply - 1)">◀</button>
        <button title="1 手進む (棋譜欄で ↓)" aria-label="1 手進む" :disabled="state.ply >= state.length" @click="go(state.ply + 1)">▶</button>
        <button title="最後の局面へ (棋譜欄で End)" aria-label="最後の局面へ" :disabled="state.ply >= state.length" @click="go(state.length)">▶|</button>
      </span>
      <span class="split">
        <button title="KIF / KI2 / CSA / USI を貼り付けて棋譜にする (Ctrl/⌘+V ならこの窓を開かずにすぐ)" @click="emit('paste')">貼り付け…</button>
        <button class="more" title="棋譜を消す" aria-label="棋譜のほかの操作" aria-haspopup="menu" @click="emit('more', $event)">▾</button>
      </span>
    </header>
    <!-- 追従 (外部ツールの局面に棋譜を合わせ続ける) の状態は、ここだけに出す -->
    <div v-if="followUi.status !== 'off'" class="follow" role="status">
      <template v-if="followUi.status === 'on'">
        <span class="name" :title="followUi.problem || `外部ツール「${followUi.name}」が出す局面に、棋譜を合わせています`">追従中: {{ followUi.name }}</span>
        <span v-if="followUi.problem" class="err" :title="followUi.problem">開始局面がツリーに無い</span>
        <button
          v-else-if="followDetached() && followUi.latestPly >= 0"
          title="棋譜が、受け取った手順から外れています (その間は棋譜に入れません)。最後に届いた手順に戻して、追従に戻ります"
          @click="resumeFollow()"
        >
          最新 {{ followUi.latestPly }} 手目へ戻る
        </button>
        <button title="追従を止める (ツールを終える。棋譜はそのまま残る)" @click="stopFollow()">■ 止める</button>
      </template>
      <template v-else>
        <span class="name">追従: {{ followUi.name }} は終わりました{{ followUi.code === null ? "" : ` (終了コード ${followUi.code})` }}</span>
        <button class="icon" title="この知らせを消す" aria-label="この知らせを消す" @click="followUi.status = 'off'">×</button>
      </template>
    </div>
    <div class="copy">
      <button v-for="[k, label] in KINDS" :key="k" :title="`いまの局面までの手順を ${label} でコピー (Ctrl/⌘+C もこの形式になる)${ui.copyKind === k ? '。いまの Ctrl/⌘+C の形式' : ''}`" @click="copy(k, label)">{{ label }}</button>
      <button v-if="offMain" class="promote" title="いま辿っている手順 (変化) を本譜にする (前の本譜は変化に回る)" @click="session.promoteRecord()">この手順を本譜に</button>
      <button class="reflect" :disabled="!canReflect" title="選んでいる手までの棋譜のうち、定跡に無い手を定跡に足す" @click="session.reflectRecord()">定跡に反映</button>
    </div>
    <ol ref="list" tabindex="0" @keydown="onKey" @focus="focused = true" @blur="focused = false">
      <li :class="{ current: state.atStart, here: state.atStart && state.length > 0 }" :title="startComment" @click="onRowClick(0)">
        <span class="gut" /><span class="ply" /><span class="mv" :style="{ width: `${mvWidth}ch` }">開始局面</span><span v-if="startComment" class="cmt">{{ oneLine(startComment) }}</span>
      </li>
      <template v-for="r in rows" :key="r.key">
        <li
          v-if="r.kind === 'move'"
          :class="{ current: r.current, dim: r.dim, here: r.here, variation: r.depth > 0 }"
          :title="rowTitle(r)"
          @click="onPathClick(r.path)"
        >
          <span class="gut">{{ r.offBook ? "○" : "" }}</span><span class="ply">{{ r.ply }}</span
          ><span class="mv" :style="{ width: `${mvWidth}ch`, paddingLeft: `${r.depth * 2}ch` }">{{ r.label }}</span
          ><span v-if="r.comment" class="cmt">{{ oneLine(r.comment) }}</span>
        </li>
        <li v-else-if="r.kind === 'end'" :class="['end', { dim: r.dim, tip: r.key === tipEnd, variation: r.depth > 0 }]" :title="rowTitle(r)" @click="onPathClick(r.path)">
          <span class="gut" /><span class="ply">{{ r.ply }}</span
          ><span class="mv" :style="{ width: `${mvWidth}ch`, paddingLeft: `${r.depth * 2}ch` }">{{ r.label }}</span
          ><span v-if="r.comment" class="cmt">{{ r.comment }}</span>
        </li>
        <li v-else :class="['vhead', r.kind, { variation: true }]" :title="rowTitle(r)" @click="onPathClick(r.path)">
          <span class="gut" /><span class="ply" /><span class="lab" :style="{ paddingLeft: `${(r.depth - 1) * 2}ch` }">{{ r.kind === "fold" ? "▸ " : "▾ " }}{{ r.label }}</span>
        </li>
      </template>
    </ol>
  </section>
</template>

<style scoped>
.kifu {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  border-top: 1px solid var(--border);
}
/* 棋譜欄を操作中の枠: 行やボタンのホバーの地に削られないよう、いちばん上に重ねる */
.kifu.focused::after {
  content: "";
  position: absolute;
  inset: 0;
  border: 2px solid var(--accent);
  pointer-events: none;
  z-index: 2;
}
header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px;
  background: var(--panel);
}
.title {
  font-weight: 700;
}
/* フォーカスで文言が変わっても高さが変わらないように (変わるとクリックした行がずれる) */
/* 幅 0 から伸ばす: 1 行のままの長さが欄の最小幅になると、狭いときに棋譜欄が広がって前例の欄にかぶる */
.hint {
  flex: 1 1 0;
  width: 0;
  min-width: 0;
  font-size: 11px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.focused .hint {
  color: var(--accent);
}
/* 手順を送る・戻すボタン (マウスだけでも局面を動かせるように) */
.nav {
  display: flex;
  flex: none;
  gap: 2px;
}
.nav button {
  min-width: 26px;
  padding: 1px 4px;
  font-size: 11px;
}
.spacer {
  flex: 1;
}
/* 「貼り付け…」と ▾ をくっつける (ツールバーの「新規 ▾」と同じ形) */
.split {
  display: flex;
  flex: none;
}
.split button:first-child {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}
.split .more {
  margin-left: -1px;
  padding: 3px 5px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}
.follow {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 6px 4px;
  background: var(--panel);
  font-size: 11px;
}
.follow .name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--accent);
}
.follow .err {
  color: var(--warn);
}
.copy {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  padding: 0 6px 4px;
  background: var(--panel);
  font-size: 11px;
}
.copy .reflect {
  margin-left: auto;
}
.copy .promote {
  margin-left: auto;
}
.copy .promote + .reflect {
  margin-left: 2px;
}
.copy button {
  padding: 1px 5px;
  font-size: 12px;
}
ol {
  list-style: none;
  margin: 0;
  /* 下は、操作中の枠 (2px。欄の内側に重なる) に最後の行が隠れないだけ空ける。行を見える所へ動かすときも同じだけ空ける */
  padding: 2px 0 4px;
  scroll-padding-bottom: 4px;
  overflow-y: auto;
  overscroll-behavior: contain;
  flex: 1;
  outline: none;
}
/* 行は 手数 | 指し手 | 棋譜のコメント の列 (指し手の幅をそろえて、コメントの頭が縦にそろうように) */
li {
  display: flex;
  padding: 1px 8px;
  cursor: pointer;
  white-space: pre;
}
li:hover {
  background: var(--panel-3);
}
li.current {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
.focused li.current {
  background: color-mix(in srgb, var(--accent) 38%, transparent);
  box-shadow: inset 3px 0 0 var(--accent);
}
/* いまの局面より先の手・いまの手順に無い手 (本譜の残り・畳んだ変化): 少し落とす。
   色は「薄い = いま辿っていない」の 1 つの意味だけに使う。定跡に無いかは左端の ○ */
li.dim {
  color: var(--text-dim);
}
/* いまの局面の下に区切り線 (ここから先が履歴の続き) */
li.here {
  box-shadow: inset 0 -1px 0 color-mix(in srgb, var(--text-dim) 60%, transparent);
}
.focused li.current.here {
  box-shadow:
    inset 3px 0 0 var(--accent),
    inset 0 -1px 0 color-mix(in srgb, var(--text-dim) 60%, transparent);
}
/* 変化 (字下げした行) の地 */
li.variation {
  background: color-mix(in srgb, var(--panel-2) 60%, transparent);
}
li.variation.current {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
/* 変化の見出し (開いた変化) と、畳んだ変化 */
li.vhead {
  color: var(--text-dim);
  font-size: 11px;
}
li.vhead .lab {
  flex: 1 1 0;
  width: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 定跡に無い手の印 (○) */
.gut {
  flex: none;
  width: 2ch;
  color: var(--notice);
}
/* 手数: 右寄せにして、左の ○ と数字がくっつかない (○2 と読めない) ようにする */
.ply {
  flex: none;
  width: 3ch;
  margin-right: 1ch;
  text-align: right;
  color: var(--text-dim);
}
/* 指し手: 幅は並んでいる指し手のうち最長のもの (mvWidth。変化の字下げ込み) */
.mv {
  flex: none;
  box-sizing: border-box;
  overflow: hidden;
}
/* 読み込んだ棋譜のコメント: 残りの幅に 1 行で (はみ出したら …)。
   幅 0 から伸ばす: 1 行のままの長さが欄の最小幅になると、棋譜欄が広がって前例・候補手の欄にかぶる */
.cmt {
  flex: 1 1 0;
  width: 0;
  min-width: 0;
  /* いちばん長い指し手のすぐ後ろでも詰まって見えないよう、全角 1 字分あける */
  margin-left: 2ch;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
