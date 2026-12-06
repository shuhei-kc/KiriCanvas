<script setup lang="ts">
// バージョン情報。いまは名前・バージョン・ライセンスだけ (ショートカットの一覧などは、決まってからここに足す)。
// ライセンスの一覧 (licenses/LICENSES.txt) はビルドのときに tools/third-party-licenses.ts が作る。
import { onMounted, ref } from "vue";
import { buildInfo } from "../platform/buildInfo";
import { isDesktop } from "../platform/desktop";

const emit = defineEmits<{ close: [] }>();
const close = ref<HTMLButtonElement>();
const kind = isDesktop() ? "デスクトップ版" : "ブラウザ版";
const build = [buildInfo.commit, buildInfo.built].filter(Boolean).join("、");
const licenses = ref<string | null>(null);

async function toggleLicenses() {
  if (licenses.value !== null) {
    licenses.value = null;
    return;
  }
  licenses.value = "読み込み中…";
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}licenses/LICENSES.txt`);
    const text = await res.text();
    // 開発サーバーには無い (無いパスには index.html が返る)
    licenses.value = res.ok && !/^\s*<!doctype html/i.test(text) ? text : "一覧はビルドしたときに作られる (npm run build)。";
  } catch {
    licenses.value = "一覧を読み込めなかった。";
  }
}

onMounted(() => close.value?.focus());
</script>

<template>
  <div class="backdrop" @pointerdown.self="emit('close')">
    <div class="dialog" :class="{ wide: licenses !== null }" role="dialog" aria-modal="true" aria-label="バージョン情報" @keydown.esc="emit('close')">
      <h3>KiriCanvas</h3>
      <dl>
        <dt>バージョン</dt>
        <dd class="selectable">{{ buildInfo.version || "—" }}<span v-if="build" class="dim"> ({{ build }})</span></dd>
        <dt>種類</dt>
        <dd>{{ kind }}</dd>
        <dt>ライセンス</dt>
        <dd>MIT</dd>
      </dl>
      <p class="dim small">
        駒の文字: 佑字朴 (Yuji Boku) © The Yuji Project Authors。UI フォント: BIZ UDゴシック © The BIZ UDGothic Project Authors
        (いずれも SIL Open Font License 1.1)。
      </p>
      <pre v-if="licenses !== null" class="licenses selectable">{{ licenses }}</pre>
      <div class="buttons">
        <button :aria-expanded="licenses !== null" @click="toggleLicenses">{{ licenses === null ? "ライセンスの一覧" : "一覧を閉じる" }}</button>
        <button ref="close" class="primary" @click="emit('close')">閉じる</button>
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
  display: flex;
  flex-direction: column;
  width: min(440px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  padding: 14px 16px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
}
.dialog.wide {
  width: min(720px, calc(100vw - 32px));
}
h3 {
  margin: 0 0 10px;
}
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 14px;
  margin: 0 0 10px;
}
dt {
  color: var(--text-dim);
}
dd {
  margin: 0;
}
.dim {
  color: var(--text-dim);
}
.small {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
}
.licenses {
  flex: 1 1 auto;
  min-height: 0;
  height: 60vh;
  margin: 10px 0 0;
  padding: 8px;
  overflow: auto;
  font: inherit;
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.buttons {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}
.primary {
  border-color: var(--accent);
}
</style>
