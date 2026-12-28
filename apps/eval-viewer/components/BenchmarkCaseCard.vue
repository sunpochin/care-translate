<!--
檔案用途：單筆翻譯評測題目（BenchmarkItem）的完整檢視卡，並排呈現題目設計意圖、硬性條件與各模型輸出診斷。
所在層：apps/eval-viewer/components，由 /benchmark 題庫探索頁渲染。
主要關聯：整合 HardCheckBadges 與導向 /playground?tab=translation&item=<id> 的深連結互動。
-->
<script setup lang="ts">
import { ref } from "vue"
import type { BenchmarkItem, BenchmarkItemRunResult } from "~/types/eval"
import { FAILURE_MODE_MAP, getProviderDisplayMeta } from "~/utils/evalCatalog"

defineProps<{
  item: BenchmarkItem
  providerIds: string[]
  runsByProvider: Record<string, BenchmarkItemRunResult>
}>()

const showRuleSpec = ref(false)
</script>

<template>
  <article
    class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
    :aria-labelledby="`case-title-${item.id}`"
  >
    <!-- 題頭：ID、語言方向、失敗模式標籤與沙盒跳轉 -->
    <div class="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-3.5">
      <div class="flex flex-wrap items-center gap-2">
        <span
          :id="`case-title-${item.id}`"
          class="rounded-md bg-slate-900 px-2 py-0.5 font-mono text-xs font-bold text-white"
        >
          {{ item.id }}
        </span>
        <span
          class="rounded-md px-2 py-0.5 text-xs font-semibold"
          :class="
            item.mode === 'zh'
              ? 'bg-sky-50 text-sky-800 ring-1 ring-inset ring-sky-200'
              : 'bg-purple-50 text-purple-800 ring-1 ring-inset ring-purple-200'
          "
        >
          {{ item.mode === "zh" ? "繁中 → 印尼文" : "印尼文 → 台灣繁中" }}
        </span>
        <span
          v-for="fm in item.failureModes"
          :key="fm"
          class="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700"
          :title="FAILURE_MODE_MAP[fm]?.summary"
        >
          {{ FAILURE_MODE_MAP[fm]?.label ?? fm }}
        </span>
      </div>

      <div class="flex items-center gap-2">
        <button
          type="button"
          class="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
          :aria-expanded="showRuleSpec"
          @click="showRuleSpec = !showRuleSpec"
        >
          {{ showRuleSpec ? "收合檢查條件" : "檢視規則條件" }}
        </button>
        <NuxtLink
          :to="{ path: '/playground', query: { tab: 'translation', item: item.id } }"
          class="rounded-lg bg-teal-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-teal-800"
        >
          送入沙盒試算 →
        </NuxtLink>
      </div>
    </div>

    <!-- 原文與出題意圖 -->
    <div class="mt-3.5 space-y-2">
      <p class="text-base font-semibold leading-snug text-slate-900">
        {{ item.source }}
      </p>
      <p class="text-xs leading-relaxed text-slate-600">
        <strong class="text-slate-800">判準重點：</strong>{{ item.notes }}
      </p>
    </div>

    <!-- 可展開的題庫檢查字串與參考譯文 -->
    <div
      v-if="showRuleSpec"
      class="mt-3 grid gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs sm:grid-cols-2"
    >
      <div class="space-y-1">
        <div class="font-semibold text-slate-700">必含條件（mustContain，| 代表擇一即可）：</div>
        <div v-if="item.mustContain.length > 0" class="flex flex-wrap gap-1">
          <code
            v-for="cond in item.mustContain"
            :key="cond"
            class="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] text-emerald-800 ring-1 ring-slate-200"
          >
            {{ cond }}
          </code>
        </div>
        <span v-else class="text-slate-400">（無特定字串限制）</span>
      </div>

      <div class="space-y-1">
        <div class="font-semibold text-slate-700">禁用誤譯（mustNotContain）：</div>
        <div v-if="item.mustNotContain.length > 0" class="flex flex-wrap gap-1">
          <code
            v-for="forbid in item.mustNotContain"
            :key="forbid"
            class="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] text-rose-800 ring-1 ring-slate-200"
          >
            {{ forbid }}
          </code>
        </div>
        <span v-else class="text-slate-400">（無）</span>
      </div>

      <div v-if="item.reference" class="space-y-1 sm:col-span-2">
        <div class="font-semibold text-slate-700">
          參考可接受譯文（僅為其中一種合法寫法，非唯一標準）：
        </div>
        <p class="rounded bg-white px-2.5 py-1.5 text-slate-800 ring-1 ring-slate-200">
          {{ item.reference }}
        </p>
      </div>
    </div>

    <!-- 各 Provider 並排結果 -->
    <div
      class="mt-4 grid gap-3"
      :class="providerIds.length >= 3 ? 'lg:grid-cols-3' : providerIds.length === 2 ? 'md:grid-cols-2' : ''"
    >
      <div
        v-for="pid in providerIds"
        :key="pid"
        class="flex flex-col justify-between rounded-xl border p-3.5"
        :class="
          runsByProvider[pid]?.hardPass
            ? 'border-slate-200 bg-slate-50/50'
            : 'border-rose-200 bg-rose-50/30'
        "
      >
        <div class="space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-bold text-slate-800">
              {{ getProviderDisplayMeta(pid).label }}
            </span>
            <span
              v-if="runsByProvider[pid]"
              class="rounded-full px-2 py-0.5 font-mono text-[11px] font-bold"
              :class="
                runsByProvider[pid].hardPass
                  ? 'bg-emerald-100 text-emerald-900'
                  : 'bg-rose-100 text-rose-900'
              "
            >
              {{ runsByProvider[pid].hardPass ? "HARD PASS" : "HARD FAIL" }}
            </span>
          </div>

          <p class="text-sm leading-relaxed text-slate-900">
            {{ runsByProvider[pid]?.output ?? "（無模型輸出）" }}
          </p>

          <HardCheckBadges
            v-if="runsByProvider[pid]?.hardCheck"
            :result="runsByProvider[pid].hardCheck!"
            :mode="item.mode"
          />

          <div
            v-if="runsByProvider[pid]?.judge && !runsByProvider[pid]?.hardPass && runsByProvider[pid]?.judge?.hardFailReasons.length"
            class="rounded-md bg-rose-100/70 px-2.5 py-1.5 text-xs text-rose-950"
          >
            <strong>評審硬性退回原因：</strong>{{ runsByProvider[pid].judge!.hardFailReasons.join("；") }}
          </div>
        </div>

        <div
          v-if="runsByProvider[pid]?.judge"
          class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/70 pt-2 text-[11px] text-slate-600"
        >
          <span v-if="runsByProvider[pid].hardPass">
            語氣 <strong>{{ runsByProvider[pid].judge!.scores.tone }}</strong> ·
            自然 <strong>{{ runsByProvider[pid].judge!.scores.naturalness }}</strong> ·
            文化 <strong>{{ runsByProvider[pid].judge!.scores.cultural }}</strong>
          </span>
          <span v-else class="italic text-rose-700">
            FAIL 句語氣分不予採計
          </span>
          <span class="font-mono text-slate-500">
            {{ Math.round(runsByProvider[pid].latencyMs) }}ms
          </span>
        </div>
      </div>
    </div>
  </article>
</template>
