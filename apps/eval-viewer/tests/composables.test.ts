// 檔案用途：驗證同構語料載入（useEvalDataset）與報告狀態管理（createBenchmarkReportStore）的錯誤恢復行為。
// 所在層：apps/eval-viewer/tests，驗證前端與根目錄規則引擎的整合正確性。
// 主要關聯：確認 54 題翻譯題庫、245 題危險訊號即時驗證 100% 通過，且匯入壞檔不會洗掉既有有效報告。

import { describe, expect, it } from "vitest"
import { createBenchmarkReportStore } from "~/composables/useBenchmarkReport"
import { useEvalDataset } from "~/composables/useEvalDataset"

describe("useEvalDataset 同構語料與安全規則基準", () => {
  it("直接載入根目錄 54 題翻譯題庫與 245 題危險訊號語料，且 detectDangerSignals 全數通過", () => {
    const { benchmarkItems, safetyStats, detectDangerSignals } = useEvalDataset()

    expect(benchmarkItems).toHaveLength(54)
    expect(safetyStats.total).toBe(245)
    expect(safetyStats.failed).toBe(0)
    expect(safetyStats.passed).toBe(245)

    // 抽驗 PR #86 關鍵邊界：43 度高燒必須觸發、否定語句必須抑制
    expect(detectDangerSignals("阿嬤體溫 43 度")).toContain("fever")
    expect(detectDangerSignals("阿嬤今天沒有跌倒")).toEqual([])
  })
})

describe("createBenchmarkReportStore 狀態與錯誤恢復", () => {
  it("匯入無效檔案時保留前一份成功載入的報告，不退回空白或破壞畫面狀態", () => {
    const { benchmarkFixture } = useEvalDataset()
    const store = createBenchmarkReportStore(benchmarkFixture)

    expect(store.isUsingDemoSnapshot.value).toBe(true)
    expect(store.providerIds.value).toEqual(["openai", "gemini", "flash-lite-baseline"])

    const customReport = JSON.stringify({
      fixtureVersion: "v0",
      judgeEnabled: false,
      judgeModelId: null,
      generatedAt: "2026-12-27T01:00:00.000Z",
      results: {
        gemini: [
          {
            id: "zh-001",
            mode: "zh",
            failureModes: ["wrong-person"],
            output: "Apakah Ama sudah minum obatnya?",
            latencyMs: 680,
            hardCheck: {
              missingMustContain: [],
              hitMustNotContain: [],
              missingNumbers: [],
              repeatedSource: false,
              hitLabelMarkers: [],
              simplifiedLeak: [],
              missingStyle: [],
              hitStyleForbidden: []
            },
            hardPass: true,
            judge: null,
            judgeError: false
          }
        ]
      }
    })

    const firstOk = store.importReportText(customReport, "my-run.json")
    expect(firstOk).toBe(true)
    expect(store.isUsingDemoSnapshot.value).toBe(false)
    expect(store.importedFileName.value).toBe("my-run.json")
    expect(store.providerIds.value).toEqual(["gemini"])

    // 第二次故意匯入壞 JSON：必須回傳 false、記錄錯誤，且保留剛才載入成功的 my-run.json
    const secondOk = store.importReportText("{broken", "corrupted.json")
    expect(secondOk).toBe(false)
    expect(store.importError.value).toBeTruthy()
    expect(store.importedFileName.value).toBe("my-run.json")
    expect(store.providerIds.value).toEqual(["gemini"])

    // 還原內建示範快照
    store.resetToDemoSnapshot()
    expect(store.isUsingDemoSnapshot.value).toBe(true)
    expect(store.importError.value).toBeNull()
    expect(store.importedFileName.value).toBeNull()
  })
})
