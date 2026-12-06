<script setup lang="ts">
// エンジン設定 (複数の登録): 左に一覧 (検討に使うものを上に、1 番上が主エンジン)、右に選んだ登録の編集。同じ実行ファイルを設定違いで何度でも登録でき、表示名で見分ける。
// 実行ファイルを選ぶと usi で申告を受け取る。送るのは申告の既定と違う値だけ (仮)。
// フォルダに engine_options.txt などがあれば、USI オプションのすぐ上に注釈として出す (やねうら王はそのファイルの値で GUI の設定を上書きする。
// 上の方に置くとエンジンを切り替えるたびに下が動くので、検討の設定より下に置く)。
// 保存すると、動いていて設定の変わった台だけ起動し直す。
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import {
  MULTIPV_MAX,
  RESEARCH_MAX,
  type EngineProfile,
  type EngineSettings,
  duplicateProfile,
  multipvName,
  newProfileId,
  normalizeValue,
  overriddenBy,
  profileFromInfo,
} from "../core/engine/settings";
import type { UsiOption } from "../core/engine/types";
import { engineController, engineUi } from "./engine";
import { askConfirm } from "./confirm";

const emit = defineEmits<{ close: [] }>();

const draft = ref<EngineSettings>(JSON.parse(JSON.stringify(engineUi.settings)));
const selectedId = ref<string | null>(draft.value.research[0] ?? draft.value.profiles[0]?.id ?? null);
const selected = computed(() => draft.value.profiles.find((p) => p.id === selectedId.value) ?? null);
/** 一覧の並び: 検討に使うものをその順に上へ (1 番上が主エンジン)、そのあとに残り */
const ordered = computed(() => {
  const r = draft.value.research;
  const rank = (p: EngineProfile) => (r.includes(p.id) ? r.indexOf(p.id) : r.length + draft.value.profiles.indexOf(p));
  return [...draft.value.profiles].sort((a, b) => rank(a) - rank(b));
});
const busy = ref("");
const error = ref("");
/**
 * 問い合わせ中の実行ファイル (into = 置き換える登録。無ければ新しく足す)。待っている間は、前に選んでいた登録の設定を出さない:
 * SSH 越しのエンジンなどは返事に時間がかかり、その間に前の登録の設定が見えていると「もう足せた」と見間違える。
 */
const pending = ref<{ path: string; into: string | null; seconds: number } | null>(null);
let pendingTimer = 0;
onBeforeUnmount(() => clearInterval(pendingTimer));
const known = ref<string[]>([]);
const cpus = ref(0);
const backend = engineController.backendOrNull();
/** 1 局面あたりの秒数の入力 (登録ごとに文字で持ち、保存のときに数にする) */
const seconds = ref<Record<string, string>>(Object.fromEntries(draft.value.profiles.map((p) => [p.id, p.maxSeconds ? String(p.maxSeconds) : ""])));

onMounted(async () => {
  if (!backend) {
    error.value = "この環境ではエンジンを使えません (デスクトップ版だけ)";
    return;
  }
  try {
    known.value = await backend.knownExecutables();
    cpus.value = await backend.cpuCount();
  } catch (e) {
    error.value = (e as Error).message;
  }
});

/** 実行ファイルに usi で問い合わせ、登録を作る (into があればその登録を置き換える) */
async function probe(path: string, into: EngineProfile | null): Promise<void> {
  if (!backend) return;
  busy.value = "エンジンに問い合わせ中 (usi)…";
  error.value = "";
  pending.value = { path, into: into?.id ?? null, seconds: 0 };
  clearInterval(pendingTimer);
  pendingTimer = window.setInterval(() => pending.value && pending.value.seconds++, 1000);
  try {
    const r = await backend.probe(path);
    const id = into?.id ?? newProfileId(draft.value.profiles);
    const p = profileFromInfo(path, r.info, into, id, r.optionFiles);
    if (into) draft.value.profiles = draft.value.profiles.map((q) => (q.id === id ? p : q));
    else {
      draft.value.profiles.push(p);
      if (draft.value.research.length < RESEARCH_MAX) draft.value.research.push(id);
      seconds.value[id] = "";
    }
    selectedId.value = id;
    if (!known.value.includes(path)) known.value = [path, ...known.value];
  } catch (e) {
    error.value = `申告を受け取れませんでした: ${(e as Error).message}`;
  } finally {
    busy.value = "";
    pending.value = null;
    clearInterval(pendingTimer);
  }
}

async function pick(into: EngineProfile | null): Promise<void> {
  if (!backend) return;
  const path = await backend.pickExecutable().catch((e: Error) => {
    error.value = e.message;
    return null;
  });
  if (path) await probe(path, into);
}

function duplicate(): void {
  const p = selected.value;
  if (!p) return;
  const q = duplicateProfile(p, draft.value.profiles);
  draft.value.profiles.push(q);
  seconds.value[q.id] = seconds.value[p.id] ?? "";
  selectedId.value = q.id;
}

async function remove(): Promise<void> {
  const p = selected.value;
  if (!p) return;
  if (!(await askConfirm(`「${p.label}」を一覧から消しますか？ (実行ファイルは消しません)`, "消す"))) return;
  draft.value.profiles = draft.value.profiles.filter((q) => q.id !== p.id);
  draft.value.research = draft.value.research.filter((id) => id !== p.id);
  selectedId.value = draft.value.profiles[0]?.id ?? null;
}

function inResearch(id: string): boolean {
  return draft.value.research.includes(id);
}

function setResearch(id: string, on: boolean): void {
  const ids = draft.value.research.filter((x) => x !== id);
  if (on) ids.push(id);
  draft.value.research = ids.slice(0, RESEARCH_MAX);
}

function moveResearch(id: string, dir: -1 | 1): void {
  const ids = [...draft.value.research];
  const i = ids.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  draft.value.research = ids;
}

const multipvChoices = Array.from({ length: MULTIPV_MAX }, (_, i) => i + 1);
const canMultiPv = computed(() => !!selected.value && !!multipvName(selected.value.declared));

/** 画面に出す設定 (ボタンは出さない。MultiPV・USI_Ponder は別に扱う) */
const editable = computed(() => (selected.value?.declared ?? []).filter((o) => o.type !== "button" && o.name !== "USI_Ponder" && !/^(usi_)?multipv$/i.test(o.name)));

const valueOf = (o: UsiOption): string => selected.value?.values[o.name] ?? o.default ?? "";

function setValue(o: UsiOption, raw: string): void {
  const p = selected.value;
  if (!p) return;
  const v = normalizeValue(o, raw);
  if (v === null || v === (o.default ?? "")) delete p.values[o.name];
  else p.values[o.name] = v;
}

const changed = (o: UsiOption) => !!selected.value && o.name in selected.value.values;
const override = (o: UsiOption) => (selected.value ? overriddenBy(selected.value.optionFiles, o.name) : null);

function hint(o: UsiOption): string {
  const range = o.min !== null ? ` ${o.min}〜${o.max}` : "";
  const cpu = /^threads$/i.test(o.name) && cpus.value ? `。この機械の論理 CPU: ${cpus.value} (これより大きい値は抑える)` : "";
  const ov = override(o);
  return `${o.type}${range}${cpu}${ov ? `。${ov.file} が ${ov.value} で上書きする` : ""}`;
}

function reset(): void {
  if (selected.value) selected.value.values = {};
}

async function save(): Promise<void> {
  for (const p of draft.value.profiles) {
    const raw = (seconds.value[p.id] ?? "").trim();
    const sec = raw === "" ? null : Number(raw);
    if (sec !== null && !(sec > 0)) {
      selectedId.value = p.id;
      error.value = `「${p.label}」の 1 局面あたりの秒数は正の数にしてください (空なら止めるまで)`;
      return;
    }
    p.maxSeconds = sec;
    if (!p.label.trim()) p.label = p.name;
  }
  const settings = JSON.parse(JSON.stringify(draft.value)) as EngineSettings;
  emit("close");
  await engineController.applySettings(settings);
}

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;
const dirName = (p: string) => p.slice(0, Math.max(0, p.length - baseName(p).length));
</script>

<template>
  <div class="backdrop" @pointerdown.self="emit('close')">
    <div class="dialog" @keydown.esc="emit('close')">
      <h3>エンジン設定</h3>
      <div class="body">
        <aside class="list">
          <p class="dim small">検討に使うものに ☑ (☑ の 1 番上が主エンジン。▲▼ で順を変える。最大 {{ RESEARCH_MAX }} 台)</p>
          <ul>
            <li v-for="p in ordered" :key="p.id" :class="{ selected: p.id === selectedId && !pending, off: !inResearch(p.id), waiting: pending?.into === p.id }" @click="selectedId = p.id">
              <input type="checkbox" :checked="inResearch(p.id)" :disabled="!inResearch(p.id) && draft.research.length >= RESEARCH_MAX" title="検討に使う" @click.stop @change="setResearch(p.id, ($event.target as HTMLInputElement).checked)" />
              <span class="name" :title="p.path">{{ p.label }}</span>
              <span v-if="draft.research[0] === p.id" class="dim small">主</span>
              <span v-if="inResearch(p.id)" class="order">
                <button class="tiny" title="上へ" :disabled="draft.research.indexOf(p.id) === 0" @click.stop="moveResearch(p.id, -1)">▲</button>
                <button class="tiny" title="下へ" :disabled="draft.research.indexOf(p.id) === draft.research.length - 1" @click.stop="moveResearch(p.id, 1)">▼</button>
              </span>
            </li>
            <li v-if="pending && !pending.into" class="selected waiting">
              <span class="spinner" />
              <span class="name" :title="pending.path">{{ baseName(pending.path) }}</span>
              <span class="dim small">追加中…</span>
            </li>
          </ul>
          <p v-if="!draft.profiles.length && !pending" class="dim small">まだエンジンがありません</p>
          <div class="row">
            <button :disabled="!!busy || !backend" title="実行ファイルを選んで足す" @click="pick(null)">追加…</button>
            <button :disabled="!selected" title="同じ実行ファイルを設定違いでもう 1 つ作る" @click="duplicate">複製</button>
            <button :disabled="!selected" class="danger" @click="remove">削除</button>
          </div>
          <p v-if="known.length" class="dim small">
            前に選んだ実行ファイルから足す:
            <select :disabled="!!busy" value="" @change="probe(($event.target as HTMLSelectElement).value, null); ($event.target as HTMLSelectElement).value = ''">
              <option value="" disabled>選ぶ…</option>
              <option v-for="k in known" :key="k" :value="k">{{ baseName(k) }}</option>
            </select>
          </p>
        </aside>

        <div class="editor">
          <p v-if="error" class="err small" role="alert">{{ error }}</p>
          <div v-if="pending" class="waiting-pane" role="status" aria-live="polite">
            <p class="waiting-title"><span class="spinner" />{{ pending.into ? "エンジンの返事を待っています" : "エンジンを追加しています" }}… {{ pending.seconds }} 秒</p>
            <p class="path selectable"><span class="dim">{{ dirName(pending.path) }}</span>{{ baseName(pending.path) }}</p>
          </div>
          <p v-else-if="!selected" class="dim">左の「追加…」で USI エンジン (やねうら王など) の実行ファイルを選びます。ラッパーのスクリプト (.sh / .command / .bat) もそのまま選べます。</p>
          <template v-else>
            <div class="kv">
              <span class="k">表示名</span>
              <input v-model="selected.label" type="text" :placeholder="selected.name" title="検討欄や一覧に出す名前。同じ実行ファイルを設定違いで使うときに見分ける" />
              <span class="k">実行ファイル</span>
              <span class="path selectable" :title="selected.path"><span class="dim">{{ dirName(selected.path) }}</span>{{ baseName(selected.path) }}</span>
              <span class="k">エンジン</span>
              <span class="engine-name">{{ selected.name }}<span v-if="selected.declared.length" class="dim small"> (申告した設定 {{ selected.declared.length }})</span></span>
            </div>
            <div class="row actions">
              <button class="small" :disabled="!!busy" title="別の実行ファイルに替える (表示名と設定はできるだけ引き継ぐ)" @click="pick(selected)">実行ファイルを選び直す…</button>
              <button class="small" :disabled="!!busy" title="もう一度 usi を送って、名前・設定・フォルダの設定ファイルを読み直す (エンジンを入れ替えたときなど)" @click="probe(selected.path, selected)">申告を読み直す</button>
            </div>

            <fieldset>
              <legend>検討</legend>
              <div class="grid2">
                <span class="k">読み筋の数 (MultiPV)</span>
                <span class="row tight">
                  <select v-model.number="selected.multipv" :disabled="!canMultiPv">
                    <option v-for="n in multipvChoices" :key="n" :value="n">{{ n }}</option>
                  </select>
                  <span v-if="!canMultiPv" class="dim small">このエンジンは MultiPV を申告していません</span>
                </span>
                <span class="k">1 局面あたりの秒数</span>
                <span class="row tight">
                  <input v-model="seconds[selected.id]" type="number" min="1" step="1" placeholder="止めるまで" />
                  <span class="dim small">時間が来たら止める (結果は残る)。空なら止めるまで考え続ける</span>
                </span>
                <span class="k">エンジンの定跡</span>
                <label class="row tight"><input v-model="selected.ownBookOff" type="checkbox" /> 切る (USI_OwnBook / OwnBook = false)</label>
              </div>
            </fieldset>

            <div v-if="selected.optionFiles.length" class="files">
              <strong class="small">フォルダに設定ファイルがあります</strong>
              <span class="dim small">やねうら王はこのファイルの値で、ここで設定した値を上書きします (下の一覧にも印を付けています)。</span>
              <ul>
                <li v-for="f in selected.optionFiles" :key="f.file">
                  <code>{{ f.file }}</code>
                  <span class="dim">: {{ f.entries.map((e) => `${e.name} ${e.value}`).join(" / ") || "(読める行がありません)" }}</span>
                </li>
              </ul>
            </div>

            <fieldset class="options">
              <legend>
                USI オプション
                <span class="dim small">変えた行は ●</span>
                <button class="small" :disabled="!Object.keys(selected.values).length" title="すべて申告の既定値に戻す" @click="reset">既定に戻す</button>
              </legend>
              <div class="grid">
                <template v-for="o in editable" :key="o.name">
                  <span class="oname" :class="{ changed: changed(o) }" :title="hint(o)">{{ o.name }}</span>
                  <span class="row tight">
                    <select v-if="o.type === 'check'" :value="valueOf(o)" @change="setValue(o, ($event.target as HTMLSelectElement).value)">
                      <option value="true">true</option>
                      <option value="false">false</option>
                    </select>
                    <select v-else-if="o.type === 'combo'" :value="valueOf(o)" @change="setValue(o, ($event.target as HTMLSelectElement).value)">
                      <option v-for="v in o.vars" :key="v" :value="v">{{ v }}</option>
                    </select>
                    <input
                      v-else-if="o.type === 'spin'"
                      type="number"
                      :value="valueOf(o)"
                      :min="o.min ?? undefined"
                      :max="o.max ?? undefined"
                      step="1"
                      @change="setValue(o, ($event.target as HTMLInputElement).value)"
                    />
                    <input v-else type="text" :value="valueOf(o)" :placeholder="o.default ?? ''" @change="setValue(o, ($event.target as HTMLInputElement).value)" />
                    <span v-if="override(o)" class="override small" :title="`${override(o)!.file} に書かれている値。エンジンはこちらを使う`">← {{ override(o)!.file }}: {{ override(o)!.value }}</span>
                  </span>
                </template>
              </div>
              <p v-if="!editable.length" class="dim small">申告された設定はありません</p>
            </fieldset>
          </template>
        </div>
      </div>

      <div class="buttons">
        <span class="grow" />
        <button @click="emit('close')">やめる</button>
        <button class="primary" :disabled="!!busy" @click="save">保存</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.backdrop {
  position: fixed;
  inset: 0;
  z-index: 30;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.5);
}
.dialog {
  /* 高さは固定 (設定の数で窓の大きさが変わらないように)。右の編集の中だけがスクロールする */
  width: min(900px, calc(100vw - 32px));
  height: min(720px, calc(100vh - 32px));
  display: flex;
  flex-direction: column;
  padding: 14px 16px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
}
h3 {
  margin: 0 0 8px;
}
.body {
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  gap: 14px;
  min-height: 0;
  flex: 1;
}
.list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
}
.list ul {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 40vh;
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--panel-2);
}
.list li {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 6px;
  cursor: pointer;
  border-bottom: 1px solid var(--grid);
}
.list li.selected {
  background: color-mix(in srgb, var(--accent) 22%, var(--panel-2));
}
.list li.off .name {
  color: var(--text-dim);
}
.list .name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.order {
  display: flex;
  gap: 2px;
}
button.tiny {
  padding: 0 3px;
  font-size: 9px;
  line-height: 14px;
}
.list select {
  max-width: 100%;
  margin-top: 2px;
}
.editor {
  min-width: 0;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 4px 6px 4px 2px;
}
.kv {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 8px 12px;
  align-items: center;
  margin: 2px 0 8px;
}
.kv input {
  height: 26px;
  padding: 0 6px;
}
.actions {
  margin-bottom: 10px;
}
.engine-name {
  font-size: 12px;
}
.k {
  color: var(--text-dim);
  white-space: nowrap;
  font-size: 12px;
}
.path {
  /* 全部見えるように折り返す (長いパスは 2〜3 行になる) */
  word-break: break-all;
  line-height: 1.4;
  font-size: 12px;
}
.files {
  margin: 0 0 8px;
  padding: 6px 8px;
  border-left: 3px solid var(--notice);
  background: var(--panel-3);
  font-size: 12px;
}
.files strong {
  margin-right: 6px;
}
.files ul {
  margin: 4px 0 0;
  padding-left: 16px;
}
.files code {
  color: var(--notice);
}
fieldset {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 8px 0;
  border: 1px solid var(--border);
  border-radius: 4px;
}
legend {
  display: flex;
  align-items: center;
  gap: 6px;
}
.row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.row.tight {
  min-width: 0;
}
.grid2 {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 6px 12px;
  align-items: center;
}
.grid {
  display: grid;
  grid-template-columns: minmax(10em, auto) 1fr;
  gap: 3px 10px;
  align-items: center;
  padding-right: 4px;
}
.grid input,
.grid select {
  min-width: 0;
  width: 12em;
  height: 22px;
  padding: 0 4px;
}
.oname {
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.oname.changed {
  color: var(--accent);
}
.oname.changed::after {
  content: " ●";
  font-size: 9px;
}
.override {
  color: var(--notice);
}
.dim {
  color: var(--text-dim);
}
.err {
  color: var(--warn);
}
/* 問い合わせ中: 前の登録の設定の代わりに出す */
.waiting-pane {
  padding: 28px 16px;
  border: 1px dashed var(--border);
  border-radius: 6px;
  text-align: center;
}
.waiting-title {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin: 0 0 10px;
  font-size: 14px;
  font-weight: 700;
}
.waiting-pane p {
  margin: 6px 0 0;
}
li.waiting .name {
  font-style: italic;
}
.spinner {
  flex: none;
  width: 12px;
  height: 12px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: engine-wait 0.8s linear infinite;
}
@keyframes engine-wait {
  to {
    transform: rotate(360deg);
  }
}
.small {
  font-size: 12px;
}
button.small {
  font-size: 11px;
  padding: 1px 6px;
}
input[type="number"] {
  width: 7em;
}
.buttons {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
}
.grow {
  flex: 1;
}
.primary {
  border-color: var(--accent);
}
button.danger {
  border-color: #8a3a4c;
}
</style>
