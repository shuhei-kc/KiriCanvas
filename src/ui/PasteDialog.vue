<script setup lang="ts">
// 貼り付けた棋譜を棋譜 (履歴) にする。定跡に入れるのは棋譜欄の「定跡に反映」。
// クリップボードは読みに行かない (ブラウザの「貼り付け」の確認が挟まるため)。開いたら Ctrl/⌘+V で貼る。
import { onMounted, ref } from "vue";
import { askConfirm } from "./confirm";
import { session } from "./session";

const emit = defineEmits<{ close: [] }>();
const text = ref("");
const allBranches = ref(true);
const area = ref<HTMLTextAreaElement>();

onMounted(() => area.value?.focus());

async function load(): Promise<void> {
  emit("close");
  await session.value.loadRecord(text.value, allBranches.value, askConfirm);
}
</script>

<template>
  <div class="backdrop" @pointerdown.self="emit('close')">
    <div class="dialog" @keydown.esc="emit('close')">
      <h3>棋譜を貼り付け</h3>
      <p class="dim">
        KIF / KI2 / CSA / USI (position … moves …) を貼り付けてください。棋譜欄に読み込みます。
        局面だけ (SFEN) なら、ツリーのその局面を選びます。この窓を開かずに Ctrl/⌘+V でも貼り付けられます。
      </p>
      <textarea ref="area" v-model="text" rows="14" spellcheck="false" />
      <label><input v-model="allBranches" type="checkbox" /> 分岐もすべて定跡に反映する (外すと本線だけ)</label>
      <div class="buttons">
        <button @click="emit('close')">戻る</button>
        <button class="primary" :disabled="!text.trim()" @click="load">棋譜にする</button>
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
  width: min(640px, calc(100vw - 32px));
  padding: 14px 16px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
}
h3 {
  margin: 0 0 6px;
}
.dim {
  color: var(--text-dim);
  margin: 0 0 8px;
}
textarea {
  width: 100%;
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
