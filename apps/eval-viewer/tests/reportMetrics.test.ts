// 檔案用途：驗證 Benchmark 報告 JSON 解析守門與「三層嚴格分離、FAIL 句絕不計入語氣平均分」的核心統計邏輯。
// 所在層：apps/eval-viewer/tests，供 Vitest 單元測試執行。
// 主要關聯：測試 utils/reportMetrics.ts，確保評測指標不會被流暢但錯誤的譯文稀釋。

import { describe, expect, it } from "vitest"
import type { BenchmarkItemRunResult } from "~/types/eval"
import {
  isItemAllPass,
  parseAndValidateReportJson,
  summarizeProviderRun
} from "~/utils/reportMetrics"

const makeRun = (overrides: Partial<BenchmarkItemRunResult>): BenchmarkItemRunResult => ({
  id: "zh-001",
  mode: "zh",
  failureModes: ["wrong-person"],
  output: "Apakah Ama sudah minum obatnya?",
  latencyMs: 1000,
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
  judge: {
    id: "zh-001",
    hard: {
      direction: true,
      negation: true,
      numbers: true,
      noAddedInfo: true,
      certainty: true
    },
    hardFailReasons: [],
    scores: { tone: 1, naturalness: 1, cultural: 1 },
    softening: "none",
    comment: "合格"
  },
  judgeError: false,
  ...overrides
})

describe("summarizeProviderRun 三層指標防誤用規則", () => {
  it("硬性 FAIL 的句子即使評審給滿分 2 分，也絕不能計入 Tier 3 語氣平均分與分布", () => {
    const passWithScoreOne = makeRun({
      id: "zh-001",
      mode: "zh",
      hardPass: true,
      latencyMs: 900,
      judge: {
        id: "zh-001",
        hard: {
          direction: true,
          negation: true,
          numbers: true,
          noAddedInfo: true,
          certainty: true
        },
        hardFailReasons: [],
        scores: { tone: 1, naturalness: 1, cultural: 2 },
        softening: "none",
        comment: "意思正確但略生硬"
      }
    })

    // 刻意構造一題「語氣滿分 2、但硬性規則 FAIL（問錯吃藥對象）」的危險譯文
    const fluentButWrongFail = makeRun({
      id: "id-003",
      mode: "id",
      failureModes: ["dropped-negation"],
      hardPass: false,
      latencyMs: 1500,
      judge: {
        id: "id-003",
        hard: {
          direction: true,
          negation: false,
          numbers: true,
          noAddedInfo: true,
          certainty: true
        },
        hardFailReasons: ["否定遺失"],
        scores: { tone: 2, naturalness: 2, cultural: 2 },
        softening: "forbidden",
        comment: "流暢但意思相反"
      }
    })

    const summary = summarizeProviderRun("openai", [passWithScoreOne, fluentButWrongFail], true)

    expect(summary.hardPassCount).toBe(1)
    expect(summary.hardPassRate).toBe(0.5)
    expect(summary.byMode.zh.rate).toBe(1)
    expect(summary.byMode.id.rate).toBe(0)

    // 只允許採計那 1 句 hardPass === true 的分數（tone = 1），若混入 FAIL 句就會變成 1.5
    expect(summary.judgedHardPassCount).toBe(1)
    expect(summary.passOnlyAverageScores).toEqual({
      tone: 1,
      naturalness: 1,
      cultural: 2
    })
    expect(summary.scoreDistribution?.tone).toEqual({ 0: 0, 1: 1, 2: 0 })
  })

  it("Tier 2 風格檢查應獨立統計，不影響 Tier 1 硬性 PASS", () => {
    const passButMissingStyle = makeRun({
      id: "id-013",
      mode: "id",
      hardPass: true,
      hardCheck: {
        missingMustContain: [],
        hitMustNotContain: [],
        missingNumbers: [],
        repeatedSource: false,
        hitLabelMarkers: [],
        simplifiedLeak: [],
        missingStyle: ["siti"],
        hitStyleForbidden: []
      }
    })

    const summary = summarizeProviderRun("gemini", [passButMissingStyle], false)
    expect(summary.hardPassRate).toBe(1)
    expect(summary.styleBucket.pass).toBe(0)
    expect(summary.styleBucket.rate).toBe(0)
    expect(summary.passOnlyAverageScores).toBeNull()
  })
})

describe("parseAndValidateReportJson 匯入驗證", () => {
  it("拒絕損壞的 JSON 或缺少 results 的結構並回傳可讀錯誤", () => {
    const badSyntax = parseAndValidateReportJson("{bad-json")
    expect(badSyntax.ok).toBe(false)
    if (!badSyntax.ok) {
      expect(badSyntax.error).toContain("JSON 語法解析失敗")
    }

    const emptyProviders = parseAndValidateReportJson(
      JSON.stringify({ fixtureVersion: "v0", judgeEnabled: false, results: {} })
    )
    expect(emptyProviders.ok).toBe(false)
    if (!emptyProviders.ok) {
      expect(emptyProviders.error).toContain("沒有任何 Provider")
    }
  })

  it("成功解析符合 benchmark-translation.ts 輸出格式的報告並標記 isDemoSnapshot 為 false", () => {
    const validRaw = JSON.stringify({
      fixtureVersion: "v0",
      judgeEnabled: true,
      judgeModelId: "gemini",
      generatedAt: "2026-12-27T00:00:00.000Z",
      results: {
        openai: [makeRun({ id: "zh-001" })]
      }
    })

    const parsed = parseAndValidateReportJson(validRaw)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.report.isDemoSnapshot).toBe(false)
      expect(parsed.report.results.openai).toHaveLength(1)
    }
  })

  it("拒絕省略 judge 或 judge 結構不完整的報告，避免統計函式在讀取 scores 時崩潰", () => {
    const { judge: _omitted, ...missingJudgeItem } = makeRun({ id: "zh-001" })
    const missingJudge = parseAndValidateReportJson(
      JSON.stringify({
        fixtureVersion: "v0",
        judgeEnabled: true,
        results: { openai: [missingJudgeItem] }
      })
    )
    expect(missingJudge.ok).toBe(false)

    const incompleteJudge = parseAndValidateReportJson(
      JSON.stringify({
        fixtureVersion: "v0",
        judgeEnabled: true,
        results: {
          openai: [
            {
              ...makeRun({ id: "zh-001" }),
              judge: { id: "zh-001", scores: { tone: 2 } }
            }
          ]
        }
      })
    )
    expect(incompleteJudge.ok).toBe(false)

    const invalidScoreValue = parseAndValidateReportJson(
      JSON.stringify({
        fixtureVersion: "v0",
        judgeEnabled: true,
        results: {
          openai: [
            {
              ...makeRun({ id: "zh-001" }),
              judge: {
                ...makeRun({ id: "zh-001" }).judge!,
                scores: { tone: 3, naturalness: 1, cultural: 1 }
              }
            }
          ]
        }
      })
    )
    expect(invalidScoreValue.ok).toBe(false)
  })
})

describe("isItemAllPass 局部報告篩選", () => {
  it("未測題目與缺少任一 Provider 結果時不得視為全數 PASS", () => {
    const pass = makeRun({ id: "zh-001", hardPass: true })
    const fail = makeRun({ id: "zh-001", hardPass: false })

    expect(isItemAllPass([], { openai: pass })).toBe(false)
    expect(isItemAllPass(["gemini"], {})).toBe(false)
    expect(isItemAllPass(["openai", "gemini"], { openai: pass })).toBe(false)
    expect(isItemAllPass(["openai", "gemini"], { openai: pass, gemini: fail })).toBe(false)
    expect(isItemAllPass(["openai", "gemini"], { openai: pass, gemini: pass })).toBe(true)
  })

  it("拒絕匯入包含 __proto__ / constructor 等保留關鍵字的報告且不污染 Object.prototype", () => {
    const evilProvider = parseAndValidateReportJson(
      `{"fixtureVersion":"v0","judgeEnabled":false,"results":{"__proto__":[${JSON.stringify(makeRun({ id: "zh-001" }))}]}}`
    )
    expect(evilProvider.ok).toBe(false)

    const evilFailureMode = parseAndValidateReportJson(
      JSON.stringify({
        fixtureVersion: "v0",
        judgeEnabled: false,
        results: {
          openai: [makeRun({ id: "zh-001", failureModes: ["__proto__"] })]
        }
      })
    )
    expect(evilFailureMode.ok).toBe(false)

    const evilItemId = parseAndValidateReportJson(
      JSON.stringify({
        fixtureVersion: "v0",
        judgeEnabled: false,
        results: {
          openai: [makeRun({ id: "constructor" })]
        }
      })
    )
    expect(evilItemId.ok).toBe(false)
    expect(Object.hasOwn(Object.prototype, "total")).toBe(false)
    expect(Object.hasOwn(Object.prototype, "pass")).toBe(false)
  })
})
