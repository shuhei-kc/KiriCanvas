<script setup lang="ts">
// 前例 (左) と候補手 (右)。旧 KiriCompass の下段と同じ並び。検討欄を出している間は候補手の表に「エンジン」の列が出て広がる。
import { computed } from "vue";
import CandidateList from "./CandidateList.vue";
import { engineUi } from "./engine";
import PrecedentList from "./PrecedentList.vue";

const candidatesWidth = computed(() => (engineUi.open ? "392px" : "336px"));
</script>

<template>
  <div class="references" :style="{ '--candidates': candidatesWidth }">
    <PrecedentList />
    <CandidateList />
  </div>
</template>

<style scoped>
.references {
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--candidates, 336px);
  height: 100%;
  min-height: 0;
  border-top: 1px solid var(--border);
}
.references > :last-child {
  border-left: 2px solid var(--grid-selected);
}
@media (max-width: 900px) {
  .references {
    grid-template-columns: 1fr;
  }
  .references > :first-child {
    height: 240px;
  }
  .references > :last-child {
    height: 240px;
    border-left: 0;
    border-top: 2px solid var(--grid-selected);
  }
}
</style>
