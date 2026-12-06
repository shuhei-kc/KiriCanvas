<script setup lang="ts">
// 検討欄 (浮かせて出す): 検討に使う登録 (主エンジン + 副エンジン) ごとに、読み筋を評価値 (先手から見た値) と深さつきで並べる。
// 行を押すとその手を指す (候補手の表と同じ)。
//
// チカチカさせないために: 状態は文字で出さず点の色だけ (言葉は title)、数字の欄は幅を固定、表の行数は候補の数で固定 (無い行は空)、
// 局面が変わっても前の結果は新しい結果が来るまで薄くして残す。ログは表を置き換えず、下に別枠で出す。
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { MULTIPV_MAX, RESEARCH_MAX } from "../core/engine/settings";
import { pvText } from "../core/engine/pv";
import { type EngineLineView, type EngineSession, currentKey, engineController, engineUi, sessions } from "./engine";
import { notify, session } from "./session";

const emit = defineEmits<{ close: [] }>();

const STATUS: Record<string, string> = { off: "停止中", starting: "起動中", ready: "待機中", searching: "思考中", stopped: "停止中", error: "エラー" };

const statusOf = (s: EngineSession): string => STATUS[s.status] ?? "";

/** 状態の補足 (title で出す。文字は変えない) */
function statusTitle(s: EngineSession): string {
  if (s.status === "stopped" && s.view?.stopReason === "timeLimit") return "1 局面あたりの時間が来たので止めた (局面が変わるとまた考える)";
  if (s.status === "stopped" && s.view?.stopReason === "engineEnded") return "エンジンが自分で探索を終えた (詰みなど)";
  if (s.status === "stopped") return "止めた (結果は残っている)";
  return "";
}

const multipvChoices = Array.from({ length: MULTIPV_MAX }, (_, i) => i + 1);
const profiles = computed(() => engineUi.settings.profiles);
const research = computed(() => engineUi.settings.research);
const chooserOpen = ref(false);

function toggleResearch(id: string, on: boolean): void {
  const ids = research.value.filter((x) => x !== id);
  if (on) ids.push(id);
  void engineController.setResearch(ids.slice(0, RESEARCH_MAX));
}

function onWindowDown(e: PointerEvent): void {
  if (chooserOpen.value && !(e.target as HTMLElement).closest(".chooser, .chooser-button")) chooserOpen.value = false;
}
window.addEventListener("pointerdown", onWindowDown);
onBeforeUnmount(() => window.removeEventListener("pointerdown", onWindowDown));

function toggle(): void {
  if (engineUi.following) void engineController.stop();
  else void engineController.start();
}

function play(usi: string, s: EngineSession): void {
  if (!usi || s.view?.key !== currentKey.value) return;
  try {
    session.value.play(usi);
  } catch (e) {
    notify((e as Error).message, "error");
  }
}

/** 表の行 (候補の数だけ。まだ無い行は空のまま) */
function rowsOf(s: EngineSession): Array<{ k: number; line: EngineLineView | null }> {
  const n = Math.max(s.canMultiPv ? s.multipv : 1, s.view?.lines.length ?? 0);
  const by = new Map((s.view?.lines ?? []).map((l) => [l.multipv, l]));
  return Array.from({ length: n }, (_, i) => ({ k: i + 1, line: by.get(i + 1) ?? null }));
}

const stale = (s: EngineSession) => !!s.view && s.view.key !== currentKey.value;

const fmtCount = (n: number | null): string => {
  if (n === null) return "–";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}G`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(n);
};
// NPS は千単位でも桁が多い (12,345k など) ので、ここだけ 3 桁で区切る (ほかの数字は区切らない)
const fmtNps = (n: number | null): string => (n === null ? "–" : `${Math.round(n / 1000).toLocaleString("en-US")}k`);
const fmtSec = (ms: number | undefined): string => (ms === undefined ? "–" : ms < 100_000 ? (ms / 1000).toFixed(1) : String(Math.round(ms / 1000)));
const fmtHash = (h: number | null): string => (h === null ? "–" : `${(h / 10).toFixed(0)}%`);

// ---- ログ (表の下に別枠。1 秒ごとに読み直す) ----
const logText = ref("");
let logTimer: ReturnType<typeof setInterval> | undefined;
async function refreshLog(): Promise<void> {
  const id = engineUi.logFor;
  if (!id) return;
  const lines = await engineController.log(id);
  logText.value = lines.length ? lines.join("\n") : "(まだ何もありません。開始すると送ったもの > と受け取ったもの < が並びます)";
}
watch(
  () => engineUi.logFor,
  (id) => {
    clearInterval(logTimer);
    if (id) {
      void refreshLog();
      logTimer = setInterval(() => void refreshLog(), 1000);
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => clearInterval(logTimer));

function toggleLog(): void {
  engineUi.logFor = engineUi.logFor ? null : (sessions[0]?.profileId ?? profiles.value[0]?.id ?? null);
}
</script>

<template>
  <section class="pane engine" aria-label="検討">
    <header data-drag title="ここを掴んで動かせます (左右の端・下端・下の角で大きさを変える)">
      <strong>検討</strong>
      <button
        class="small primary run"
        :disabled="sessions.some((s) => s.status === 'starting')"
        :title="engineUi.following ? '停止 (考えるのをやめる。結果は残る)' : '開始 (いまの局面を考え始める。局面が変わると追いかける)'"
        :aria-label="engineUi.following ? '停止' : '開始'"
        @click="toggle"
      >
        {{ engineUi.following ? "■" : "▶" }}
      </button>
      <button class="small chooser-button" :class="{ on: chooserOpen }" title="検討に使うエンジン (1 台目が主エンジン。最大 4 台)" @click="chooserOpen = !chooserOpen">
        エンジン {{ research.length }}/{{ profiles.length }} ▾
      </button>
      <span class="grow" />
      <button class="small" title="エンジン設定 (実行ファイル・表示名・USI オプション・時間)" @click="engineUi.settingsOpen = true">エンジン設定…</button>
      <button class="small" :class="{ on: !!engineUi.logFor }" title="通信ログ (送った > / 受け取った < / 標準エラー !) を下に出す" @click="toggleLog">ログ</button>
      <button class="icon" title="検討欄を閉じる (エンジンを終える)" aria-label="検討欄を閉じる" @click="emit('close')">×</button>
    </header>
    <div v-if="chooserOpen" class="chooser menu">
      <p v-if="!profiles.length" class="dim">エンジンがありません</p>
      <label v-for="p in profiles" :key="p.id" :title="p.path">
        <input type="checkbox" :checked="research.includes(p.id)" :disabled="!research.includes(p.id) && research.length >= RESEARCH_MAX" @change="toggleResearch(p.id, ($event.target as HTMLInputElement).checked)" />
        <span class="name">{{ p.label }}</span>
        <span v-if="research[0] === p.id" class="dim">主</span>
      </label>
      <button class="small" @click="engineUi.settingsOpen = true; chooserOpen = false">エンジン設定…</button>
    </div>
    <p v-if="engineUi.message" class="notice err" role="alert">{{ engineUi.message }}</p>
    <div class="blocks">
      <div v-if="!profiles.length" class="empty" data-drag>
        エンジンがありません。<button class="small" @click="engineUi.settingsOpen = true">エンジン設定…</button> から USI エンジンの実行ファイルを選んでください。
      </div>
      <div v-else-if="!sessions.length" class="empty" data-drag>
        ▶ で {{ research.length ? research.length + " 台が" : "(エンジンを選んで)" }} 考え始めます。局面を動かすと追いかけます。
      </div>
      <section v-for="s in sessions" :key="s.profileId" class="block">
        <div class="sub" data-drag>
          <span class="dot" :class="s.status" :title="`${statusOf(s)}${statusTitle(s) ? `: ${statusTitle(s)}` : ''}`" />
          <span class="label" :title="s.name">{{ s.label }}</span>
          <label class="mpv dim" title="読み筋の数 (探索中に変えると、止めて送ってから同じ局面を考え直す)">
            候補
            <select :disabled="!s.canMultiPv" :value="s.multipv" @change="engineController.setMultiPv(s.profileId, Number(($event.target as HTMLSelectElement).value))">
              <option v-for="n in multipvChoices" :key="n" :value="n">{{ n }}</option>
            </select>
          </label>
          <span class="grow" />
          <span class="cell dim" title="深さ">深さ <b class="w2">{{ s.view?.depth ?? "–" }}</b></span>
          <span class="cell dim" title="読んだ局面の数"><b class="w4">{{ fmtCount(s.view?.nodes ?? null) }}</b> ノード</span>
          <span class="cell dim" title="1 秒あたりの局面の数"><b class="w4">{{ fmtNps(s.view?.nps ?? null) }}</b> NPS</span>
          <span class="cell dim" title="置換表の埋まり具合">置換表 <b class="w3">{{ fmtHash(s.view?.hashfull ?? null) }}</b></span>
          <span class="cell dim" title="この局面を考えている時間"><b class="w3">{{ fmtSec(s.view?.elapsedMs) }}</b> 秒</span>
        </div>
        <p v-if="s.message" class="notice err small">{{ s.message }}</p>
        <table :class="{ stale: stale(s) }">
          <colgroup>
            <col class="c-n" />
            <col class="c-score" />
            <col class="c-depth" />
            <col />
          </colgroup>
          <tbody :inert="stale(s)">
            <tr v-for="r in rowsOf(s)" :key="r.k" :title="r.line ? pvText(r.line.pvLabels) : ''" @click="r.line && play(r.line.usi, s)">
              <td class="r dim">{{ r.k }}</td>
              <td class="r score">{{ r.line?.score?.text ?? "" }}</td>
              <td class="r dim">
                <template v-if="r.line?.depth !== null && r.line?.depth !== undefined">{{ r.line.depth }}<span v-if="r.line.seldepth !== null">/{{ r.line.seldepth }}</span></template>
              </td>
              <td class="pv">
                <template v-if="r.line">{{ pvText(r.line.pvLabels, 12) }}<span v-if="r.line.cut" class="dim" title="ここから先は指せない手だったので切りました"> ✂</span></template>
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </div>
    <div v-if="engineUi.logFor" class="log">
      <div class="row">
        <strong class="small">ログ</strong>
        <select v-if="sessions.length > 1" v-model="engineUi.logFor" class="small">
          <option v-for="s in sessions" :key="s.profileId" :value="s.profileId">{{ s.label }}</option>
        </select>
        <span class="dim small">1 秒ごとに読み直す</span>
        <span class="grow" />
        <button class="small" @click="engineUi.logFor = null">閉じる</button>
      </div>
      <pre class="selectable">{{ logText }}</pre>
    </div>
  </section>
</template>

<style scoped src="./referenceTable.css"></style>
<style scoped>
.engine {
  position: relative;
  background: var(--bg);
}
.engine > header {
  height: 24px;
  padding: 0 6px;
  cursor: move;
}
header .primary {
  border-color: var(--accent);
}
header .run {
  width: 28px;
  padding: 0;
  font-size: 12px;
  line-height: 16px;
}
header button.on {
  color: var(--accent);
  border-color: var(--accent);
}
.small {
  font-size: 11px;
}
.menu {
  position: absolute;
  top: 26px;
  left: 96px;
  z-index: 5;
  min-width: 220px;
  padding: 6px 8px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 4px;
  box-shadow: 0 4px 14px rgb(0 0 0 / 45%);
  display: flex;
  flex-direction: column;
  gap: 3px;
  white-space: nowrap;
  cursor: default;
}
.menu label {
  display: flex;
  align-items: center;
  gap: 6px;
}
.menu .name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
}
.menu p {
  margin: 0;
}
.menu button {
  align-self: flex-start;
  margin-top: 4px;
}
.notice {
  margin: 0;
  padding: 2px 6px;
  font-size: 12px;
  border-bottom: 1px solid var(--grid);
}
.blocks {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
.empty {
  padding: 10px 8px;
  color: var(--text-dim);
  font-size: 12px;
  cursor: move;
}
.block + .block {
  border-top: 2px solid var(--grid-selected);
}
/* 1 台分の見出し: 名前・状態・数字。幅を固定して数字が動いても揺れないように */
.sub {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 20px;
  padding: 0 6px;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  background: var(--panel);
  border-bottom: 1px solid var(--grid);
  cursor: move;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-dim);
  flex: none;
}
.dot.ready,
.dot.stopped {
  background: var(--border);
  box-shadow: inset 0 0 0 1px var(--text-dim);
}
.dot.searching {
  background: var(--comment);
}
.dot.starting {
  background: var(--notice);
}
.dot.error {
  background: var(--warn);
}
.label {
  font-weight: 700;
  flex: 0 1 auto;
  min-width: 7em;
  max-width: 14em;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mpv select {
  height: 16px;
  padding: 0 2px;
  font-size: 11px;
  margin-left: 2px;
}
.cell {
  display: inline-block;
  text-align: right;
}
.cell b {
  display: inline-block;
  color: var(--text);
  font-weight: 400;
  text-align: right;
}
.cell b.w2 {
  min-width: 2em;
}
.cell b.w3 {
  min-width: 3em;
}
.cell b.w4 {
  min-width: 4em;
}
.c-n {
  width: 24px;
}
.c-score {
  width: 58px;
}
.c-depth {
  width: 52px;
}
tbody tr {
  cursor: pointer;
}
table.stale td {
  color: var(--text-dim);
}
td.score {
  color: var(--text);
}
td.pv {
  white-space: nowrap;
}
.log {
  flex: none;
  display: flex;
  flex-direction: column;
  height: 38%;
  min-height: 60px;
  border-top: 2px solid var(--grid-selected);
}
.log .row {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 20px;
  padding: 0 6px;
  background: var(--panel);
}
.log select.small {
  height: 16px;
  font-size: 11px;
}
.log pre {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: 4px 6px;
  overflow: auto;
  overscroll-behavior: contain;
  font-size: 11px;
  line-height: 14px;
  color: var(--text-dim);
}
</style>
