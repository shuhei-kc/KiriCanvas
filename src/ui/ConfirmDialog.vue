<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { answerConfirm, confirmState } from "./confirm";

const okButton = ref<HTMLButtonElement>();
watch(
  () => confirmState.message,
  async (m) => {
    if (!m) return;
    await nextTick();
    okButton.value?.focus();
  },
);
</script>

<template>
  <div v-if="confirmState.message" class="backdrop" @pointerdown.self="answerConfirm(false)">
    <div class="dialog" role="alertdialog" aria-modal="true" @keydown.esc="answerConfirm(false)">
      <p>{{ confirmState.message }}</p>
      <div class="buttons">
        <button id="confirm-cancel" @click="answerConfirm(false)">戻る</button>
        <button id="confirm-ok" ref="okButton" class="primary" @click="answerConfirm(true)">{{ confirmState.ok }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.5);
}
.dialog {
  width: min(440px, calc(100vw - 32px));
  padding: 14px 16px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
}
p {
  margin: 0 0 12px;
  line-height: 1.6;
  white-space: pre-line;
}
.buttons {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.primary {
  border-color: var(--accent);
}
</style>
