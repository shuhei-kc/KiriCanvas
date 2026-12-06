<script setup lang="ts">
// 候補手の表: いまの局面の定跡の手・前例の集計・閲覧定跡の評価値と深さを 1 行にまとめる。
// 行を押すとその手を指す (旧 KiriCompass と同じ。盤で指したのと同じ扱い)。
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { openReferenceBook } from "../core/formats/referenceBook";
import { pickReferenceFile } from "../platform/files";
import { type CandidateStats, sfenMain } from "../platform/precedents";
import { arrowMoves } from "./boardArrows";
import { vFitText } from "./fitText";
import { type BookMoveInfo, buildCandidateRows, sortCandidates } from "./referenceRows";
import { evalImport, startEvalImport } from "./referenceActions";
import {
  STALE_DELAY_MS,
  arrowTargets,
  candidateOrder,
  flipPrecedents,
  keySfen,
  precedentSource,
  precedentsOff,
  referenceBook,
  referenceTick,
  setReferenceBook,
  shownCandidates,
  storedEval,
  useDelayedFlag,
  useFetchLatest,
  useReferenceLookup,
  withSource,
} from "./references";
import { notify, session, ui } from "./session";
import { engineScoresByUsi, engineUi } from "./engine";

const current = computed(() => {
  void ui.revision;
  return sfenMain(session.value.sfen());
});

// 表に出す前例の集計は、取り先のキャッシュとは別にここでも持つ。キャッシュは 5 分で消えるので、
// 同じ局面のままエンジン検討の値で表を作り直すと、前例の列だけが「…」になっていた (局面が変わらないので引き直さない)
const held = shallowRef<{ key: string; value: CandidateStats } | null>(null);
function statsOf(sfen: string): CandidateStats | undefined {
  const hit = precedentSource.value.peekCandidates(sfen);
  if (hit) return hit;
  return held.value?.key === withSource(sfen) ? held.value.value : undefined;
}

// 鍵は取り先 + 局面 (取り先を切り替えたら取り直す)
const stats = useFetchLatest(
  () => withSource(current.value),
  (k) => {
    const hit = precedentSource.value.peekCandidates(keySfen(k));
    if (hit) held.value = { key: k, value: hit };
    // 局面に入ったときはキャッシュだけを見る (消えていれば引き直す)
    return hit !== undefined;
  },
  async (k, signal) => {
    const value = await precedentSource.value.candidates(keySfen(k), signal);
    held.value = { key: k, value };
  },
  // 矢印を押し続けている間は引かない (ShogiHome の定跡パネルと同じ 80ms)
  () => 80,
);
const refLookup = useReferenceLookup(() => current.value);

function ready(k: string): { stats: boolean; ref: boolean } {
  const ref = referenceBook.value;
  return {
    stats: statsOf(k) !== undefined || stats.error.value?.key === withSource(k),
    ref: !ref || ref.peek(k) !== undefined || refLookup.error.value?.key.endsWith(`\n${k}`) === true,
  };
}

// 表に出している局面。両方そろったら 1 回で入れ替える。片方が待たされたら (STALE_DELAY_MS)、
// 届いている方だけでも新しい局面に切り替える (遅い方が速い方を待たせない)。
const shown = ref(current.value);
let waitFor = "";
let timer: ReturnType<typeof setTimeout> | undefined;
let overdue = "";
function update(): void {
  const k = current.value;
  if (k !== waitFor) {
    clearTimeout(timer);
    waitFor = k;
    overdue = "";
    timer = setTimeout(() => {
      overdue = k;
      update();
    }, STALE_DELAY_MS);
  }
  const r = ready(k);
  if ((r.stats && r.ref) || (overdue === k && (r.stats || r.ref))) {
    shown.value = k;
    clearTimeout(timer);
  }
}
watch([current, stats.tick, stats.error, refLookup.tick, refLookup.error, referenceBook, precedentSource], update, {
  immediate: true,
  flush: "sync",
});
onBeforeUnmount(() => clearTimeout(timer));

const isCurrent = computed(() => shown.value === current.value);
// 待たされたときは見出しに出すだけ (表の透明度は変えない。ちらつくため)
const waiting = useDelayedFlag(() => isCurrent.value);

const rows = computed(() => {
  void ui.revision;
  void stats.tick.value;
  void referenceTick.value;
  const k = shown.value;
  const s = session.value;
  let state = -1;
  try {
    state = s.book.findStateBySfen(k);
  } catch {
    state = -1;
  }
  const bookMoves: BookMoveInfo[] = [];
  if (state >= 0) {
    for (let i = 0; i < s.book.moveCount(state); i++) {
      bookMoves.push({ usi: s.book.usiOf(state, i), weight: s.book.weightOf(state, i), stored: storedEval(s.book, s.book.nextOf(state, i)) });
    }
  }
  const ref = referenceBook.value;
  const built = buildCandidateRows({
    sfen: k,
    bookMoves,
    stats: statsOf(k) ?? null,
    reference: ref ? { view: ref.scoreView, entry: ref.peek(k) } : null,
    // 検討欄を出している間は、エンジンの読み筋の最初の手を同じ行に並べる (結果はいまの局面のものだけ)
    engine: engineUi.open && isCurrent.value ? engineScoresByUsi.value : undefined,
  });
  return sortCandidates(built, candidateOrder.value);
});

// 盤の矢印と数字キーで足す手 (いまの局面の表になってから)
watch(
  [rows, isCurrent, shown, candidateOrder],
  () => {
    arrowTargets.value = isCurrent.value ? { sfen: shown.value, usis: arrowMoves(rows.value, candidateOrder.value) } : { sfen: "", usis: [] };
    shownCandidates.value = isCurrent.value ? { sfen: shown.value, order: candidateOrder.value, rows: rows.value } : null;
  },
  { immediate: true },
);
onBeforeUnmount(() => (shownCandidates.value = null));

const statsPending = computed(() => {
  void stats.tick.value;
  return statsOf(shown.value) === undefined && stats.error.value?.key !== withSource(shown.value);
});
const refPending = computed(() => {
  void referenceTick.value;
  const ref = referenceBook.value;
  return !!ref && ref.peek(shown.value) === undefined;
});
const flipped = computed(() => {
  void referenceTick.value;
  return referenceBook.value?.peek(shown.value)?.flipped ?? false;
});
const statsError = computed(() => (stats.error.value?.key === withSource(current.value) ? stats.error.value.message : ""));
const refError = computed(() => refLookup.error.value?.message ?? "");
const total = computed(() => {
  void stats.tick.value;
  return statsOf(shown.value)?.total;
});

const opening = ref(false);
// 閲覧定跡のファイルが書き換えられていないか見る。局面が変わったとき (引いたことのある局面は
// ファイルを読まないので) と、窓に戻ったとき (ほかのアプリで作り直した直後)。
watch(current, () => void referenceBook.value?.refresh());
const onFocus = () => void referenceBook.value?.refresh(true);
window.addEventListener("focus", onFocus);
onBeforeUnmount(() => window.removeEventListener("focus", onFocus));

async function retryReference(): Promise<void> {
  await referenceBook.value?.retry();
  refLookup.retry();
}

async function openReference(): Promise<void> {
  const picked = await pickReferenceFile();
  if (!picked) return;
  opening.value = true;
  try {
    const book = await openReferenceBook(picked.name, picked.file);
    // 開いた時点の局面を先に引いておく (表が「…」を挟まずに埋まる)
    await book.lookup(current.value);
    setReferenceBook(book);
    candidateOrder.value = "score";
  } catch (e) {
    notify(`閲覧定跡を開けませんでした: ${(e as Error).message}`, "error");
  } finally {
    opening.value = false;
  }
}

function play(usi: string): void {
  if (!isCurrent.value) return;
  try {
    session.value.play(usi);
  } catch (e) {
    notify((e as Error).message, "error");
  }
}

const importPercent = computed(() => {
  const p = evalImport.value?.progress.value;
  return p?.total ? `${((p.done / p.total) * 100).toFixed(p.total > 100_000 ? 1 : 0)}%` : "…";
});

const num = (v: number | null, pending: boolean) => (v === null ? (pending ? "…" : "") : String(v));
const count = (v: number | null) => (v === null ? (statsPending.value ? "…" : "") : v === 0 ? "" : String(v));
const pct = (v: number | null) => (v === null ? "" : `${v.toFixed(1)}%`);
const scoreTitle = computed(() =>
  referenceBook.value
    ? referenceBook.value.scoreView === "mover"
      ? "閲覧定跡の評価値"
      : "閲覧定跡 (.sbk) の到達局面の解析値"
    : "この定跡の到達局面の解析値",
);
</script>

<template>
  <section class="pane" aria-label="候補手">
    <header class="rows">
      <div class="row">
        <strong>候補手</strong>
        <span v-if="precedentsOff" class="dim" title="前例の見出しの取り先で 478shogi API か手元の DB を選ぶと、前例数・選択率・先手勝率が入ります">前例: 引いていない</span>
        <span v-else-if="total !== undefined && isCurrent" class="dim" title="この局面の前例の数 (同じ対局が同じ局面を 2 回通れば 2 件)">全 {{ total }} 件</span>
        <span v-if="flipPrecedents" class="tag" title="前例は先後反転した局面のものを、この局面の向きに直して表示しています">前例: 反転</span>
        <span v-if="waiting" class="dim">取得中…</span>
        <span v-if="statsError" class="err" :title="statsError" role="alert">前例: 取得失敗 <button class="link" @click="stats.retry()">再試行</button></span>
      </div>
      <div class="row">
        <!-- 開いたままでも別の閲覧定跡を開ける (開けたら入れ替える。開けなければ今のまま) -->
        <button
          class="small"
          :disabled="opening"
          :title="
            referenceBook
              ? '別の閲覧定跡を開いて入れ替える (やねうら王 .ybb / .db、.sbk。読み取り専用)'
              : 'やねうら王 .ybb / .db、.sbk を読み取り専用で開き、評価値と深さを並べる'
          "
          @click="openReference"
        >
          {{ opening ? "読み込み中…" : "閲覧定跡…" }}
        </button>
        <template v-if="referenceBook">
          <span class="file" :title="`閲覧定跡: ${referenceBook.name}`">{{ referenceBook.name }}</span>
          <span v-if="flipped && isCurrent" class="tag" title="直接の局面に無いので、先後反転した局面の手を表示しています">反転</span>
          <span v-if="refError" class="err" :title="refError" role="alert">読めません <button class="link" @click="retryReference">再試行</button></span>
          <span class="grow" />
          <template v-if="evalImport">
            <span class="dim">反映中 {{ importPercent }}</span>
            <button class="small" title="ここまでの分を残して止める (元に戻すで全部戻る)" @click="evalImport.stop()">中止</button>
          </template>
          <button v-else class="small" title="ツリーの評価値を全部消してから、この閲覧定跡の値を取り直す (元に戻せる)" @click="startEvalImport(session)">ツリーに反映</button>
          <button class="icon" title="閲覧定跡を閉じる" aria-label="閲覧定跡を閉じる" @click="setReferenceBook(null)">×</button>
        </template>
        <span v-else class="dim">閲覧定跡なし</span>
      </div>
    </header>
    <div class="scroll">
      <table>
        <colgroup>
          <col class="c-move" />
          <col class="c-score" />
          <col class="c-depth" />
          <col v-if="engineUi.open" class="c-engine" />
          <col class="c-count" />
          <col class="c-rate" />
          <col class="c-win" />
        </colgroup>
        <thead>
          <tr>
            <th>候補手</th>
            <th class="r" :title="scoreTitle">
              <button class="sort" :class="{ on: candidateOrder === 'score' }" @click="candidateOrder = 'score'">評価値</button>
            </th>
            <th class="r" title="解析の深さ">深さ</th>
            <th v-if="engineUi.open" class="r" title="エンジン検討の値と深さ。読み筋の最初の手がこの手のもの">
              <button class="sort" :class="{ on: candidateOrder === 'engine' }" @click="candidateOrder = 'engine'">エンジン</button>
            </th>
            <th class="r" title="この局面でその手を指した前例の数">
              <button class="sort" :class="{ on: candidateOrder === 'count' }" @click="candidateOrder = 'count'">前例</button>
            </th>
            <th class="r">選択率</th>
            <th class="r">先手勝率</th>
          </tr>
        </thead>
        <tbody :inert="!isCurrent">
          <tr v-for="r in rows" :key="r.usi" :class="{ book: r.inBook, disabled: r.disabled }" :title="r.inBook ? '定跡にある手' : undefined" @click="play(r.usi)">
            <td v-fit-text class="move">{{ r.label }}</td>
            <td class="r">{{ num(r.score, refPending) }}</td>
            <td class="r dim">{{ num(r.depth, refPending) }}</td>
            <td v-if="engineUi.open" class="r engine" :title="r.engine ? `深さ ${r.engine.depth ?? '?'}` : ''">{{ r.engine?.text ?? "" }}</td>
            <td class="r">{{ count(r.count) }}</td>
            <td class="r">{{ pct(r.rate) }}</td>
            <td class="r">{{ pct(r.winRate) }}</td>
          </tr>
          <tr v-if="!rows.length && isCurrent && !statsPending && !refPending" class="empty">
            <td :colspan="engineUi.open ? 7 : 6">候補手はありません</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped src="./referenceTable.css"></style>
<style scoped>
.c-move {
  width: 78px;
}
.c-engine {
  width: 56px;
}
td.engine {
  color: var(--notice);
}
.c-score {
  width: 46px;
}
.c-depth {
  width: 34px;
}
.c-count {
  width: 54px;
}
.c-rate {
  width: 46px;
}
.c-win {
  width: 58px;
}
table {
  min-width: 316px;
}
tbody tr {
  cursor: pointer;
}
/* 定跡にある手: 左端の細い印 (幅を取らない) */
tr.book td.move {
  box-shadow: inset 2px 0 var(--notice);
}
tr.disabled td.move {
  color: var(--text-dim);
}
.file {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-dim);
}
</style>
