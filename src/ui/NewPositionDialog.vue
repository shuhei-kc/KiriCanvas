<script setup lang="ts">
// 局面を指定して新規: 貼り付けた局面 (SFEN) を開始局面にした、空の定跡を新しいタブで開く。
// 指定局面戦や駒落ちなど、平手の初期局面以外から定跡を作り始めるための入口。
// クリップボードは読みに行かない (ブラウザの「貼り付け」の確認が挟まるため)。開いたら Ctrl/⌘+V で貼る。
import { computed, onMounted, ref } from "vue";
import { bareSfen } from "../core/formats/sfenText";

const emit = defineEmits<{ close: []; create: [sfen: string] }>();
const text = ref("");
const area = ref<HTMLTextAreaElement>();
const sfen = computed(() => bareSfen(text.value));
const problem = computed(() => {
  if (!text.value.trim() || sfen.value) return "";
  return /\bmoves\s+\S/.test(text.value) ? "指し手 (moves …) の付いたものは使えません。局面だけを貼ってください" : "局面として読めません";
});

onMounted(() => area.value?.focus());

function create(): void {
  if (sfen.value) emit("create", sfen.value);
}
</script>

<template>
  <div class="backdrop" @pointerdown.self="emit('close')">
    <div class="dialog" role="dialog" aria-modal="true" aria-label="局面を指定して新規" @keydown.esc="emit('close')">
      <h3>局面を指定して新規</h3>
      <p class="dim">開始局面にする局面を SFEN で貼り付けます。その局面から始まる空の定跡を、新しいタブで開きます。</p>
      <textarea ref="area" v-model="text" rows="3" spellcheck="false" placeholder="lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1" @keydown.enter.prevent="create" />
      <p class="dim small">「position sfen …」「sfen …」「startpos」の形でも読めます。手数は省けます (1 手目になります)。</p>
      <p v-if="problem" class="err small" role="alert">{{ problem }}</p>
      <div class="buttons">
        <button @click="emit('close')">やめる</button>
        <button class="primary" :disabled="!sfen" @click="create">この局面から始める</button>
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
.small {
  font-size: 12px;
  margin: 6px 0 0;
}
.err {
  color: var(--warn);
  margin: 6px 0 0;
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
