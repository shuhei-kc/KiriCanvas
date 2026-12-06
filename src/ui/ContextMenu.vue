<script setup lang="ts">
import { onBeforeUnmount, onMounted } from "vue";

export interface MenuItem {
  label: string;
  action?: () => void;
  disabled?: boolean;
  separator?: boolean;
}

const props = defineProps<{ x: number; y: number; items: MenuItem[] }>();
const emit = defineEmits<{ close: [] }>();

function run(item: MenuItem): void {
  if (item.disabled || !item.action) return;
  item.action();
  emit("close");
}

const onKey = (e: KeyboardEvent) => {
  if (e.key === "Escape") emit("close");
};
const onDown = (e: MouseEvent) => {
  if (!(e.target as HTMLElement).closest(".menu")) emit("close");
};
onMounted(() => {
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerdown", onDown, true);
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey, true);
  window.removeEventListener("pointerdown", onDown, true);
});

const style = {
  left: `${Math.min(props.x, window.innerWidth - 300)}px`,
  top: `${Math.min(props.y, window.innerHeight - props.items.length * 26 - 10)}px`,
};
</script>

<template>
  <ul class="menu" :style="style" @contextmenu.prevent>
    <template v-for="(item, i) in items" :key="i">
      <li v-if="item.separator" class="sep" />
      <li v-else :class="{ disabled: item.disabled }" @click="run(item)">{{ item.label }}</li>
    </template>
  </ul>
</template>

<style scoped>
.menu {
  position: fixed;
  z-index: 20;
  margin: 0;
  padding: 4px 0;
  list-style: none;
  min-width: 260px;
  background: var(--panel-2);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);
}
li {
  padding: 4px 14px;
  cursor: pointer;
  white-space: nowrap;
}
li:hover:not(.disabled):not(.sep) {
  background: var(--panel-3);
}
li.disabled {
  color: var(--text-dim);
  cursor: default;
}
li.sep {
  height: 1px;
  padding: 0;
  margin: 4px 0;
  background: var(--border);
}
</style>
