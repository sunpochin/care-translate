<!--
檔案用途：54 題雙語照護翻譯評測題庫探索器，支援語言方向、12 類失敗模式、通過狀態與關鍵字篩選，並雙向同步 URL query。
所在層：apps/eval-viewer/pages，對應路由 /benchmark。
主要關聯：讀取 useEvalDataset() 與 useBenchmarkReport()，渲染 BenchmarkCaseCard 清單。
-->
<script setup lang="ts">
import { computed, ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import { useSeoMeta } from "#imports"
import { useBenchmarkReport } from "~/composables/useBenchmarkReport"
import { useEvalDataset } from "~/composables/useEvalDataset"
import { FAILURE_MODE_CATALOG } from "~/utils/evalCatalog"
import { isItemAllPass } from "~/utils/reportMetrics"

useSeoMeta({
  title: "翻譯評測題庫 (54 題)"
})

type DirectionFilter = "all" | "zh" | "id"
type StatusFilter = "all" | "has-fail" | "all-pass"

const route = useRoute()
const router = useRouter()
const { benchmarkItems } = useEvalDataset()
const { providerIds, itemResultsById } = useBenchmarkReport()

const parseDirection = (q: unknown): DirectionFilter =>
  q === "zh" || q === "id" ? q : "all"

const parseStatus = (q: unknown): StatusFilter =>
  q === "has-fail" || q === "all-pass" ? q : "all"

const parseFailureMode = (q: unknown): string =>
  typeof q === "string" && FAILURE_MODE_CATALOG.some((f) => f.id === q) ? q : "all"

const selectedDirection = ref<DirectionFilter>(parseDirection(route.query.mode))
const selectedStatus = ref<StatusFilter>(parseStatus(route.query.status))
const selectedFailureMode = ref<string>(parseFailureMode(route.query.failureMode))
const searchQuery = ref<string>(typeof route.query.q === "string" ? route.query.q : "")

// 當使用者從外部連結或瀏覽器上一頁返回時，同步回表單篩選狀態
watch(
  () => route.query,
  (query) => {
    selectedDirection.value = parseDirection(query.mode)
    selectedStatus.value = parseStatus(query.status)
    selectedFailureMode.value = parseFailureMode(query.failureMode)
    searchQuery.value = typeof query.q === "string" ? query.q : ""
  }
)

// 使用 router.replace 同步篩選條件至網址列，讓任一篩選畫面皆可直接複製深連結分享，且不污染瀏覽器歷史堆疊
watch([selectedDirection, selectedStatus, selectedFailureMode, searchQuery], () => {
  const nextQuery: Record<string, string> = {}
  if (selectedDirection.value !== "all") nextQuery.mode = selectedDirection.value
  if (selectedStatus.value !== "all") nextQuery.status = selectedStatus.value
  if (selectedFailureMode.value !== "all") nextQuery.failureMode = selectedFailureMode.value
  if (searchQuery.value.trim()) nextQuery.q = searchQuery.value.trim()
  router.replace({ query: nextQuery })
})

const hasAnyFail = (itemId: string): boolean => {
  const runs = itemResultsById.value[itemId] ?? {}
  return providerIds.value.some((pid) => runs[pid] && !runs[pid].hardPass)
}

const filteredItems = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  return benchmarkItems.filter((item) => {
    if (selectedDirection.value !== "all" && item.mode !== selectedDirection.value) return false
    if (
      selectedFailureMode.value !== "all" &&
      !item.failureModes.includes(selectedFailureMode.value)
    ) {
      return false
    }
    if (selectedStatus.value === "has-fail" && !hasAnyFail(item.id)) return false
    if (
      selectedStatus.value === "all-pass" &&
      !isItemAllPass(providerIds.value, itemResultsById.value[item.id] ?? {})
    ) {
      return false
    }

    if (q) {
      const haystack = `${item.id} ${item.source} ${item.notes} ${item.reference ?? ""}`.toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  })
})

const resetFilters = (): void => {
  selectedDirection.value = "all"
  selectedStatus.value = "all"
  selectedFailureMode.value = "all"
  searchQuery.value = ""
}

const hasActiveFilter = computed(
  () =>
    selectedDirection.value !== "all" ||
    selectedStatus.value !== "all" ||
    selectedFailureMode.value !== "all" ||
    searchQuery.value.trim().length > 0
)
</script>

<template>
  <div class="space-y-5">
    <ReportImportBar />

    <!-- 篩選控制面板 -->
    <section
      aria-label="翻譯題庫篩選條件"
      class="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div class="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
        <div>
          <h1 class="text-lg font-bold text-slate-900">
            Care Translation Benchmark 題庫檢視器
          </h1>
          <p class="text-xs text-slate-600">
            顯示 <strong class="font-mono text-slate-900">{{ filteredItems.length }}</strong> /
            {{ benchmarkItems.length }} 題（所有篩選狀態皆即時同步至網址列，可直接複製連結分享）
          </p>
        </div>
        <button
          v-if="hasActiveFilter"
          type="button"
          class="self-start rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 sm:self-auto"
          @click="resetFilters"
        >
          重設全部篩選
        </button>
      </div>

      <div class="grid gap-4 md:grid-cols-12">
        <!-- 語言方向 -->
        <div class="md:col-span-4">
          <span class="mb-1 block text-xs font-semibold text-slate-700">翻譯方向</span>
          <div class="inline-flex w-full rounded-xl bg-slate-100 p-1" role="group" aria-label="翻譯方向篩選">
            <button
              v-for="opt in [
                { value: 'all', label: '全部 (54)' },
                { value: 'zh', label: '中 → 印 (40)' },
                { value: 'id', label: '印 → 中 (14)' }
              ] as const"
              :key="opt.value"
              type="button"
              class="flex-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors"
              :class="
                selectedDirection === opt.value
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              "
              @click="selectedDirection = opt.value"
            >
              {{ opt.label }}
            </button>
          </div>
        </div>

        <!-- 通過狀態 -->
        <div class="md:col-span-4">
          <span class="mb-1 block text-xs font-semibold text-slate-700">模型判定狀態</span>
          <div class="inline-flex w-full rounded-xl bg-slate-100 p-1" role="group" aria-label="模型判定狀態篩選">
            <button
              v-for="opt in [
                { value: 'all', label: '全部題目' },
                { value: 'has-fail', label: '有模型 FAIL' },
                { value: 'all-pass', label: '全數 PASS' }
              ] as const"
              :key="opt.value"
              type="button"
              class="flex-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors"
              :class="
                selectedStatus === opt.value
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              "
              @click="selectedStatus = opt.value"
            >
              {{ opt.label }}
            </button>
          </div>
        </div>

        <!-- 失敗模式下拉選單 -->
        <div class="md:col-span-4">
          <label for="failure-mode-select" class="mb-1 block text-xs font-semibold text-slate-700">
            失敗模式（12 類）
          </label>
          <select
            id="failure-mode-select"
            v-model="selectedFailureMode"
            class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-teal-700"
          >
            <option value="all">全部失敗模式</option>
            <option v-for="fm in FAILURE_MODE_CATALOG" :key="fm.id" :value="fm.id">
              {{ fm.label }} ({{ fm.id }})
            </option>
          </select>
        </div>

        <!-- 關鍵字搜尋 -->
        <div class="md:col-span-12">
          <SearchFilterInput
            id="benchmark-search"
            v-model="searchQuery"
            label="關鍵字搜尋（題號、原文、判準說明或參考譯文）"
            placeholder="例如：阿嬤、8點半、健保卡、瓦斯、Siti、zh-009…"
          />
        </div>
      </div>
    </section>

    <!-- 題目卡片列表與空狀態處理 -->
    <div v-if="filteredItems.length > 0" class="space-y-4">
      <BenchmarkCaseCard
        v-for="item in filteredItems"
        :key="item.id"
        :item="item"
        :provider-ids="providerIds"
        :runs-by-provider="itemResultsById[item.id] ?? {}"
      />
    </div>

    <div
      v-else
      class="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center"
      role="status"
    >
      <p class="text-sm font-semibold text-slate-800">找不到符合目前篩選條件的翻譯評測題目</p>
      <p class="mt-1 text-xs text-slate-500">請嘗試放寬失敗模式、切換語言方向或清除關鍵字。</p>
      <button
        type="button"
        class="mt-4 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
        @click="resetFilters"
      >
        重設篩選條件
      </button>
    </div>
  </div>
</template>
