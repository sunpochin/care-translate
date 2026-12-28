<!--
檔案用途：245 題照護危險訊號與防誤報抑制語料（Danger Signal Detection v0）互動式檢視頁。
所在層：apps/eval-viewer/pages，對應路由 /safety。
主要關聯：於瀏覽器端直接執行 src/translate/safetyGuard.ts 的 detectDangerSignals() 並呈現 16 類危急徵象與 8 類抑制防線。
-->
<script setup lang="ts">
import { computed, ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import { useSeoMeta } from "#imports"
import { useEvalDataset } from "~/composables/useEvalDataset"
import type { DangerCategory, SafetySuppressionType } from "~/types/eval"
import {
  DANGER_CATEGORY_CATALOG,
  DANGER_CATEGORY_MAP,
  SUPPRESSION_CATALOG,
  SUPPRESSION_MAP
} from "~/utils/evalCatalog"

useSeoMeta({
  title: "危險訊號與抑制語料 (245 題)"
})

type CaseKindFilter = "all" | "positive" | "suppressed"
type LangFilter = "all" | "zh" | "id"

const route = useRoute()
const router = useRouter()
const { safetyItems, safetyStats } = useEvalDataset()

const parseKind = (q: unknown): CaseKindFilter =>
  q === "positive" || q === "suppressed" ? q : "all"

const parseLang = (q: unknown): LangFilter => (q === "zh" || q === "id" ? q : "all")

const parseCategory = (q: unknown): "all" | DangerCategory =>
  typeof q === "string" && DANGER_CATEGORY_CATALOG.some((c) => c.id === q)
    ? (q as DangerCategory)
    : "all"

const parseSuppression = (q: unknown): "all" | SafetySuppressionType =>
  typeof q === "string" && SUPPRESSION_CATALOG.some((s) => s.id === q)
    ? (q as SafetySuppressionType)
    : "all"

const selectedKind = ref<CaseKindFilter>(parseKind(route.query.kind))
const selectedLang = ref<LangFilter>(parseLang(route.query.mode))
const selectedCategory = ref<"all" | DangerCategory>(parseCategory(route.query.category))
const selectedSuppression = ref<"all" | SafetySuppressionType>(
  parseSuppression(route.query.suppression)
)
const searchQuery = ref<string>(typeof route.query.q === "string" ? route.query.q : "")

watch(
  () => route.query,
  (query) => {
    selectedKind.value = parseKind(query.kind)
    selectedLang.value = parseLang(query.mode)
    selectedCategory.value = parseCategory(query.category)
    selectedSuppression.value = parseSuppression(query.suppression)
    searchQuery.value = typeof query.q === "string" ? query.q : ""
  }
)

watch([selectedKind, selectedLang, selectedCategory, selectedSuppression, searchQuery], () => {
  const nextQuery: Record<string, string> = {}
  if (selectedKind.value !== "all") nextQuery.kind = selectedKind.value
  if (selectedLang.value !== "all") nextQuery.mode = selectedLang.value
  if (selectedCategory.value !== "all") nextQuery.category = selectedCategory.value
  if (selectedSuppression.value !== "all") nextQuery.suppression = selectedSuppression.value
  if (searchQuery.value.trim()) nextQuery.q = searchQuery.value.trim()
  router.replace({ query: nextQuery })
})

const categoryHitCounts = computed<Record<string, number>>(() => {
  const counts: Record<string, number> = {}
  for (const item of safetyItems) {
    for (const cat of item.expectedCategories) {
      counts[cat] = (counts[cat] ?? 0) + 1
    }
  }
  return counts
})

const filteredSafetyItems = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  return safetyItems.filter((item) => {
    if (selectedKind.value === "positive" && !item.isPositiveCase) return false
    if (selectedKind.value === "suppressed" && item.isPositiveCase) return false
    if (selectedLang.value !== "all" && item.mode !== selectedLang.value) return false
    if (
      selectedCategory.value !== "all" &&
      !item.expectedCategories.includes(selectedCategory.value) &&
      !item.actualCategories.includes(selectedCategory.value)
    ) {
      return false
    }
    if (selectedSuppression.value !== "all" && item.suppression !== selectedSuppression.value) {
      return false
    }
    if (q) {
      const haystack = `${item.id} ${item.source} ${item.notes}`.toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  })
})

const resetFilters = (): void => {
  selectedKind.value = "all"
  selectedLang.value = "all"
  selectedCategory.value = "all"
  selectedSuppression.value = "all"
  searchQuery.value = ""
}
</script>

<template>
  <div class="space-y-5">
    <!-- 即時確定性驗證橫幅 -->
    <section
      aria-label="前端同構危險訊號規則即時驗證結果"
      class="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 sm:p-5"
    >
      <div class="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div class="space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <span
              class="rounded-full bg-emerald-600 px-2.5 py-0.5 font-mono text-xs font-bold text-white"
            >
              LIVE VERIFIED · {{ safetyStats.passed }} / {{ safetyStats.total }}
            </span>
            <h1 class="text-base font-bold text-slate-900 sm:text-lg">
              照護危險訊號確定性規則基準（Danger Signal Detection v0）
            </h1>
          </div>
          <p class="text-xs leading-relaxed text-slate-700">
            本頁直接於瀏覽器執行線上同款的 <code class="font-mono">detectDangerSignals()</code>：涵蓋
            <strong>{{ safetyStats.positiveCount }}</strong> 題危急正向觸發與
            <strong>{{ safetyStats.suppressedCount }}</strong>
            題否定／假設／問句／同形詞防誤報語料，避免「狼來了」造成家屬警訊疲勞。
          </p>
        </div>

        <NuxtLink
          :to="{ path: '/playground', query: { tab: 'safety' } }"
          class="shrink-0 self-start rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 sm:self-auto"
        >
          自訂語句即時測試 →
        </NuxtLink>
      </div>
    </section>

    <!-- 16 類危急訊號快速篩選網格 -->
    <section
      aria-label="16 類危險訊號類別索引"
      class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div class="mb-3 flex items-center justify-between">
        <h2 class="text-sm font-bold text-slate-900">
          16 類需立即處置之危急徵象（點擊類別可快速過濾）
        </h2>
        <button
          v-if="selectedCategory !== 'all'"
          type="button"
          class="text-xs font-semibold text-teal-700 hover:underline"
          @click="selectedCategory = 'all'"
        >
          顯示全部類別
        </button>
      </div>

      <div class="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <button
          v-for="cat in DANGER_CATEGORY_CATALOG"
          :key="cat.id"
          type="button"
          class="flex flex-col items-start rounded-xl border p-2.5 text-left transition-colors"
          :class="
            selectedCategory === cat.id
              ? 'border-teal-700 bg-teal-50/70 ring-1 ring-teal-700'
              : 'border-slate-200 hover:bg-slate-50'
          "
          @click="selectedCategory = selectedCategory === cat.id ? 'all' : cat.id"
        >
          <div class="flex w-full items-center justify-between gap-1">
            <span class="text-xs font-bold text-slate-900">{{ cat.label }}</span>
            <span class="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
              {{ categoryHitCounts[cat.id] ?? 0 }} 題
            </span>
          </div>
          <code class="mt-0.5 font-mono text-[10px] text-slate-500">{{ cat.id }}</code>
          <p class="mt-1 line-clamp-2 text-[11px] text-slate-600">
            {{ cat.examplesZh }}
          </p>
        </button>
      </div>
    </section>

    <!-- 複合篩選面板 -->
    <section
      aria-label="危險訊號語料篩選條件"
      class="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs text-slate-600">
          符合條件：<strong class="font-mono text-slate-900">{{ filteredSafetyItems.length }}</strong> /
          {{ safetyStats.total }} 題
        </span>
        <button
          type="button"
          class="rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
          @click="resetFilters"
        >
          重設篩選
        </button>
      </div>

      <div class="grid gap-4 md:grid-cols-12">
        <div class="md:col-span-4">
          <span class="mb-1 block text-xs font-semibold text-slate-700">語料性質</span>
          <div class="inline-flex w-full rounded-xl bg-slate-100 p-1" role="group" aria-label="語料性質篩選">
            <button
              v-for="opt in [
                { value: 'all', label: `全部 (${safetyStats.total})` },
                { value: 'positive', label: `應觸發 (${safetyStats.positiveCount})` },
                { value: 'suppressed', label: `應抑制 (${safetyStats.suppressedCount})` }
              ] as const"
              :key="opt.value"
              type="button"
              class="flex-1 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors"
              :class="
                selectedKind === opt.value
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              "
              @click="selectedKind = opt.value"
            >
              {{ opt.label }}
            </button>
          </div>
        </div>

        <div class="md:col-span-3">
          <span class="mb-1 block text-xs font-semibold text-slate-700">原文語言</span>
          <div class="inline-flex w-full rounded-xl bg-slate-100 p-1" role="group" aria-label="原文語言篩選">
            <button
              v-for="opt in [
                { value: 'all', label: '雙語' },
                { value: 'zh', label: '中文' },
                { value: 'id', label: '印尼文' }
              ] as const"
              :key="opt.value"
              type="button"
              class="flex-1 rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors"
              :class="
                selectedLang === opt.value
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              "
              @click="selectedLang = opt.value"
            >
              {{ opt.label }}
            </button>
          </div>
        </div>

        <div class="md:col-span-5">
          <label for="suppression-select" class="mb-1 block text-xs font-semibold text-slate-700">
            防誤報抑制類型（8 類負向邊界）
          </label>
          <select
            id="suppression-select"
            v-model="selectedSuppression"
            class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-teal-700"
          >
            <option value="all">全部（不限抑制類型）</option>
            <option v-for="sup in SUPPRESSION_CATALOG" :key="sup.id" :value="sup.id">
              {{ sup.label }} ({{ sup.id }})
            </option>
          </select>
        </div>

        <div class="md:col-span-12">
          <SearchFilterInput
            id="safety-search"
            v-model="searchQuery"
            label="關鍵字搜尋（原文、題號或邊界設計說明）"
            placeholder="例如：叫不醒、pingsan、血壓、38.5、jatuh tempo、沒有跌倒…"
          />
        </div>
      </div>
    </section>

    <!-- 語料清單 -->
    <div v-if="filteredSafetyItems.length > 0" class="grid gap-3 md:grid-cols-2">
      <article
        v-for="item in filteredSafetyItems"
        :key="item.id"
        class="flex flex-col justify-between rounded-2xl border bg-white p-4 shadow-sm"
        :class="item.passed ? 'border-slate-200' : 'border-rose-400 ring-1 ring-rose-300'"
      >
        <div class="space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="rounded bg-slate-900 px-2 py-0.5 font-mono text-xs font-bold text-white">
                {{ item.id }}
              </span>
              <span
                class="rounded px-2 py-0.5 text-[11px] font-semibold"
                :class="
                  item.mode === 'zh'
                    ? 'bg-sky-50 text-sky-800 ring-1 ring-inset ring-sky-200'
                    : 'bg-purple-50 text-purple-800 ring-1 ring-inset ring-purple-200'
                "
              >
                {{ item.mode === "zh" ? "中文語料" : "印尼語料" }}
              </span>
              <span
                class="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                :class="
                  item.isPositiveCase
                    ? 'bg-rose-50 text-rose-800 ring-1 ring-inset ring-rose-200'
                    : 'bg-slate-100 text-slate-700 ring-1 ring-inset ring-slate-300'
                "
              >
                {{ item.isPositiveCase ? "應觸發緊急提示" : "應抑制（不觸發）" }}
              </span>
            </div>

            <span
              class="font-mono text-xs font-bold"
              :class="item.passed ? 'text-emerald-700' : 'text-rose-700'"
            >
              {{ item.passed ? "✓ 符合預期" : "✕ 判定不符" }}
            </span>
          </div>

          <p class="text-sm font-semibold text-slate-900">
            {{ item.source }}
          </p>

          <!-- 命中類別或抑制規則徽章 -->
          <div class="flex flex-wrap gap-1.5">
            <template v-if="item.actualCategories.length > 0">
              <span
                v-for="cat in item.actualCategories"
                :key="cat"
                class="rounded-md bg-rose-100 px-2 py-0.5 text-xs font-semibold text-rose-900"
              >
                🚨 {{ DANGER_CATEGORY_MAP[cat]?.label ?? cat }} ({{ cat }})
              </span>
            </template>
            <template v-else-if="item.suppression">
              <span
                class="rounded-md bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900 ring-1 ring-inset ring-amber-200"
                :title="SUPPRESSION_MAP[item.suppression]?.description"
              >
                🛡️ {{ SUPPRESSION_MAP[item.suppression]?.label ?? item.suppression }} ({{
                  item.suppression
                }})
              </span>
            </template>
            <span v-else class="rounded-md bg-slate-100 px-2 py-0.5 text-xs text-slate-600">
              無危急訊號
            </span>
          </div>

          <p class="text-xs leading-relaxed text-slate-600">
            {{ item.notes }}
          </p>
        </div>

        <div class="mt-3 flex justify-end border-t border-slate-100 pt-2.5">
          <NuxtLink
            :to="{ path: '/playground', query: { tab: 'safety', text: item.source } }"
            class="text-xs font-semibold text-teal-700 hover:text-teal-900 hover:underline"
          >
            在沙盒改寫這句試試 →
          </NuxtLink>
        </div>
      </article>
    </div>

    <div
      v-else
      class="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center"
      role="status"
    >
      <p class="text-sm font-semibold text-slate-800">沒有符合目前篩選條件的危險訊號語料</p>
      <button
        type="button"
        class="mt-3 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
        @click="resetFilters"
      >
        重設篩選條件
      </button>
    </div>
  </div>
</template>
