<!--
檔案用途：將 scripts/benchmarkRules.ts 回傳的 HardCheckResult 結構轉換為易讀的逐項檢查徽章與失敗原因明細。
所在層：apps/eval-viewer/components，由題庫對照卡（BenchmarkCaseCard）與即時沙盒（pages/playground.vue）共用。
主要關聯：對應 Benchmark 規格第 4.3（數字集合）、4.6（標籤／簡體字外洩／重複原文）與 4.7（風格獨立回報）。
-->
<script setup lang="ts">
import { computed } from "vue"
import type { BenchmarkMode, HardCheckResult } from "~/types/eval"

const props = defineProps<{
  result: HardCheckResult
  mode: BenchmarkMode
}>()

interface CheckBadgeItem {
  id: string
  label: string
  passed: boolean
  detail?: string
  isStyleOnly?: boolean
}

const checks = computed<CheckBadgeItem[]>(() => {
  const list: CheckBadgeItem[] = [
    {
      id: "must-contain",
      label: "必含關鍵詞",
      passed: props.result.missingMustContain.length === 0,
      detail:
        props.result.missingMustContain.length > 0
          ? `缺少：${props.result.missingMustContain.join("、")}`
          : undefined
    },
    {
      id: "must-not-contain",
      label: "禁用誤譯詞",
      passed: props.result.hitMustNotContain.length === 0,
      detail:
        props.result.hitMustNotContain.length > 0
          ? `誤觸：${props.result.hitMustNotContain.join("、")}`
          : undefined
    },
    {
      id: "numbers",
      label: "阿拉伯數字保留 (H3)",
      passed: props.result.missingNumbers.length === 0,
      detail:
        props.result.missingNumbers.length > 0
          ? `遺失數字：${props.result.missingNumbers.join(", ")}`
          : undefined
    },
    {
      id: "format",
      label: "無標籤／無重複原文 (H6)",
      passed: !props.result.repeatedSource && props.result.hitLabelMarkers.length === 0,
      detail: props.result.repeatedSource
        ? "譯文原封不動包含整句原文"
        : props.result.hitLabelMarkers.length > 0
          ? `含多餘標籤：${props.result.hitLabelMarkers.join(", ")}`
          : undefined
    }
  ]

  if (props.mode === "id") {
    list.push({
      id: "traditional-chinese",
      label: "台灣繁體字純淨度",
      passed: props.result.simplifiedLeak.length === 0,
      detail:
        props.result.simplifiedLeak.length > 0
          ? `簡體字外洩：${props.result.simplifiedLeak.join(" ")}`
          : undefined
    })
  }

  const hasStyleFailure =
    props.result.missingStyle.length > 0 || props.result.hitStyleForbidden.length > 0
  if (hasStyleFailure) {
    const parts: string[] = []
    if (props.result.missingStyle.length > 0) {
      parts.push(`建議詞未出現：${props.result.missingStyle.join("、")}`)
    }
    if (props.result.hitStyleForbidden.length > 0) {
      parts.push(`風格忌用：${props.result.hitStyleForbidden.join("、")}`)
    }
    list.push({
      id: "style-check",
      label: "風格提示（不影響 PASS）",
      passed: false,
      detail: parts.join("；"),
      isStyleOnly: true
    })
  }

  return list
})

const failedDetails = computed(() => checks.value.filter((c) => !c.passed && c.detail))
</script>

<template>
  <div class="space-y-2">
    <div class="flex flex-wrap gap-1.5">
      <span
        v-for="item in checks"
        :key="item.id"
        class="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset"
        :class="
          item.passed
            ? 'bg-emerald-50 text-emerald-800 ring-emerald-200'
            : item.isStyleOnly
              ? 'bg-amber-50 text-amber-900 ring-amber-300'
              : 'bg-rose-50 text-rose-800 ring-rose-300'
        "
      >
        <span aria-hidden="true">{{ item.passed ? "✓" : item.isStyleOnly ? "!" : "✕" }}</span>
        <span>{{ item.label }}</span>
      </span>
    </div>

    <ul v-if="failedDetails.length > 0" class="space-y-1 text-xs">
      <li
        v-for="fail in failedDetails"
        :key="fail.id"
        class="rounded-md px-2.5 py-1 font-mono text-[11px]"
        :class="fail.isStyleOnly ? 'bg-amber-50 text-amber-900' : 'bg-rose-50 text-rose-900'"
      >
        {{ fail.detail }}
      </li>
    </ul>
  </div>
</template>
