// 檔案用途：驗證 scripts/benchmark-translation.ts 的評審解析與專用翻譯 API 基準對照輔助函式。
// 所在層：test/scripts，保護跑分腳本的純函式邏輯；不呼叫任何真實 API，只測純函式。
// 主要關聯：scripts/benchmark-translation.ts 的 parseJudgeJson、BENCHMARK_PROVIDERS、selectRunnableProviderIds 與 buildComparisonLines；
// 規則來源見 docs/quality/care-translation-benchmark.md 第 7.2 節的評審輸出格式。

import { describe, expect, it, vi } from "vitest"
import type { Env } from "../../src/config/env"
import {
  BENCHMARK_PROVIDERS,
  buildComparisonLines,
  isSupportedJudgeModel,
  parseJudgeJson,
  selectRunnableProviderIds,
  summarizeProvider,
  type ItemResult
} from "../../scripts/benchmark-translation"

const VALID_JUDGE_JSON = JSON.stringify({
  id: "zh-001",
  hard: {
    direction: true,
    negation: true,
    numbers: true,
    noAddedInfo: true,
    certainty: true
  },
  hardFailReasons: [],
  scores: { tone: 2, naturalness: 2, cultural: 2 },
  softening: "none",
  comment: "自然、保留人物與否定。"
})

describe("parseJudgeJson（Issue #73 Codex review）", () => {
  it("接受格式完整的評審輸出", () => {
    expect(parseJudgeJson(VALID_JUDGE_JSON)).toEqual(JSON.parse(VALID_JUDGE_JSON))
  })

  it("接受夾在 Markdown 程式碼框或說明文字裡的 JSON", () => {
    const wrapped = "這是我的判斷：\n```json\n" + VALID_JUDGE_JSON + "\n```"
    expect(parseJudgeJson(wrapped)).toEqual(JSON.parse(VALID_JUDGE_JSON))
  })

  it("拒絕空物件，不會讓 summarizeProvider 存取 scores 時整組報告崩潰", () => {
    expect(parseJudgeJson("{}")).toBeNull()
  })

  it("拒絕缺少 scores 欄位的輸出", () => {
    const { scores: _scores, ...withoutScores } = JSON.parse(VALID_JUDGE_JSON)
    expect(parseJudgeJson(JSON.stringify(withoutScores))).toBeNull()
  })

  it("拒絕 scores 欄位型別錯誤（例如分數超出 0-2）", () => {
    const invalid = {
      ...JSON.parse(VALID_JUDGE_JSON),
      scores: { tone: 5, naturalness: 2, cultural: 2 }
    }
    expect(parseJudgeJson(JSON.stringify(invalid))).toBeNull()
  })

  it("拒絕 hard 欄位缺項", () => {
    const invalid = JSON.parse(VALID_JUDGE_JSON)
    delete invalid.hard.certainty
    expect(parseJudgeJson(JSON.stringify(invalid))).toBeNull()
  })

  it("拒絕 softening 不在允許的列舉值裡", () => {
    const invalid = { ...JSON.parse(VALID_JUDGE_JSON), softening: "maybe" }
    expect(parseJudgeJson(JSON.stringify(invalid))).toBeNull()
  })

  it("完全不是 JSON 的字串回傳 null", () => {
    expect(parseJudgeJson("抱歉，我無法判斷這句話。")).toBeNull()
  })
})

const makeItemResult = (overrides: Partial<ItemResult> = {}): ItemResult => ({
  id: "zh-001",
  mode: "zh",
  failureModes: ["dropped-negation"],
  output: "Nenek belum minum obat.",
  latencyMs: 120,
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
  judgeError: false,
  ...overrides
})

describe("benchmark 專用翻譯 API 整合", () => {
  const baseEnv: Env = {
    LINE_CHANNEL_SECRET: "unused",
    LINE_CHANNEL_ACCESS_TOKEN: "unused",
    GEMINI_API_KEY: "gemini-key"
  }

  it("BENCHMARK_PROVIDERS 納入 google_translate，且維持 caregiverTone: false 讓 benchmark 可明確呼叫", () => {
    expect(BENCHMARK_PROVIDERS.google_translate.id).toBe("google_translate")
    expect(BENCHMARK_PROVIDERS.google_translate.capabilities.caregiverTone).toBe(false)
    expect(typeof BENCHMARK_PROVIDERS.google_translate.translateText).toBe("function")
  })

  it("缺乏 GOOGLE_TRANSLATE_API_KEY 時安全略過並提示，未知 provider 會報錯但不阻斷其他 provider", () => {
    const logInfo = vi.fn()
    const logError = vi.fn()

    const runnable = selectRunnableProviderIds(
      ["gemini", "google_translate", "unknown_api"],
      baseEnv,
      logInfo,
      logError
    )

    expect(runnable).toEqual(["gemini"])
    expect(logInfo).toHaveBeenCalledWith(expect.stringContaining("google_translate"))
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("unknown_api"))
  })

  it("只允許 LLM 型 provider 擔任評審，拒絕 google_translate", () => {
    expect(isSupportedJudgeModel("gemini")).toBe(true)
    expect(isSupportedJudgeModel("openai")).toBe(true)
    expect(isSupportedJudgeModel("google_translate")).toBe(false)
  })

  it("buildComparisonLines 列出 PASS 率、延遲、caregiverTone 與判定不一致的題目輸出", () => {
    const geminiItems = [
      makeItemResult({ id: "zh-001", output: "Nenek belum minum obat.", latencyMs: 4200 }),
      makeItemResult({ id: "zh-002", output: "Tolong istirahat dulu.", latencyMs: 3800 })
    ]
    const googleItems = [
      makeItemResult({ id: "zh-001", output: "Nenek belum minum obat.", latencyMs: 250 }),
      makeItemResult({
        id: "zh-002",
        output: "Harus istirahat sekarang.",
        latencyMs: 180,
        hardCheck: {
          missingMustContain: [],
          hitMustNotContain: ["harus"],
          missingNumbers: [],
          repeatedSource: false,
          hitLabelMarkers: [],
          simplifiedLeak: [],
          missingStyle: [],
          hitStyleForbidden: []
        },
        hardPass: false
      })
    ]

    const lines = buildComparisonLines(
      [
        summarizeProvider("gemini", geminiItems),
        summarizeProvider("google_translate", googleItems)
      ],
      { gemini: geminiItems, google_translate: googleItems }
    )
    const text = lines.join("\n")

    expect(text).toContain("gemini | true | 2/2 (100.0%)")
    expect(text).toContain("google_translate | false | 1/2 (50.0%)")
    expect(text).toContain("250ms")
    expect(text).toContain("zh-002:")
    expect(text).toContain("Harus istirahat sekarang.")
    expect(text).not.toContain("  zh-001:")
  })
})
