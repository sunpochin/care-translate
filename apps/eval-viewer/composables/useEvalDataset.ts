// 檔案用途：載入根目錄共用的 54 題翻譯題庫與 245 題危險訊號語料，並在前端即時執行 safetyGuard 驗證。
// 所在層：apps/eval-viewer/composables，供各頁面讀取唯讀語料與安全規則即時基準結果。
// 主要關聯：直接對接 @care-fixtures 下之 care-translation-v0.json、danger-signals-v0.json 與 @care-safety-guard。

import rawBenchmarkFixture from "@care-fixtures/benchmark/care-translation-v0.json"
import rawSafetyFixture from "@care-fixtures/safety/danger-signals-v0.json"
import {
  DANGER_CATEGORIES,
  URGENT_WARNING,
  appendUrgentWarningIfNeeded,
  detectDangerSignals
} from "@care-safety-guard"
import type {
  BenchmarkFixture,
  BenchmarkItem,
  DangerCategory,
  EvaluatedSafetyItem,
  SafetyFixture
} from "~/types/eval"

const benchmarkFixture = rawBenchmarkFixture as BenchmarkFixture
const safetyFixture = rawSafetyFixture as SafetyFixture

// 語料本身為不可變靜態資料，模組載入時一次性完成 245 題確定性規則核對，避免元件切換頁面重複執行正則掃描。
// 判定契約對齊 test/translate/safetyGuard.test.ts：應觸發題要求 expectedCategories ⊆ actualCategories（複合症狀句允許同時命中次要類別），
// 不應觸發題（expectedCategories 為空）則要求 actualCategories 必須完全為空陣列。
const evaluatedSafetyItems: readonly EvaluatedSafetyItem[] = Object.freeze(
  safetyFixture.items.map((item) => {
    const actualCategories = detectDangerSignals(item.source)
    const actualSet = new Set<DangerCategory>(actualCategories)
    const isPositiveCase = item.expectedCategories.length > 0
    const passed = isPositiveCase
      ? item.expectedCategories.every((cat) => actualSet.has(cat))
      : actualCategories.length === 0

    return {
      ...item,
      actualCategories,
      passed,
      isPositiveCase
    }
  })
)

// 使用 null prototype 避免 ?item=__proto__ / toString / constructor 命中原型屬性而在 playground 崩潰。
const benchmarkItemMap: Readonly<Record<string, BenchmarkItem>> = Object.freeze(
  Object.assign(
    Object.create(null),
    Object.fromEntries(benchmarkFixture.items.map((item) => [item.id, item]))
  )
)

export const useEvalDataset = () => {
  const positiveSafetyCount = evaluatedSafetyItems.filter((item) => item.isPositiveCase).length
  const suppressedSafetyCount = evaluatedSafetyItems.length - positiveSafetyCount
  const safetyPassCount = evaluatedSafetyItems.filter((item) => item.passed).length

  return {
    benchmarkVersion: benchmarkFixture.version,
    benchmarkSpecPath: benchmarkFixture.spec,
    benchmarkItems: benchmarkFixture.items,
    benchmarkFixture,
    benchmarkItemMap,
    safetyVersion: safetyFixture.version,
    safetySpecPath: safetyFixture.spec,
    safetyItems: evaluatedSafetyItems,
    safetyStats: {
      total: evaluatedSafetyItems.length,
      passed: safetyPassCount,
      failed: evaluatedSafetyItems.length - safetyPassCount,
      positiveCount: positiveSafetyCount,
      suppressedCount: suppressedSafetyCount,
      categoryTotal: DANGER_CATEGORIES.length
    },
    urgentWarningText: URGENT_WARNING,
    detectDangerSignals,
    appendUrgentWarningIfNeeded
  }
}
