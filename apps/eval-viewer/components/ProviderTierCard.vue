<!--
檔案用途：呈現單一翻譯 Provider 的「三層不混算」評測摘要卡（第一層硬性 PASS、第二層風格檢查、第三層僅計入 PASS 句之語氣分與延遲）。
所在層：apps/eval-viewer/components，由總覽頁（pages/index.vue）並排渲染各模型對照。
主要關聯：將 docs/quality/care-translation-benchmark.md 第 3 節「禁止加權總分」的決策結構具體視覺化。
-->
<script setup lang="ts">
import { computed } from "vue"
import type { ProviderTierSummary, ScoreAxis } from "~/types/eval"
import { getProviderDisplayMeta } from "~/utils/evalCatalog"

const props = defineProps<{
  summary: ProviderTierSummary
  judgeEnabled: boolean
}>()

const meta = computed(() => getProviderDisplayMeta(props.summary.providerId))

const formatPct = (rate: number): string => `${(rate * 100).toFixed(1)}%`

const scoreAxes: readonly { key: ScoreAxis; label: string }[] = [
  { key: "tone", label: "溫暖不命令 (Tone)" },
  { key: "naturalness", label: "母語自然度 (Naturalness)" },
  { key: "cultural", label: "台印照護語境 (Cultural)" }
]
</script>

<template>
  <article
    class="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
    :aria-label="`${meta.label} 三層評測摘要`"
  >
    <div class="space-y-4">
      <!-- 模型標題與成本定位 -->
      <header class="space-y-1.5 border-b border-slate-100 pb-3">
        <div class="flex items-start justify-between gap-2">
          <h3 class="text-base font-bold text-slate-900">
            {{ meta.label }}
          </h3>
          <span
            class="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset"
            :class="meta.badgeClass"
          >
            {{ meta.costTag }}
          </span>
        </div>
        <p class="text-xs text-slate-600">
          {{ meta.roleNote }}
        </p>
      </header>

      <!-- 第一層：硬性 PASS/FAIL -->
      <section aria-label="第一層硬性規則通過率" class="space-y-2">
        <div class="flex items-baseline justify-between">
          <span class="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Tier 1 · 硬性安全與語意 PASS
          </span>
          <span
            class="font-mono text-2xl font-bold"
            :class="
              summary.hardPassRate >= 0.95
                ? 'text-emerald-700'
                : summary.hardPassRate >= 0.85
                  ? 'text-amber-700'
                  : 'text-rose-700'
            "
          >
            {{ formatPct(summary.hardPassRate) }}
          </span>
        </div>

        <div class="h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
          <div
            class="h-full rounded-full transition-all"
            :class="
              summary.hardPassRate >= 0.95
                ? 'bg-emerald-600'
                : summary.hardPassRate >= 0.85
                  ? 'bg-amber-500'
                  : 'bg-rose-600'
            "
            :style="{ width: formatPct(summary.hardPassRate) }"
          />
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
          <span>
            全部：<strong class="font-mono text-slate-900">{{ summary.hardPassCount }}/{{ summary.itemCount }}</strong>
          </span>
          <span>
            中→印：<strong class="font-mono text-slate-900">{{ summary.byMode.zh.pass }}/{{ summary.byMode.zh.total }}</strong>
            （{{ formatPct(summary.byMode.zh.rate) }}）
          </span>
          <span>
            印→中：<strong class="font-mono text-slate-900">{{ summary.byMode.id.pass }}/{{ summary.byMode.id.total }}</strong>
            （{{ formatPct(summary.byMode.id.rate) }}）
          </span>
        </div>
      </section>

      <!-- 第二層：風格檢查（獨立回報） -->
      <section
        aria-label="第二層風格檢查通過率"
        class="flex items-center justify-between rounded-xl bg-slate-50 px-3 py-2 text-xs"
      >
        <div>
          <span class="font-semibold text-slate-700">Tier 2 · 風格規範檢查</span>
          <span class="ml-1.5 text-slate-500">（獨立回報，不計入硬性 PASS）</span>
        </div>
        <span class="font-mono font-semibold text-slate-900">
          {{ summary.styleBucket.pass }}/{{ summary.styleBucket.total }}
          ({{ formatPct(summary.styleBucket.rate) }})
        </span>
      </section>

      <!-- 第三層：0–2 語氣分（僅針對硬性 PASS 句） -->
      <section aria-label="第三層照護語氣量尺" class="space-y-2.5 pt-1">
        <div class="flex items-center justify-between">
          <span class="text-xs font-semibold text-slate-700">
            Tier 3 · 照護語氣分（0–2 分）
          </span>
          <span class="rounded bg-teal-50 px-1.5 py-0.5 text-[11px] font-medium text-teal-800">
            僅採計 {{ summary.judgedHardPassCount }} 句 PASS
          </span>
        </div>

        <template v-if="judgeEnabled && summary.passOnlyAverageScores && summary.scoreDistribution">
          <div class="space-y-2">
            <div v-for="axis in scoreAxes" :key="axis.key" class="space-y-1">
              <div class="flex items-center justify-between text-xs">
                <span class="text-slate-600">{{ axis.label }}</span>
                <span class="font-mono font-semibold text-slate-900">
                  {{ summary.passOnlyAverageScores[axis.key].toFixed(2) }} / 2.00
                </span>
              </div>
              <div class="flex h-2 w-full overflow-hidden rounded-full bg-slate-100 text-[10px]">
                <div
                  class="bg-emerald-500"
                  :title="`2 分：${summary.scoreDistribution[axis.key][2]} 句`"
                  :style="{
                    width: `${(summary.scoreDistribution[axis.key][2] / summary.judgedHardPassCount) * 100}%`
                  }"
                />
                <div
                  class="bg-amber-400"
                  :title="`1 分：${summary.scoreDistribution[axis.key][1]} 句`"
                  :style="{
                    width: `${(summary.scoreDistribution[axis.key][1] / summary.judgedHardPassCount) * 100}%`
                  }"
                />
                <div
                  class="bg-rose-400"
                  :title="`0 分：${summary.scoreDistribution[axis.key][0]} 句`"
                  :style="{
                    width: `${(summary.scoreDistribution[axis.key][0] / summary.judgedHardPassCount) * 100}%`
                  }"
                />
              </div>
            </div>
          </div>
          <p class="text-[11px] text-slate-500">
            圖例：綠＝2 分（理想日常語氣）、黃＝1 分（略生硬無害）、紅＝0 分（命令式／文化誤用）。FAIL 句一律排除不平均。
          </p>
        </template>

        <p v-else class="rounded-lg border border-dashed border-slate-200 p-2.5 text-xs text-slate-500">
          此份報告未帶 <code class="font-mono">--judge</code>，僅檢驗確定性程式硬性規則，不含語氣評審分數。
        </p>
      </section>
    </div>

    <!-- 延遲與評審異常註記 -->
    <footer class="mt-4 flex items-center justify-between border-t border-slate-100 pt-3 text-xs text-slate-500">
      <span>
        延遲 p50 <strong class="font-mono text-slate-800">{{ Math.round(summary.p50LatencyMs) }}ms</strong>
        · p95 <strong class="font-mono text-slate-800">{{ Math.round(summary.p95LatencyMs) }}ms</strong>
      </span>
      <span v-if="summary.judgeErrorCount > 0" class="font-medium text-rose-700">
        評審解析失敗：{{ summary.judgeErrorCount }} 句
      </span>
    </footer>
  </article>
</template>
