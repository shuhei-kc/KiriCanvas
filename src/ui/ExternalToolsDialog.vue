<script setup lang="ts">
// 外部ツールの登録 (デスクトップ版だけ): 実行ファイルを選んで足す・表示名と種別 (1 回きり / 追従) を変える・並べ替える・外す。
// 1 回きりのツールの最初のものは Ctrl/⌘+B でも呼べる (仮の割り当て)。渡すもの・受け取るものは下の説明のとおり。
import { ref } from "vue";
import { type ExternalTool, MAX_TOOLS, type ToolKind, addTool, updateTools } from "../platform/tools";
import { toolsUi } from "./tools";

const emit = defineEmits<{ close: [] }>();
const error = ref("");
const busy = ref(false);
/** 表示名の入力中の値 (確定は入力欄を離れたとき・Enter) */
const names = ref<Record<string, string>>(Object.fromEntries(toolsUi.list.map((t) => [t.id, t.name])));

async function apply(list: ExternalTool[]): Promise<void> {
  busy.value = true;
  error.value = "";
  try {
    toolsUi.list = await updateTools(list.map((t) => ({ id: t.id, name: names.value[t.id] ?? t.name, kind: t.kind })));
    names.value = Object.fromEntries(toolsUi.list.map((t) => [t.id, t.name]));
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}

async function add(): Promise<void> {
  busy.value = true;
  error.value = "";
  try {
    toolsUi.list = await addTool();
    for (const t of toolsUi.list) names.value[t.id] ??= t.name;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}

function move(i: number, d: -1 | 1): void {
  const list = [...toolsUi.list];
  const j = i + d;
  if (j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  void apply(list);
}

const remove = (i: number) => void apply(toolsUi.list.filter((_, k) => k !== i));
const rename = () => void apply(toolsUi.list);
const setKind = (i: number, kind: string) => void apply(toolsUi.list.map((t, k) => (k === i ? { ...t, kind: kind as ToolKind } : t)));
</script>

<template>
  <div class="backdrop" @pointerdown.self="emit('close')">
    <div class="dialog" role="dialog" aria-modal="true" aria-label="外部ツール" @keydown.esc="emit('close')">
      <h3>外部ツール</h3>
      <p class="dim">
        登録したプログラムに、局面までの手順を渡して実行します。ツリーのノードを右クリックするとそのノードまで、
        <kbd>Ctrl/⌘+B</kbd> は 1 回きりのツールの最初のものに、いまの局面までの棋譜を渡します。
        「追従」にしたツールは動かし続け、出してくる局面に棋譜を合わせ続けます (右クリックの「追従: 名前」で始め、棋譜欄の見出しで止めます。動かせるのは 1 つ)。
      </p>
      <ul class="list">
        <li v-for="(t, i) in toolsUi.list" :key="t.id">
          <span class="no">{{ i + 1 }}</span>
          <input v-model="names[t.id]" :aria-label="`${i + 1} つ目の表示名`" maxlength="60" :disabled="busy" @change="rename" @keydown.enter="rename" />
          <select :value="t.kind" :aria-label="`${i + 1} つ目の種別`" :disabled="busy" title="1 回きり: 終わるまで待って結果を出す / 追従: 動かし続けて、出てくる局面に棋譜を合わせる" @change="setKind(i, ($event.target as HTMLSelectElement).value)">
            <option value="once">1 回きり</option>
            <option value="follow">追従</option>
          </select>
          <span class="path" :title="t.path">{{ t.path }}</span>
          <button class="icon" title="上へ" aria-label="上へ" :disabled="busy || i === 0" @click="move(i, -1)">↑</button>
          <button class="icon" title="下へ" aria-label="下へ" :disabled="busy || i === toolsUi.list.length - 1" @click="move(i, 1)">↓</button>
          <button class="icon" title="外す (実行ファイルは消さない)" aria-label="外す" :disabled="busy" @click="remove(i)">×</button>
        </li>
        <li v-if="!toolsUi.list.length" class="dim">まだ登録していません</li>
      </ul>
      <p class="dim small">
        渡すもの: 標準入力に USI の 1 行 (<code>position startpos moves …</code>。開始局面が平手でなければ <code>position sfen … moves …</code>)、
        環境変数 <code>KIRICANVAS_USI</code> に同じもの、<code>KIRICANVAS_SFEN</code> にその局面の SFEN。コマンドラインには何も足しません。
        作業フォルダは実行ファイルのフォルダです。標準出力の最初の行を知らせ欄に出します (0 以外で終わったら失敗、30 秒で止めます)。<br />
        受け取るもの: 標準出力の <code>position …</code> の行 (渡すものと同じ形。局面の全体)。1 回きりのツールは 2 行目以降の最後の行を棋譜にします。
        追従のツールは行が出るたびに棋譜を合わせ (時間切れなし)、定跡に足すかは「盤の手をツリーに追加」に従います。
      </p>
      <p v-if="error" class="err small" role="alert">{{ error }}</p>
      <div class="buttons">
        <button :disabled="busy || toolsUi.list.length >= MAX_TOOLS" @click="add">追加…</button>
        <span class="grow" />
        <button class="primary" @click="emit('close')">閉じる</button>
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
  width: min(720px, calc(100vw - 32px));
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
  margin: 8px 0 0;
}
.err {
  color: var(--warn);
}
.list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.list li {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 0;
}
.no {
  width: 1.5em;
  text-align: right;
  color: var(--text-dim);
}
.list input {
  width: 14em;
}
.path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-dim);
  font-size: 12px;
}
.buttons {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}
.grow {
  flex: 1;
}
.primary {
  border-color: var(--accent);
}
</style>
