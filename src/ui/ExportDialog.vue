<script setup lang="ts">
// やねうら王の定跡に書き出す。手番 (先手番の局面だけ・後手番だけ・両方) と形式を選ぶ。
// 作業フォルダがあれば: 形式の既定は設定どおり、保存先は書き出し先から選び始める。
// 名前の規則があり、定跡の名前が合えば、手番の既定は名前の手番 (名前はそのまま、拡張子だけ替える)。
import { ref } from "vue";
import { DEFAULT_UNKNOWN_DEPTH, type ExportSide, type YaneFormat, exportYaneuraOu } from "../core/formats/yaneExport";
import { saveExportFile } from "../platform/files";
import { notify, session, ui } from "./session";
import { nameInfo, work, workActive } from "./workFolder";

const emit = defineEmits<{ close: [] }>();
const fromName = nameInfo(session.value.name);
const side = ref<ExportSide>(fromName?.side ?? "both");
const format = ref<YaneFormat>(workActive() ? work.settings.exportFormat : "db");
const SIDE_LABEL = { black: "先手番の局面だけ", white: "後手番の局面だけ", both: "両方" } as const;
// 深さ: 作業フォルダがあればその設定、無ければ既定 (分からない手は 32、上書きしない)
const unknownDepth = workActive() ? work.settings.unknownDepth : DEFAULT_UNKNOWN_DEPTH;
const depthOverride = workActive() ? work.settings.depthOverride : null;

function suggestedName(): string {
  const base = session.value.name.replace(/\.sbk$/i, "");
  // 名前の手番のまま書き出すなら、名前はそのまま (優先度・手番が名前に残る)
  const tag = fromName?.side === side.value || side.value === "both" ? "" : side.value === "black" ? "_先手" : "_後手";
  return `${base}${tag}.${format.value}`;
}

async function run(): Promise<void> {
  emit("close");
  ui.busy = "書き出し中…";
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  try {
    const r = exportYaneuraOu(session.value.book, { side: side.value, format: format.value, unknownDepth, depthOverride });
    ui.busy = "";
    const saved = await saveExportFile(r.bytes, suggestedName(), format.value, workActive() ? work.settings.exportDir : undefined);
    if (saved) {
      const unknown = r.depthUnknown && depthOverride === null ? `。深さの分からない手 ${r.depthUnknown} は深さ ${unknownDepth}` : "";
      notify(`${saved} に書き出しました (局面 ${r.positions}・手 ${r.moves}${unknown})`);
    }
  } catch (e) {
    notify(`書き出せませんでした: ${(e as Error).message}`, "error");
  } finally {
    ui.busy = "";
  }
}
</script>

<template>
  <div class="backdrop" @pointerdown.self="emit('close')">
    <div class="dialog" @keydown.esc="emit('close')">
      <h3>やねうら王の定跡に書き出す</h3>
      <fieldset>
        <legend>手番<span v-if="fromName?.side" class="dim small"> (名前から: {{ SIDE_LABEL[fromName.side] }})</span></legend>
        <label><input v-model="side" type="radio" value="black" /> 先手 (先手番の局面だけ)</label>
        <label><input v-model="side" type="radio" value="white" /> 後手 (後手番の局面だけ)</label>
        <label><input v-model="side" type="radio" value="both" /> 両方</label>
      </fieldset>
      <fieldset>
        <legend>形式</legend>
        <label><input v-model="format" type="radio" value="db" /> .db (テキスト。YANEURAOU-DB2016)</label>
        <label><input v-model="format" type="radio" value="ybb" /> .ybb (バイナリ)</label>
      </fieldset>
      <p class="dim small">
        重み 0 (無効) の手は書きません。出現数は重み、評価値・深さは指した先の局面の解析結果。
      </p>
      <p class="dim small">
        深さ: {{ depthOverride === null ? `記録どおり。分からない手 (解析結果が無い、記録の深さが 0) は ${unknownDepth}` : `すべて ${depthOverride}` }}{{
          workActive() ? " (作業フォルダの設定)" : ""
        }}
      </p>
      <div class="buttons">
        <button @click="emit('close')">戻る</button>
        <button class="primary" @click="run">書き出す</button>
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
  width: min(480px, calc(100vw - 32px));
  padding: 14px 16px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
}
h3 {
  margin: 0 0 8px;
}
fieldset {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0 0 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.dim {
  color: var(--text-dim);
}
.small {
  font-size: 12px;
}
.buttons {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 10px;
}
.primary {
  border-color: var(--accent);
}
</style>
