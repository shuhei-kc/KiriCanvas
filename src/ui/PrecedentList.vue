<script setup lang="ts">
// 前例の一覧: いまの局面を通った対局 (新しい順 / 古い順)。最後まで来たら続きを読む。
// ダブルクリック・「棋譜を開く」でその対局を棋譜 (履歴) に読み込み、この局面の手数を選ぶ。
// 右クリックで対局ページを開く・URL をコピー。
// 見出しは 2 行: 上は並び順・件数・収録範囲 (候補手の見出しと同じ並び)、下は取り先・対局者の絞り込み (札) と操作。
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { isDesktop, openExternal } from "../platform/desktop";
import { copyToClipboard } from "../platform/files";
import { nameQueryLabel } from "../platform/nameQuery";
import { type PrecedentGame, type PrecedentOrder, type PrecedentPage, sfenMain } from "../platform/precedents";
import ContextMenu, { type MenuItem } from "./ContextMenu.vue";
import { vFitText } from "./fitText";
import { bottomHidden } from "./layout";
import { openPrecedentGame } from "./precedentGame";
import { endReasonLabel, precedentDate, precedentMoveLabels, resultLabel, sourceLabel } from "./referenceRows";
import {
  SLOT_LABEL,
  candidateOrder,
  chooseSource,
  dbFolder,
  dbSlots,
  enableApi,
  flipPrecedents,
  pickDbFolder,
  precedentFetchKey,
  precedentQuery,
  precedentSource,
  precedentsOff,
  sourceChoice,
  useDelayedFlag,
  useFetchLatest,
  useSettledSwap,
  waitingLabel,
  withSource,
} from "./references";
import { notify, session, ui } from "./session";

const current = computed(() => {
  void ui.revision;
  return sfenMain(session.value.sfen());
});
// 「反転を探す」はいまの局面だけ。局面が変わったら戻す (取り先が替わる前に戻すので、先に登録する)
watch(current, () => (flipPrecedents.value = false), { flush: "sync" });
const order = ref<PrecedentOrder>("newest");
// 鍵は取り先 + 並び順 + 絞り込み + 局面 (取り先・条件を替えたら取り直す)
const key = computed(() => withSource(`${order.value}\n${precedentQuery.value}\n${current.value}`));
const parse = (k: string) => {
  const [, o, q, sfen] = k.split("\n");
  return { order: o as PrecedentOrder, q, sfen };
};
const peek = (k: string) => {
  const p = parse(k);
  return precedentSource.value.peekPrecedents(p.sfen, p.order, p.q);
};

// 下段を最小化している間は取りに行かない (表は前のまま残る。戻したら、いまの局面の分が届いたところで入れ替わる)。
// 縦に積む配置 (幅の狭い窓) では最小化していても表が出ているので、取る
const list = useFetchLatest(
  () => precedentFetchKey(bottomHidden(), key.value),
  (k) => peek(k) !== undefined,
  (k, signal) => {
    const p = parse(k);
    return precedentSource.value.precedents(p.sfen, p.order, p.q, null, signal);
  },
  () => 80,
);

// 表に出している一覧 (届くまでは前の局面の一覧を残し、届いたら 1 回で入れ替える)
const shown = ref(key.value);
const showCurrent = () => {
  const k = key.value;
  if (peek(k) !== undefined || list.error.value?.key === k) shown.value = k;
};
// 局面を続けて動かしている間 (← → の押しっぱなしなど) は入れ替えを待つ: 取得済みの局面を通るたびに
// 100 行の表を描き直すと、盤・ツリーがかくつく。1 手ずつなら待たない
const settled = useSettledSwap(showCurrent);
watch(key, settled.swap, { flush: "sync" });
// 届いた・失敗した・取り先を替えたときは待たない
watch([list.tick, list.error, precedentSource], settled.now, { immediate: true, flush: "sync" });
const isCurrent = computed(() => shown.value === key.value);
// 待たされたときは見出しに出すだけ (表の透明度は変えない。ちらつくため)
const waiting = useDelayedFlag(() => isCurrent.value);
// 出す文字は 2 通り: まだ取っていない局面は「取得中…」。取得済みで、続けて動かしている間の入れ替えを待っているだけなら
// 「移動中…」(取りに行っていないのに「取得中…」とは出さない。何も出さないと、表が前の局面のままなのが分からない)
const waitingText = computed(() => {
  void list.tick.value;
  return waitingLabel(peek(key.value) !== undefined);
});

/** 続きを読んだ分 (表に出している一覧のもの) */
const more = shallowRef<{ key: string; games: PrecedentGame[]; next: PrecedentPage["next"]; truncated: boolean } | null>(null);
const loadingMore = ref(false);

const first = computed(() => {
  void list.tick.value;
  return peek(shown.value);
});
const moreHere = computed(() => (more.value?.key === shown.value ? more.value : null));
const games = computed(() => [...(first.value?.games ?? []), ...(moreHere.value?.games ?? [])]);
const next = computed(() => (moreHere.value ? moreHere.value.next : first.value?.next) ?? null);
/** 表に出している一覧の絞り込み */
const shownQuery = computed(() => parse(shown.value).q);
/** 最後に読んだページが、絞り込みで探すのに時間がかかって途中で止まった */
const truncated = computed(() => (moreHere.value ? moreHere.value.truncated : !!first.value?.truncated));
const labels = computed(() => precedentMoveLabels(parse(shown.value).sfen, games.value));
const error = computed(() => (list.error.value?.key === shown.value ? list.error.value.message : ""));

const selected = ref(-1);
const scroller = ref<HTMLDivElement>();
/** 表を下へ読み進めている (スクロールしたときに覚える) */
let scrolledDown = false;
function onScroll(): void {
  scrolledDown = (scroller.value?.scrollTop ?? 0) > 0;
}
watch(shown, () => {
  selected.value = -1;
  // 前の局面で読み進めた位置のままだと、1 件目が見えず「何も無い」ように見える。
  // 先頭にいるときは何もしない: scrollTo はその場で画面全体のレイアウトをやり直させるので、局面を動かすたびに呼ぶと重い
  if (!scrolledDown) return;
  scrolledDown = false;
  scroller.value?.scrollTo({ top: 0 });
});

async function loadMore(): Promise<void> {
  const k = shown.value;
  const after = next.value;
  if (!after || loadingMore.value) return;
  loadingMore.value = true;
  try {
    const p = parse(k);
    const page = await precedentSource.value.precedents(p.sfen, p.order, p.q, after);
    if (shown.value !== k) return;
    more.value = { key: k, games: [...(more.value?.key === k ? more.value.games : []), ...page.games], next: page.next, truncated: !!page.truncated };
  } catch (e) {
    // 局面・条件を替えたあとの失敗 (取り消しを含む) は出さない
    if (shown.value !== k || key.value !== k) return;
    notify(`前例の続きを読めませんでした: ${(e as Error).message}`, "error");
  } finally {
    loadingMore.value = false;
  }
}

const opening = ref(false);
/** 対局を棋譜に読み込む (precedentGame.ts)。取り寄せる間に局面を動かしたら開かない。 */
async function openGame(index: number): Promise<void> {
  const g = games.value[index];
  if (!g || !isCurrent.value || opening.value) return;
  opening.value = true;
  try {
    const done = await openPrecedentGame(() => session.value, parse(shown.value).sfen, g, precedentSource.value);
    notify(
      done === "opened"
        ? `棋譜を開きました: ${g.black || "先手"} 対 ${g.white || "後手"} (${g.ply} 手目の局面)`
        : "局面が変わったので、棋譜は開きませんでした",
    );
  } catch (e) {
    notify(`棋譜を開けませんでした: ${(e as Error).message}`, "error");
  } finally {
    opening.value = false;
  }
}

// 取り先の切り替え: 478shogi API / 引かない / (デスクトップ版) 手元の KiriCompass DB
const desktop = isDesktop();
const off = precedentsOff;
/** API を使う (初回は何が送られるかを示して了承を取る) */
async function useApi(): Promise<boolean> {
  const ok = await enableApi();
  if (ok) candidateOrder.value = "count";
  return ok;
}
async function onSource(e: Event): Promise<void> {
  const select = e.target as HTMLSelectElement;
  const value = select.value;
  if (value === "api") {
    if (!(await useApi())) select.value = sourceChoice.value;
    return;
  }
  if (value === "pick") {
    select.value = sourceChoice.value;
    try {
      await pickDbFolder();
      candidateOrder.value = "count";
    } catch (err) {
      notify(`DB フォルダを開けませんでした: ${(err as Error).message}`, "error");
    }
    return;
  }
  chooseSource(value as typeof sourceChoice.value);
  candidateOrder.value = "count";
}

const menu = ref<{ x: number; y: number; items: MenuItem[] } | null>(null);
function openMenu(e: MouseEvent, index: number): void {
  if (!isCurrent.value) return;
  selected.value = index;
  const g = games.value[index];
  menu.value = {
    x: e.clientX,
    y: e.clientY,
    items: [
      { label: "棋譜を開く", action: () => void openGame(index) },
      { separator: true, label: "" },
      { label: "対局ページを開く", disabled: !g.url, action: () => g.url && openExternal(g.url) },
      {
        label: "対局ページの URL をコピー",
        disabled: !g.url,
        action: async () => {
          const ok = await copyToClipboard(g.url!);
          notify(ok ? "コピーしました" : "コピーできませんでした", ok ? "info" : "error");
        },
      },
    ],
  };
}

/** 選んだ対局の出典ページ */
const selectedUrl = computed(() => (isCurrent.value ? (games.value[selected.value]?.url ?? null) : null));

const header = computed(() => {
  const f = first.value;
  return {
    // 絞り込んだときの総数は全部を見ないと分からないので、読んだ分の件数を出す (続きがあれば「以上」)
    total: off.value || shownQuery.value ? undefined : f?.total,
    matched: !off.value && shownQuery.value && f && (games.value.length || !next.value) ? `該当 ${games.value.length} 件${next.value ? "以上" : ""}` : "",
    coverage: f?.coverage ? `収録 ${f.coverage.oldest.replaceAll("-", "/")}〜${f.coverage.newest.replaceAll("-", "/")}` : "",
  };
});

// ---- 対局者の絞り込み (欄に書いて Enter。絞り込み中は札を出し、押すと直せ、× で外す) ----
const QUERY_HELP =
  "対局者名の部分一致 (英字は大文字・小文字を区別しない)。b:名前 = 先手、w:名前 = 後手 (付けなければどちらか)。\n" +
  "スペース = かつ、OR (または |) = または、-語 = 除く。かつ が先に結び付く (「(A または B) かつ C」は A C OR B C)。\n" +
  "例: b:Frieren w:Sora_Ginko\n候補手の表は絞り込みません。";
const draftQuery = ref(precedentQuery.value);
const editingQuery = ref(false);
const queryInput = ref<HTMLInputElement>();
const chipLabel = computed(() => nameQueryLabel(precedentQuery.value));
const queryTitle = computed(() =>
  sourceChoice.value === "api" ? `${QUERY_HELP}\n478shogi API には、この条件も送られます。` : QUERY_HELP,
);

function applyQuery(): void {
  editingQuery.value = false;
  precedentQuery.value = draftQuery.value.trim();
  draftQuery.value = precedentQuery.value;
}
function clearQuery(): void {
  editingQuery.value = false;
  draftQuery.value = "";
  precedentQuery.value = "";
}
function editQuery(): void {
  draftQuery.value = precedentQuery.value;
  editingQuery.value = true;
  void nextTick(() => queryInput.value?.focus());
}
/** 直すのをやめる (札に戻す)。適用していない書きかけは捨てる */
function cancelEditQuery(): void {
  if (!precedentQuery.value) return;
  editingQuery.value = false;
  draftQuery.value = precedentQuery.value;
}
</script>

<template>
  <section class="pane" aria-label="前例">
    <header class="rows">
      <!-- 上: いま出している一覧 (候補手の見出しと同じく、名前・件数・状態)。下: 引き方 (取り先・絞り込み) と操作 -->
      <div class="row">
        <strong>前例</strong>
        <select v-model="order" aria-label="並び順">
          <option value="newest">新しい順</option>
          <option value="oldest">古い順</option>
        </select>
        <span v-if="header.total !== undefined" class="dim" title="この局面の前例の数 (同じ対局が同じ局面を 2 回通れば 2 件)">全 {{ header.total }} 件</span>
        <span v-if="header.matched" class="dim" title="条件に合う前例 (読み込んだ分。続きがあれば、まだ増える)">{{ header.matched }}</span>
        <span
          v-if="truncated && !off"
          class="tag"
          :title="next ? '条件に合う前例を探すのに時間がかかったので、ここまでで止めています (「続きを読む」で続きを探す)' : '条件に合う前例を探すのに時間がかかったので、途中までを出しています'"
          >途中まで</span
        >
        <span class="dim coverage" title="一覧の端は DB の収録範囲の端です">{{ header.coverage }}</span>
        <span v-if="waiting" class="dim">{{ waitingText }}</span>
        <span v-if="error" class="err" :title="error" role="alert">取得失敗 <button class="link" @click="list.retry()">再試行</button></span>
      </div>
      <div class="row">
        <select
          :value="sourceChoice"
          aria-label="前例の取り先"
          :title="
            desktop
              ? dbFolder
                ? `KiriCompass の DB フォルダ: ${dbFolder}`
                : '478shogi API (いまの局面を送る) か、KiriCompass の data フォルダを選んで手元の DB から引く'
              : '478shogi API を使うと、いまの局面 (SFEN) が送られる'
          "
          @change="onSource"
        >
          <option value="api">478shogi API</option>
          <option value="off">引かない</option>
          <template v-if="desktop">
            <option v-for="slot in dbSlots" :key="slot.slot" :value="slot.slot" :disabled="!slot.exists">
              {{ SLOT_LABEL[slot.slot] }}{{ slot.exists ? "" : " (なし)" }}
            </option>
            <option value="pick">DB フォルダ…</option>
          </template>
        </select>
        <form v-if="editingQuery || !precedentQuery" class="name-filter" @submit.prevent="applyQuery">
          <input
            ref="queryInput"
            v-model="draftQuery"
            type="search"
            placeholder="対局者 (b:先手 w:後手)"
            aria-label="対局者で絞り込む"
            :title="queryTitle"
            :disabled="off"
            enterkeyhint="search"
            spellcheck="false"
            autocapitalize="off"
            autocomplete="off"
            @keydown.esc.prevent="cancelEditQuery"
            @blur="cancelEditQuery"
          />
        </form>
        <span v-else class="chip-box">
          <span class="filter-chip" :title="`絞り込み: ${precedentQuery}\n(局面を動かしても保つ。候補手の表は絞り込まない)`">
            <button class="chip-label" title="条件を直す" @click="editQuery">{{ chipLabel }}</button>
            <button class="chip-clear" aria-label="絞り込みを外す" title="絞り込みを外す" @click="clearQuery">×</button>
          </span>
        </span>
        <span class="grow" />
        <button
          class="small"
          :class="{ on: flipPrecedents }"
          :aria-pressed="flipPrecedents"
          :title="flipPrecedents ? '先後反転した局面の前例を、この局面の向きに直して表示中 (押すと戻す。局面を動かしても戻る)' : '先後反転した局面の前例を探す'"
          @click="flipPrecedents = !flipPrecedents"
        >
          {{ flipPrecedents ? "反転表示中" : "反転を探す" }}
        </button>
        <button class="small" :disabled="selected < 0 || !isCurrent || opening" title="選んだ対局を棋譜に読み込む (行のダブルクリックでも)" @click="openGame(selected)">
          {{ opening ? "読み込み中…" : "棋譜を開く" }}
        </button>
        <button class="small" :disabled="!selectedUrl" title="選んだ対局の出典のページを開く" @click="selectedUrl && openExternal(selectedUrl)">出典</button>
      </div>
    </header>
    <div ref="scroller" class="scroll" @scroll.passive="onScroll">
      <table>
        <colgroup>
          <col class="c-date" />
          <col />
          <col />
          <col class="c-move" />
          <col class="c-result" />
          <col class="c-reason" />
          <col class="c-source" />
        </colgroup>
        <thead>
          <tr>
            <th>日時</th>
            <th>先手</th>
            <th>後手</th>
            <th>指し手</th>
            <th>勝者</th>
            <th>終局</th>
            <th>出典</th>
          </tr>
        </thead>
        <tbody :inert="!isCurrent">
          <tr
            v-for="(g, i) in games"
            :key="i"
            :class="{ selected: selected === i }"
            @click="selected = i"
            @dblclick="openGame(i)"
            @contextmenu.prevent="openMenu($event, i)"
          >
            <td>{{ precedentDate(g) }}</td>
            <td :title="g.black">{{ g.black }}</td>
            <td :title="g.white">{{ g.white }}</td>
            <td v-fit-text>{{ labels[i] || "(終局)" }}</td>
            <td>{{ resultLabel(g.result) }}</td>
            <td :title="endReasonLabel(g.endReason)">{{ endReasonLabel(g.endReason) }}</td>
            <td class="dim" :title="g.url ?? undefined">{{ sourceLabel(g) }}</td>
          </tr>
          <tr v-if="off" class="empty">
            <td colspan="7">
              前例を引いていません。<button class="link" @click="useApi">478shogi API を使う…</button>
              と、局面が変わるたびにいまの局面 (SFEN) が api.478shogi.com に送られます{{ desktop ? "。手元の KiriCompass DB (取り先の「DB フォルダ…」) なら外へ送りません" : "" }}。
            </td>
          </tr>
          <tr v-else-if="!games.length && !error && first" class="empty">
            <td colspan="7">
              {{ !shownQuery ? "この局面の前例はありません" : next ? "ここまでに、条件に合う前例はありません" : "この局面に、条件に合う前例はありません" }}
            </td>
          </tr>
          <tr v-if="next" class="more">
            <td colspan="7">
              <button class="link" :disabled="loadingMore" @click="loadMore">
                {{
                  loadingMore
                    ? "読み込み中…"
                    : shownQuery
                      ? `続きを読む (${games.length} 件まで)`
                      : `続きを読む (${games.length} / ${header.total ?? "?"} 件)`
                }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <ContextMenu v-if="menu" v-bind="menu" @close="menu = null" />
  </section>
</template>

<style scoped src="./referenceTable.css"></style>
<style scoped>
.c-date {
  width: 104px;
}
.c-move {
  width: 80px;
}
.c-result {
  width: 34px;
}
.c-reason {
  width: 58px;
}
.c-source {
  width: 50px;
}
table {
  min-width: 440px;
}
button.on {
  border-color: var(--accent);
  color: var(--accent);
}
.coverage {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.name-filter {
  display: flex;
  flex: 0 1 16em;
  min-width: 8em;
  margin: 0;
}
.name-filter input {
  width: 100%;
  height: 18px;
  padding: 0 4px;
  font-size: 12px;
  line-height: 16px;
  box-sizing: border-box;
}
/* 絞り込み中の札: 条件を読める形で出す。押すと直せる、× で外す */
/* 札の置き場 (見えない): 狭くても条件の頭が読めるだけは残す (はみ出したら右の操作が隠れる。前の 1 行の見出しと同じ)。
   札そのものは中身の幅 (短い名前で、× の右に空きを作らない) */
.chip-box {
  display: flex;
  flex: 0 1 auto;
  min-width: 7em;
  max-width: 24em;
}
.filter-chip {
  display: inline-flex;
  align-items: center;
  flex: 0 1 auto;
  min-width: 0;
  height: 18px;
  border: 1px solid var(--accent);
  border-radius: 9px;
  background: color-mix(in srgb, var(--accent) 14%, var(--bg));
  overflow: hidden;
}
.filter-chip button {
  height: 100%;
  border: 0;
  border-radius: 0;
  background: none;
  color: var(--text);
  font-size: 12px;
  line-height: 16px;
}
.chip-label {
  min-width: 0;
  padding: 0 4px 0 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chip-clear {
  flex: none;
  padding: 0 7px 0 2px;
  color: var(--text-dim) !important;
}
.chip-clear:hover {
  color: var(--text) !important;
}
</style>
