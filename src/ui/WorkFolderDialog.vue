<script setup lang="ts">
// 作業フォルダ: 選ぶ・切り替える・外す、フォルダの定跡の一覧 (開く)、名前の規則と書き出しの設定、まとめて書き出す。
import { computed, ref, watch } from "vue";
import { Book } from "../core/book/book";
import { exportYaneuraOu } from "../core/formats/yaneExport";
import { type BatchItem, otherFormatLeftovers, planBatch } from "../core/workFolder/batch";
import { EXAMPLE_NAMING, compareByName, parseNaming, readName } from "../core/workFolder/naming";
import { DEFAULT_EXPORT_DIR, SETTINGS_PATH, type WorkSettings, isDepth, isInsidePath } from "../core/workFolder/settings";
import { isDesktop } from "../platform/desktop";
import { exportDirNames, folderFileHandle, readFolderBook, sameFile, writeExportFile } from "../platform/workFolder";
import { askConfirm } from "./confirm";
import { notify, ui } from "./session";
import { tabs } from "./tabs";
import {
  forgetWorkFolder,
  grantWorkFolder,
  namingRule,
  pickWorkFolder,
  refreshWorkFolder,
  saveWorkSettings,
  switchWorkFolder,
  work,
} from "./workFolder";

const emit = defineEmits<{ close: []; open: [rel: string] }>();

const SIDE_LABEL = { black: "先手番の局面だけ", white: "後手番の局面だけ", both: "両方" } as const;

// ---- 設定 (保存するまでは下書き) ----
const draft = ref<WorkSettings>({ ...work.settings });
watch(
  () => work.settings,
  (s) => (draft.value = { ...s }),
);
const namingText = computed({
  get: () => draft.value.naming ?? "",
  set: (v: string) => (draft.value = { ...draft.value, naming: v.trim() ? v.trim() : null }),
});
const namingError = computed(() => {
  if (!draft.value.naming) return "";
  const r = parseNaming(draft.value.naming);
  return typeof r === "string" ? r : "";
});
const dirError = computed(() => (isInsidePath(draft.value.exportDir.trim()) ? "" : "作業フォルダの中の相対パスで書いてください"));
const overriding = computed({
  get: () => draft.value.depthOverride !== null,
  set: (on: boolean) => (draft.value = { ...draft.value, depthOverride: on ? draft.value.unknownDepth : null }),
});
const depthError = computed(() =>
  isDepth(draft.value.unknownDepth) && (draft.value.depthOverride === null || isDepth(draft.value.depthOverride)) ? "" : "深さは 0〜65535 の整数です",
);
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(work.settings));

async function saveDraft(): Promise<void> {
  if (namingError.value || dirError.value || depthError.value) return;
  if (await saveWorkSettings({ ...draft.value, exportDir: draft.value.exportDir.trim() || DEFAULT_EXPORT_DIR })) notify(`${SETTINGS_PATH} に保存しました`);
}

// ---- 定跡の一覧 (名前の規則があれば、その順) ----
const rows = computed(() => {
  const rule = namingRule();
  return work.books
    .map((b) => {
      const fileName = b.rel.split("/").pop()!;
      return { ...b, fileName, info: rule ? readName(rule, fileName) : null };
    })
    .sort((a, b) => compareByName(a, b) || (a.rel < b.rel ? -1 : 1));
});

// ---- まとめて書き出す ----
const plan = computed(() => {
  const rule = namingRule();
  return rule ? planBatch(work.books.map((b) => b.rel), rule, work.settings.exportFormat) : null;
});

interface Result {
  item: BatchItem;
  positions?: number;
  moves?: number;
  depthUnknown?: number;
  issues?: number;
  error?: string;
}
const results = ref<Result[] | null>(null);
const leftovers = ref<string[]>([]);

const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

/** 保存していない変更があるタブのうち、書き出す定跡を開いているもの */
async function unsavedTabsOf(items: readonly BatchItem[]): Promise<string[]> {
  const names: string[] = [];
  for (const item of items) {
    const book = work.books.find((b) => b.rel === item.rel);
    const handle = await folderFileHandle(item.rel);
    for (const t of tabs.value) {
      if (!t.modified || !t.file) continue;
      const same = t.file.path ? t.file.path === book?.path : await sameFile(t.file.handle, handle);
      if (same) names.push(t.name);
    }
  }
  return names;
}

async function runBatch(): Promise<void> {
  const p = plan.value;
  if (!p?.items.length) return;
  const { exportDir: dir, exportFormat: format } = work.settings;
  const unsaved = await unsavedTabsOf(p.items);
  if (unsaved.length && !(await askConfirm(`保存していない変更があるタブ: ${unsaved.join("、")}。ファイルに保存されている中身を書き出します。`, "書き出す"))) return;
  const out: Result[] = [];
  try {
    for (const [k, item] of p.items.entries()) {
      ui.busy = `書き出し中… (${k + 1}/${p.items.length}) ${item.out}`;
      await frame();
      try {
        const { bytes } = await readFolderBook(item.rel);
        const book = Book.fromSbkBytes(bytes);
        const r = exportYaneuraOu(book, { side: item.side, format, unknownDepth: work.settings.unknownDepth, depthOverride: work.settings.depthOverride });
        await writeExportFile(dir, item.out, r.bytes);
        out.push({ item, positions: r.positions, moves: r.moves, depthUnknown: r.depthUnknown, issues: book.loadIssues.length });
      } catch (e) {
        out.push({ item, error: (e as Error).message });
      }
    }
    leftovers.value = otherFormatLeftovers(p.items, format, await exportDirNames(dir).catch(() => []));
  } finally {
    ui.busy = "";
  }
  results.value = out;
  const failed = out.filter((r) => r.error).length;
  notify(`${dir}/ に ${out.length - failed} 件書き出しました${failed ? ` (書き出せなかったもの ${failed} 件)` : ""}`);
}

/** 前に選んだフォルダのうち、いまの作業フォルダ以外 (いまのものは先頭に置いてある) */
const otherRecent = computed(() => (work.folder.current ? work.folder.recent.slice(1) : work.folder.recent));

const fmtSize = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
</script>

<template>
  <div class="backdrop" @pointerdown.self="emit('close')">
    <div class="dialog" @keydown.esc="emit('close')">
      <h3>作業フォルダ</h3>

      <template v-if="!work.folder.current">
        <p class="dim small">
          作業フォルダを選ぶと、開く・保存・書き出しがそのフォルダから始まり、フォルダの定跡をここから開けます。
          使わなければ、いままでどおりファイル単体で扱えます。
        </p>
        <div class="row">
          <button class="primary" @click="pickWorkFolder">フォルダを選ぶ…</button>
        </div>
      </template>

      <template v-else-if="work.folder.needsPermission">
        <p>「{{ work.folder.current }}」を使うには、もう一度許可が要ります (ブラウザが聞きます)。</p>
        <div class="row">
          <button class="primary" @click="grantWorkFolder">「{{ work.folder.current }}」を使う</button>
          <button @click="pickWorkFolder">別のフォルダ…</button>
          <button @click="forgetWorkFolder">作業フォルダを外す</button>
        </div>
      </template>

      <template v-else-if="work.folder.missing">
        <p>「{{ work.folder.current }}」が見つかりません (外付けのディスクを外したなど)。</p>
        <div class="row">
          <button @click="pickWorkFolder">別のフォルダ…</button>
          <button @click="forgetWorkFolder">作業フォルダを外す</button>
        </div>
      </template>

      <template v-else>
        <div class="row">
          <strong class="folder">{{ work.folder.current }}</strong>
          <button @click="refreshWorkFolder">読み直す</button>
          <button @click="pickWorkFolder">別のフォルダ…</button>
          <button title="ファイル単体の使い方に戻る (前に選んだものとしては覚えておく)" @click="forgetWorkFolder">外す</button>
        </div>

        <section>
          <h4>定跡 <span class="dim small">({{ work.books.length }}{{ work.loading ? "、読み込み中…" : "" }})</span></h4>
          <div class="books">
            <table v-if="rows.length">
              <thead>
                <tr>
                  <th>名前</th>
                  <th v-if="namingRule()">優先度</th>
                  <th v-if="namingRule()">手番</th>
                  <th class="num">大きさ</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="b in rows" :key="b.rel" :class="{ unnamed: namingRule() && !b.info }" title="開く" @click="emit('open', b.rel)">
                  <td>{{ b.rel }}</td>
                  <td v-if="namingRule()" class="num">{{ b.info?.priority ?? "" }}</td>
                  <td v-if="namingRule()">{{ b.info?.side ? SIDE_LABEL[b.info.side] : "" }}</td>
                  <td class="num dim">{{ fmtSize(b.size) }}</td>
                </tr>
              </tbody>
            </table>
            <p v-else class="dim small">.sbk がありません</p>
          </div>
        </section>

        <section>
          <h4>設定 <span class="dim small">({{ SETTINGS_PATH }}。この作業フォルダだけに効く)</span></h4>
          <p v-for="m in work.settingsProblems" :key="m" class="warn small">設定ファイル: {{ m }} (その項目は既定値で扱います)</p>
          <label class="field">
            名前の規則
            <input v-model.lazy="namingText" placeholder="使わない" spellcheck="false" />
            <button title="規則の例: <3桁の優先度>_<b/w/x>_<名前>" @click="namingText = EXAMPLE_NAMING">規則の例を入れる</button>
          </label>
          <p class="dim small">
            {priority} = 優先度 (小さいほど先。{priority:3} は 3 桁)、{side} = b 先手番の局面だけ / w 後手番の局面だけ / x 両方、{name} = 名前。
            書いたときだけ、名前から優先度と手番を読みます。
          </p>
          <p v-if="namingError" class="warn small">{{ namingError }}</p>
          <label class="field">
            書き出し先
            <input v-model="draft.exportDir" spellcheck="false" />
            <span class="radios">
              <label><input v-model="draft.exportFormat" type="radio" value="db" /> .db</label>
              <label><input v-model="draft.exportFormat" type="radio" value="ybb" /> .ybb</label>
            </span>
          </label>
          <p v-if="dirError" class="warn small">{{ dirError }}</p>
          <label class="field">
            深さの分からない手の深さ
            <input v-model.number="draft.unknownDepth" class="num-input" type="number" min="0" max="65535" step="1" />
            <span class="dim small">解析結果が無い、または記録の深さが 0 の手。0 にすると BookMinDepth を上げたときに使われない</span>
          </label>
          <label class="field">
            <input v-model="overriding" type="checkbox" />
            深さをすべて上書きする
            <input v-if="draft.depthOverride !== null" v-model.number="draft.depthOverride" class="num-input" type="number" min="0" max="65535" step="1" />
          </label>
          <p v-if="depthError" class="warn small">{{ depthError }}</p>
          <div class="row end">
            <button :disabled="!dirty || !!namingError || !!dirError || !!depthError" @click="saveDraft">設定を保存</button>
          </div>
        </section>

        <section>
          <h4>まとめて書き出す</h4>
          <p v-if="!plan" class="dim small">名前の規則を決めると、名前の手番で書き出せます。</p>
          <template v-else>
            <p class="small">
              名前の規則に合う定跡を、手番を絞って <strong>{{ work.settings.exportDir }}/</strong> に同じ名前の
              <strong>.{{ work.settings.exportFormat }}</strong> で書き出します ({{ plan.items.length }} 件。同じ名前のファイルは置き換えます)。
              深さは{{ work.settings.depthOverride === null ? `記録どおり (分からない手は ${work.settings.unknownDepth})` : `すべて ${work.settings.depthOverride}` }}。
            </p>
            <p v-if="plan.unnamed.length" class="dim small">規則に合わない・手番が読めないので書き出さない: {{ plan.unnamed.join("、") }}</p>
            <p v-if="plan.collisions.length" class="warn small">書き出す名前がぶつかるので書き出さない: {{ plan.collisions.join("、") }}</p>
            <div class="row end">
              <span v-if="dirty" class="dim small">設定を保存してから</span>
              <button class="primary" :disabled="dirty || !plan.items.length" @click="runBatch">まとめて書き出す</button>
            </div>
            <table v-if="results" class="results">
              <tbody>
                <tr v-for="r in results" :key="r.item.rel">
                  <td>{{ r.item.out }}</td>
                  <td>{{ SIDE_LABEL[r.item.side] }}</td>
                  <td v-if="r.error" class="warn" colspan="2">書き出せませんでした: {{ r.error }}</td>
                  <template v-else>
                    <td class="num">局面 {{ r.positions! }}・手 {{ r.moves! }}</td>
                    <td class="dim small">
                      {{ r.depthUnknown ? `深さの分からない手 ${r.depthUnknown}` : "" }}{{ r.issues ? ` 読み込みの問題 ${r.issues}` : "" }}
                    </td>
                  </template>
                </tr>
              </tbody>
            </table>
            <p v-if="results && results.some((r) => r.depthUnknown)" class="dim small">
              深さの分からない手 = 指した先の局面に解析結果が無いか、記録の深さが 0 の手。
              {{ work.settings.depthOverride === null ? `深さ ${work.settings.unknownDepth} で書きました。` : "" }}
            </p>
            <p v-if="leftovers.length" class="warn small">
              書き出し先に、同じ名前のもう一方の形式が残っています: {{ leftovers.join("、") }} (両方の形式を読むツールでは古い方が混ざります)
            </p>
          </template>
        </section>
      </template>

      <section v-if="otherRecent.length">
        <h4>前に選んだフォルダ (押すと切り替える)</h4>
        <div class="row wrap">
          <button v-for="r in otherRecent" :key="r.key" :title="isDesktop() ? r.key : ''" @click="switchWorkFolder(r.key)">
            {{ r.name }}
          </button>
        </div>
      </section>

      <div class="row end">
        <button @click="emit('close')">閉じる</button>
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
  width: min(680px, calc(100vw - 32px));
  max-height: calc(100vh - 48px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 14px 16px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
}
h3 {
  margin: 0 0 8px;
}
h4 {
  margin: 12px 0 6px;
  font-size: 13px;
}
section {
  border-top: 1px solid var(--border);
  margin-top: 10px;
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 6px 0;
}
.row.wrap {
  flex-wrap: wrap;
}
.row.end {
  justify-content: flex-end;
}
.folder {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.books {
  max-height: 240px;
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--border);
  border-radius: 4px;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
th,
td {
  padding: 3px 6px;
  text-align: left;
  white-space: nowrap;
}
th {
  position: sticky;
  top: 0;
  background: var(--panel);
  color: var(--text-dim);
  font-weight: normal;
}
.books tbody tr {
  cursor: pointer;
}
.books tbody tr:hover {
  background: var(--panel-3);
}
tr.unnamed td {
  color: var(--text-dim);
}
.num {
  text-align: right;
}
.results {
  margin-top: 6px;
}
.field {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 6px 0;
  font-size: 13px;
}
.field input:not([type="radio"]):not([type="checkbox"]):not(.num-input) {
  flex: 1;
  min-width: 0;
}
.num-input {
  width: 7em;
}
.radios {
  display: flex;
  gap: 8px;
}
.dim {
  color: var(--text-dim);
}
.small {
  font-size: 12px;
}
.warn {
  color: var(--warn);
}
.primary {
  border-color: var(--accent);
}
</style>
