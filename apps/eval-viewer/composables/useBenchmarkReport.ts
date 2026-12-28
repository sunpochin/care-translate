// 檔案用途：管理當前檢視中的 Benchmark 報告狀態（內建示範快照 vs 使用者匯入之本地 JSON 報告）與三層指標衍生計算。
// 所在層：apps/eval-viewer/composables，供總覽頁、題庫檢視頁與匯入列共用狀態。
// 主要關聯：使用 shallowRef 降低大型唯讀報告物件的深層 Proxy 追蹤成本，並區隔 SSR 與瀏覽器端實例以避免跨請求狀態污染。

import { computed, shallowRef } from "vue"
import type { BenchmarkFixture, BenchmarkItemRunResult, BenchmarkReportJson } from "~/types/eval"
import { buildDemoBenchmarkReport } from "~/utils/demoSnapshot"
import { parseAndValidateReportJson, summarizeBenchmarkReport } from "~/utils/reportMetrics"
import { useEvalDataset } from "~/composables/useEvalDataset"

export const createBenchmarkReportStore = (fixture: BenchmarkFixture) => {
  // 報告載入後皆為整包不可變替換，使用 shallowRef 省去 54 題 × 多模型巢狀物件的深層 Proxy 開銷
  const reportRef = shallowRef<BenchmarkReportJson>(buildDemoBenchmarkReport(fixture))
  const fileNameRef = shallowRef<string | null>(null)
  const errorRef = shallowRef<string | null>(null)

  const providerSummaries = computed(() => summarizeBenchmarkReport(reportRef.value))
  const providerIds = computed(() => Object.keys(reportRef.value.results))

  // 預先建立 itemId -> providerId -> result 索引（使用 null prototype 防止 __proto__ 等保留鍵污染原型）
  const itemResultsById = computed<Record<string, Record<string, BenchmarkItemRunResult>>>(() => {
    const index: Record<string, Record<string, BenchmarkItemRunResult>> = Object.create(null)
    for (const [providerId, runs] of Object.entries(reportRef.value.results)) {
      for (const run of runs) {
        const bucket: Record<string, BenchmarkItemRunResult> =
          Object.hasOwn(index, run.id) ? index[run.id]! : Object.create(null)
        bucket[providerId] = run
        index[run.id] = bucket
      }
    }
    return index
  })

  const importReportText = (rawJson: string, sourceFileName = "benchmark-report.json"): boolean => {
    const outcome = parseAndValidateReportJson(rawJson)
    if (!outcome.ok) {
      // 驗證失敗時僅寫入錯誤訊息，保留既有有效報告，確保錯誤狀態可安全恢復且不清空畫面
      errorRef.value = outcome.error
      return false
    }
    reportRef.value = outcome.report
    fileNameRef.value = sourceFileName
    errorRef.value = null
    return true
  }

  const resetToDemoSnapshot = (): void => {
    reportRef.value = buildDemoBenchmarkReport(fixture)
    fileNameRef.value = null
    errorRef.value = null
  }

  const clearImportError = (): void => {
    errorRef.value = null
  }

  return {
    activeReport: computed(() => reportRef.value),
    providerSummaries,
    providerIds,
    itemResultsById,
    importedFileName: computed(() => fileNameRef.value),
    importError: computed(() => errorRef.value),
    isUsingDemoSnapshot: computed(() => Boolean(reportRef.value.isDemoSnapshot)),
    importReportText,
    resetToDemoSnapshot,
    clearImportError
  }
}

type BenchmarkReportStore = ReturnType<typeof createBenchmarkReportStore>

let clientSingletonStore: BenchmarkReportStore | null = null

export const resetBenchmarkStoreForTests = (): void => {
  clientSingletonStore = null
}

export const useBenchmarkReport = (): BenchmarkReportStore => {
  const { benchmarkFixture } = useEvalDataset()

  // SSR 預渲染階段每次呼叫建立獨立唯讀實例，杜絕伺服器端跨請求單例污染；瀏覽器端才共用實例以跨路由保留匯入報告
  if (import.meta.server) {
    return createBenchmarkReportStore(benchmarkFixture)
  }

  if (!clientSingletonStore) {
    clientSingletonStore = createBenchmarkReportStore(benchmarkFixture)
  }
  return clientSingletonStore
}
