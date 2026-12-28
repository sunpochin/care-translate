<!--
檔案用途：具備無障礙 label、Escape 鍵快速清除與清除按鈕的搜尋輸入元件。
所在層：apps/eval-viewer/components，供 /benchmark 與 /safety 篩選列複用。
主要關聯：示範 Vue 3.4+ defineModel<string>() 雙向綁定巨集，消除手寫 modelValue prop 與 update:modelValue emit 樣板碼。
-->
<script setup lang="ts">
const modelValue = defineModel<string>({ required: true })

withDefaults(
  defineProps<{
    id: string
    label: string
    placeholder?: string
  }>(),
  {
    placeholder: "輸入原文、ID 或備註關鍵字…"
  }
)
</script>

<template>
  <div class="w-full">
    <label :for="id" class="mb-1 block text-xs font-semibold text-slate-700">
      {{ label }}
    </label>
    <div class="relative">
      <input
        :id="id"
        v-model="modelValue"
        type="search"
        :placeholder="placeholder"
        class="w-full rounded-xl border border-slate-300 bg-white py-2 pl-3 pr-14 text-sm text-slate-900 placeholder:text-slate-400 focus:border-teal-700"
        @keydown.escape="modelValue = ''"
      >
      <button
        v-if="modelValue.length > 0"
        type="button"
        class="absolute right-2 top-1/2 -translate-y-1/2 rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-200"
        aria-label="清除搜尋關鍵字"
        @click="modelValue = ''"
      >
        清除
      </button>
    </div>
  </div>
</template>
