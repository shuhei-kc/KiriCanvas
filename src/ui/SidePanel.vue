<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { nodeMoves } from "../core/book/unfold";
import { pathToJapaneseMoves } from "../core/book/path";
import { decodeEval, MoveMark } from "../core/sbk/codec";
import { askConfirm } from "./confirm";
import { session, ui } from "./session";
import { selectTab, tabColor, tabsWith } from "./tabs";

const MARKS: Array<[number, string]> = [
  [MoveMark.None, "なし"],
  [MoveMark.Forced, "絶対手"],
  [MoveMark.Good, "好手"],
  [MoveMark.Bad, "疑問手"],
  [MoveMark.Blunder, "悪手"],
];

const info = computed(() => {
  void ui.revision;
  const s = session.value;
  const state = s.state;
  // 定跡に無い局面にいる間は、ツリーで何も選んでいないので「この手」は出さない
  const edge = s.outsideBook ? null : s.selectedEdge();
  const rec = edge ? s.book.move(edge.parent, edge.index) : null;
  return {
    name: s.name,
    roots: s.rootsList(),
    states: s.book.stateCount,
    modified: s.modified,
    state,
    comment: state >= 0 ? (s.book.comment(state) ?? "") : "",
    recordComment: s.recordComment,
    evals: state >= 0 ? s.book.evalsRaw(state).map(decodeEval) : [],
    edge,
    label: edge ? s.label(s.cursor.node) : "",
    weight: rec?.weight ?? 0,
    mark: rec?.mark ?? 0,
    candidates: edge ? s.book.moveCount(edge.parent) : 0,
    warnings: s.warnings,
    rule: s.rule,
    relayout: s.relayoutResult,
    onStub: s.cursor.onStub,
    shared: state >= 0 ? tabsWith(s, state) : [],
  };
});

const comment = ref("");
watch(
  () => [info.value.state, info.value.comment],
  () => (comment.value = info.value.comment),
  { immediate: true },
);

const weight = ref(1);
watch(
  () => info.value.weight,
  (w) => (weight.value = w),
  { immediate: true },
);

const edgeNotices = ref<ReturnType<typeof session.value.computeEdgePawn> | null>(null);
watch(session, () => (edgeNotices.value = null));
watch(
  () => ui.revision,
  () => {
    if (edgeNotices.value && !session.value.edgePawn) edgeNotices.value = null;
  },
);

function inspectEdgePawn(): void {
  edgeNotices.value = session.value.computeEdgePawn();
}

/**
 * 警告の一覧 (先頭 200 件) の行。警告が変わったときだけ作り直す: 局面を動かすたびに 200 行分の手順を
 * 日本語にし直すと、それだけで 1 回 10 ms ほどかかる。行が同じなら描き直しもしない (v-memo)
 */
type WarningRow = { w: (typeof info.value.warnings)[number]; label: string };
let warningRowsOf: { source: unknown; rows: WarningRow[] } | null = null;
const warningRows = computed(() => {
  const source = info.value.warnings;
  if (warningRowsOf?.source !== source) warningRowsOf = { source, rows: source.slice(0, 200).map((w) => ({ w, label: stateLabel(w.state) })) };
  return warningRowsOf.rows;
});

function stateLabel(state: number): string {
  const s = session.value;
  const node = s.view.bodyNode[state];
  if (node < 0) return "(表示外)";
  const moves = nodeMoves(s.book, s.view, node);
  const text = pathToJapaneseMoves(s.pathOf(moves), Math.max(0, moves.length - 3));
  return `${moves.length}手目 …${text}`;
}

function go(state: number): void {
  session.value.goToState(state);
}

function goNode(node: number): void {
  session.value.goToNode(node);
}

function relayout(): void {
  session.value.relayoutBodies();
}

function applyWeight(): void {
  const w = Math.max(0, Math.floor(Number(weight.value)));
  if (Number.isFinite(w) && w !== info.value.weight) session.value.setMoveProps({ weight: w });
}

</script>

<template>
  <aside class="side">
    <section>
      <h3>定跡</h3>
      <div class="kv">
        <span>{{ info.name }}</span><span v-if="info.modified" class="mod">未保存</span>
      </div>
      <div class="kv dim">局面 {{ info.states }}</div>
      <div v-if="info.roots.length > 1" class="row wrap">
        <span class="dim small">開始局面:</span>
        <button
          v-for="(r, k) in info.roots"
          :key="r.state"
          class="small"
          :class="{ current: r.current }"
          :title="r.current ? 'いまツリーで見ている開始局面' : 'この開始局面からのツリーに切り替える (ツリーのノードの ▼ が開始局面の印)'"
          @click="session.setRoot(r.state)"
        >
          {{ k + 1 }}. {{ r.name }}
        </button>
      </div>
      <label class="row">
        本体
        <select :value="info.rule" @change="session.setRule(($event.target as HTMLSelectElement).value as 'shortest' | 'longest')">
          <option value="shortest">最も短い出現に合わせる</option>
          <option value="longest">最も長い出現に合わせる</option>
        </select>
      </label>
      <p class="dim small">同じ局面が何か所かに出るとき、子を並べる出現 (本体) をどれにするか。違うものは警告に出る</p>
    </section>

    <section>
      <h3>局面</h3>
      <template v-if="info.state >= 0">
        <textarea id="position-comment" v-model="comment" rows="4" placeholder="局面コメント (**強調** の部分はツリーに表示)" title="C キーでここへ" />
        <div class="row">
          <button :disabled="comment === info.comment" @click="session.setComment(comment)">コメントを保存</button>
        </div>
        <ul v-if="info.evals.length" class="evals">
          <li v-for="(e, i) in info.evals" :key="i">評価値 {{ e.value }} / 深さ {{ e.depth }}<span v-if="e.engineName"> / {{ e.engineName }}</span></li>
        </ul>
      </template>
      <p v-else class="dim">定跡に無い局面です</p>
      <!-- 読み込んだ棋譜のコメント (定跡には入っていない。読むだけ) -->
      <div v-if="info.recordComment" class="record-comment">
        <div class="row">
          <span class="dim small">棋譜のコメント</span>
          <button
            v-if="info.state >= 0"
            class="small"
            title="局面コメントの欄に写す (保存するまで定跡は変わらない)"
            @click="comment = comment ? `${comment}\n${info.recordComment}` : info.recordComment"
          >
            局面コメントに写す
          </button>
        </div>
        <pre>{{ info.recordComment }}</pre>
      </div>
      <div v-if="info.shared.length" class="shared">
        <span class="dim small">ほかのタブにもある:</span>
        <button v-for="t in info.shared" :key="tabColor(t)" class="small" :title="t.name" @click="selectTab(t)">
          <span class="dot" :style="{ background: tabColor(t) }" />{{ t.name }}
        </button>
      </div>
    </section>

    <section v-if="info.edge">
      <h3>この手 <span class="move">{{ info.label }}</span><span v-if="info.onStub" class="dim"> (合流)</span></h3>
      <label class="row">
        重み
        <input v-model.number="weight" type="number" min="0" step="1" @change="applyWeight" @keydown.enter="applyWeight" />
        <span class="dim">0 = 無効</span>
      </label>
      <label class="row">
        評価記号
        <select :value="info.mark" @change="session.setMoveProps({ mark: Number(($event.target as HTMLSelectElement).value) })">
          <option v-for="[v, l] in MARKS" :key="v" :value="v">{{ l }}</option>
        </select>
      </label>
      <div class="row wrap">
        <button :disabled="info.edge.index === 0" @click="session.reorderSelected('up')">上の候補へ</button>
        <button :disabled="info.edge.index >= info.candidates - 1" @click="session.reorderSelected('down')">下の候補へ</button>
        <button :disabled="info.edge.index === 0" @click="session.reorderSelected('first')">第 1 候補にする</button>
        <button @click="session.makeLineFirst()">ここまでを第 1 候補に</button>
        <button class="danger" @click="session.deleteSelected(askConfirm)">削除</button>
      </div>
    </section>

    <section>
      <h3>警告 <span class="count warn">{{ info.warnings.length }}</span></h3>
      <p class="dim small">本体が方針 ({{ info.rule === "longest" ? "最も長い" : "最も短い" }}出現) にない局面</p>
      <div class="row">
        <button :disabled="!info.warnings.length" @click="relayout">すべて方針どおりに並べ直す</button>
      </div>
      <p v-if="info.relayout" class="result">
        <template v-if="info.relayout.moved">
          {{ info.relayout.moved }} 局面の本体を移しました。残りの警告 {{ info.relayout.remaining }} 件。
          <a @click="session.undo()">元に戻す</a>
        </template>
        <template v-else>方針と違う本体はありませんでした。</template>
      </p>
      <ul class="list">
        <li v-for="row in warningRows" :key="row.w.state" v-memo="[row]">
          <a @click="go(row.w.state)">{{ row.label }}</a>
          <span class="dim"> 本体 {{ row.w.bodyDepth }}手目 → {{ row.w.preferredDepth }}手目</span>
          <button class="small" @click="goNode(row.w.preferredNode)">出現へ</button>
          <button class="small" @click="session.makeBody(row.w.preferredNode)">ここを本体に</button>
        </li>
      </ul>
      <p v-if="info.warnings.length > 200" class="dim small">ほか {{ info.warnings.length - 200 }} 件</p>
    </section>

    <section>
      <h3>注意 <span v-if="edgeNotices" class="count notice">{{ edgeNotices.length }}</span></h3>
      <p class="dim small">端歩の突き合い (1・9 筋) があるかないかだけが違う局面で、指し手が違うもの。端歩を突く手は数えない</p>
      <div class="row"><button @click="inspectEdgePawn">調べる</button></div>
      <ul v-if="edgeNotices" class="list">
        <li v-for="(c, i) in edgeNotices.slice(0, 200)" :key="i" :class="{ dim: !c.ownSide }">
          <div v-for="v in c.variants" :key="v.state">
            <a @click="go(v.state)">{{ v.label }}</a>
            <span class="moves">{{ session.movesJa(v.state, v.moves) }}</span>
          </div>
        </li>
      </ul>
    </section>
  </aside>
</template>

<style scoped>
.side {
  overflow-y: auto;
  overscroll-behavior: contain;
  height: 100%;
  border-left: 1px solid var(--border);
  background: var(--panel);
}
section {
  padding: 6px 10px 10px;
  border-bottom: 1px solid var(--border);
}
h3 {
  margin: 2px 0 6px;
  font-size: 13px;
}
.move {
  margin-left: 6px;
}
.kv {
  word-break: break-all;
}
.mod {
  margin-left: 6px;
  color: var(--warn);
}
.dim {
  color: var(--text-dim);
}
.record-comment {
  margin-top: 6px;
}
.record-comment pre {
  margin: 2px 0 0;
  max-height: 10em;
  overflow-y: auto;
  overscroll-behavior: contain;
  white-space: pre-wrap;
  word-break: break-all;
  font: inherit;
  color: var(--text);
}
.shared {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  margin-top: 6px;
}
.shared button {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-right: 3px;
}
button.current {
  border-color: var(--accent);
  color: var(--accent);
}
.result {
  margin: 4px 0;
  padding: 4px 6px;
  border-left: 3px solid var(--accent);
  background: var(--panel-3);
  font-size: 12px;
}
.result a {
  margin-left: 6px;
}
.small {
  font-size: 11px;
}
.row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}
.row.wrap {
  flex-wrap: wrap;
}
.row select {
  flex: 1;
  min-width: 0;
}
.row input[type="number"] {
  width: 6em;
}
textarea {
  width: 100%;
}
.evals,
.list {
  list-style: none;
  margin: 6px 0 0;
  padding: 0;
}
.list li {
  padding: 3px 0;
  border-top: 1px solid var(--border);
}
.list a {
  cursor: pointer;
  color: var(--text);
}
.list a:hover {
  text-decoration: underline;
}
button.small {
  padding: 0 4px;
  font-size: 11px;
  margin-left: 4px;
}
.count {
  display: inline-block;
  min-width: 1.6em;
  padding: 0 4px;
  border-radius: 8px;
  text-align: center;
  font-size: 11px;
  color: #1b1b1b;
}
.count.warn {
  background: var(--warn);
}
.count.notice {
  background: var(--notice);
}
.moves {
  margin-left: 6px;
  color: var(--text-dim);
}
button.danger {
  border-color: #8a3a4c;
}
</style>
