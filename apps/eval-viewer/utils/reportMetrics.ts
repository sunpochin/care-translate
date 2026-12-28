// 檔案用途：解析與驗證本地匯入的 benchmark JSON 報告，並依規格計算「絕不合併總分」的三層評測指標。
// 所在層：apps/eval-viewer/utils，為純函式統計核心，不依賴 DOM 或 Vue 響應式 API，方便獨立單元測試。
// 主要關聯：實作 docs/quality/care-translation-benchmark.md 第 3 節防誤用規範，供 useBenchmarkReport composable 呼叫。

import type {
  BenchmarkItemRunResult,
  BenchmarkMode,
  BenchmarkReportJson,
  HardCheckResult,
  JudgeHardChecks,
  JudgeResult,
  JudgeScores,
  ProviderTierSummary,
  RateBucket,
  ScoreAxis,
  ScoreDistribution
} from "~/types/eval"

export type ParseReportOutcome =
  | { ok: true; report: BenchmarkReportJson }
  | { ok: false; error: string }

const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === "object" && val !== null && !Array.isArray(val)

const isStringArray = (val: unknown): val is string[] =>
  Array.isArray(val) && val.every((v) => typeof v === "string")

const isValidHardCheck = (val: unknown): val is HardCheckResult => {
  if (!isRecord(val)) return false
  return (
    isStringArray(val.missingMustContain) &&
    isStringArray(val.hitMustNotContain) &&
    isStringArray(val.missingNumbers) &&
    typeof val.repeatedSource === "boolean" &&
    isStringArray(val.hitLabelMarkers) &&
    isStringArray(val.simplifiedLeak) &&
    isStringArray(val.missingStyle) &&
    isStringArray(val.hitStyleForbidden)
  )
}

const isValidJudgeScore = (val: unknown): val is 0 | 1 | 2 =>
  val === 0 || val === 1 || val === 2

const isValidJudgeHardChecks = (val: unknown): val is JudgeHardChecks => {
  if (!isRecord(val)) return false
  return (
    typeof val.direction === "boolean" &&
    typeof val.negation === "boolean" &&
    typeof val.numbers === "boolean" &&
    typeof val.noAddedInfo === "boolean" &&
    typeof val.certainty === "boolean"
  )
}

const isValidJudgeScores = (val: unknown): val is JudgeScores => {
  if (!isRecord(val)) return false
  return (
    isValidJudgeScore(val.tone) &&
    isValidJudgeScore(val.naturalness) &&
    isValidJudgeScore(val.cultural)
  )
}

const isValidJudgeResult = (val: unknown): val is JudgeResult => {
  if (!isRecord(val)) return false
  return (
    typeof val.id === "string" &&
    isValidJudgeHardChecks(val.hard) &&
    isStringArray(val.hardFailReasons) &&
    isValidJudgeScores(val.scores) &&
    (val.softening === "none" || val.softening === "allowed" || val.softening === "forbidden") &&
    typeof val.comment === "string"
  )
}

const isValidItemRunResult = (val: unknown): val is BenchmarkItemRunResult => {
  if (!isRecord(val)) return false
  if (typeof val.id !== "string" || (val.mode !== "zh" && val.mode !== "id")) return false
  if (!isStringArray(val.failureModes)) return false
  if (val.output !== null && typeof val.output !== "string") return false
  if (typeof val.latencyMs !== "number" || Number.isNaN(val.latencyMs)) return false
  if (val.hardCheck !== null && !isValidHardCheck(val.hardCheck)) return false
  if (typeof val.hardPass !== "boolean" || typeof val.judgeError !== "boolean") return false
  // 必須明確為 null 或完整 JudgeResult；若缺少或殘缺，summarizeProviderRun() 會把 undefined !== null 當成已評分並在讀 scores 時拋錯
  if (val.judge !== null && !isValidJudgeResult(val.judge)) return false
  return true
}

// 匯入報告前先做執行期結構驗證：失敗時回傳明確中文錯誤，讓呼叫端保留上一份有效報告，避免壞檔清空整個畫面
export const parseAndValidateReportJson = (rawText: string): ParseReportOutcome => {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return {
      ok: false,
      error: "JSON 語法解析失敗，請確認匯入的是 scripts/out/benchmark-*.json 完整檔案。"
    }
  }

  if (!isRecord(parsed)) {
    return { ok: false, error: "報告根節點必須是 JSON 物件。" }
  }

  if (typeof parsed.fixtureVersion !== "string" || !parsed.fixtureVersion.trim()) {
    return { ok: false, error: "缺少有效的 fixtureVersion 欄位（例如 \"v0\"）。" }
  }

  if (typeof parsed.judgeEnabled !== "boolean") {
    return { ok: false, error: "缺少布林型別的 judgeEnabled 欄位。" }
  }

  if (!isRecord(parsed.results)) {
    return { ok: false, error: "缺少 results 物件（應為 providerId 對應結果陣列）。" }
  }

  const providerEntries = Object.entries(parsed.results)
  if (providerEntries.length === 0) {
    return { ok: false, error: "報告的 results 內沒有任何 Provider 跑分資料。" }
  }

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"])
const isSafeRecordKey = (key: string): boolean => !RESERVED_KEYS.has(key)

const validatedResults: Record<string, BenchmarkItemRunResult[]> = Object.create(null)
  for (const [providerId, list] of providerEntries) {
    if (!isSafeRecordKey(providerId)) {
      return { ok: false, error: `Provider ID「${providerId}」為保留關鍵字，已拒絕匯入。` }
    }
    if (!Array.isArray(list) || list.length === 0) {
      return { ok: false, error: `Provider「${providerId}」的結果必須是非空陣列。` }
    }
    const validatedItems: BenchmarkItemRunResult[] = []
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i]
      if (!isValidItemRunResult(entry)) {
        return {
          ok: false,
          error: `Provider「${providerId}」第 ${i + 1} 筆題目結構不符合 Benchmark 報告規格。`
        }
      }
      if (!isSafeRecordKey(entry.id) || entry.failureModes.some((fm) => !isSafeRecordKey(fm))) {
        return {
          ok: false,
          error: `Provider「${providerId}」第 ${i + 1} 筆含保留關鍵字欄位，已拒絕匯入。`
        }
      }
      validatedItems.push(entry)
    }
    validatedResults[providerId] = validatedItems
  }

  return {
    ok: true,
    report: {
      fixtureVersion: parsed.fixtureVersion,
      judgeEnabled: parsed.judgeEnabled,
      judgeModelId: typeof parsed.judgeModelId === "string" ? parsed.judgeModelId : null,
      generatedAt:
        typeof parsed.generatedAt === "string" ? parsed.generatedAt : new Date().toISOString(),
      isDemoSnapshot: false,
      results: validatedResults
    }
  }
}

const makeBucket = (pass = 0, total = 0): RateBucket => ({
  pass,
  total,
  rate: total > 0 ? pass / total : 0
})

// 與 scripts/benchmark-translation.ts 採用一致的百分位數索引算法，確保 CLI 與網頁數字完全吻合
export const computePercentile = (values: readonly number[], p: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[index] ?? 0
}

export const isStyleCheckPass = (result: BenchmarkItemRunResult): boolean =>
  result.hardCheck !== null &&
  result.hardCheck.missingStyle.length === 0 &&
  result.hardCheck.hitStyleForbidden.length === 0

export const summarizeProviderRun = (
  providerId: string,
  results: readonly BenchmarkItemRunResult[],
  judgeEnabled: boolean
): ProviderTierSummary => {
  const modeCounts: Record<BenchmarkMode, { pass: number; total: number }> = {
    zh: { pass: 0, total: 0 },
    id: { pass: 0, total: 0 }
  }
  // 使用 null prototype 物件避免外部匯入 JSON 的 __proto__/constructor 鍵污染原型鏈。
  const failureCounts: Record<string, { pass: number; total: number }> = Object.create(null)
  let hardPassCount = 0
  let stylePassCount = 0
  let judgeErrorCount = 0

  for (const item of results) {
    if (item.hardPass) hardPassCount += 1
    if (isStyleCheckPass(item)) stylePassCount += 1
    if (item.judgeError) judgeErrorCount += 1

    const modeBucket = modeCounts[item.mode]
    modeBucket.total += 1
    if (item.hardPass) modeBucket.pass += 1

    for (const fm of item.failureModes) {
      const fmBucket = failureCounts[fm] ?? { pass: 0, total: 0 }
      fmBucket.total += 1
      if (item.hardPass) fmBucket.pass += 1
      failureCounts[fm] = fmBucket
    }
  }

  // 防誤用鐵律（Benchmark 規格第 3 節）：0–2 語氣分「只針對硬性 PASS 的句子」計算。
  // 一句流暢客氣但把「不用跟」翻成「必須跟」的譯文在照護情境是危險負分，絕不能拿語氣分去稀釋或平均。
  const judgedHardPasses = results.filter(
    (r): r is BenchmarkItemRunResult & { judge: NonNullable<BenchmarkItemRunResult["judge"]> } =>
      r.hardPass && r.judge !== null
  )

  let passOnlyAverageScores: ProviderTierSummary["passOnlyAverageScores"] = null
  let scoreDistribution: ScoreDistribution | null = null

  if (judgeEnabled && judgedHardPasses.length > 0) {
    const axes: readonly ScoreAxis[] = ["tone", "naturalness", "cultural"]
    const dist = {
      tone: { 0: 0, 1: 0, 2: 0 },
      naturalness: { 0: 0, 1: 0, 2: 0 },
      cultural: { 0: 0, 1: 0, 2: 0 }
    } satisfies ScoreDistribution

    let toneSum = 0
    let naturalnessSum = 0
    let culturalSum = 0

    for (const r of judgedHardPasses) {
      toneSum += r.judge.scores.tone
      naturalnessSum += r.judge.scores.naturalness
      culturalSum += r.judge.scores.cultural
      for (const axis of axes) {
        const score = r.judge.scores[axis]
        dist[axis][score] += 1
      }
    }

    passOnlyAverageScores = {
      tone: toneSum / judgedHardPasses.length,
      naturalness: naturalnessSum / judgedHardPasses.length,
      cultural: culturalSum / judgedHardPasses.length
    }
    scoreDistribution = dist
  }

  const byFailureMode: Record<string, RateBucket> = Object.create(null)
  for (const [fm, counts] of Object.entries(failureCounts)) {
    byFailureMode[fm] = makeBucket(counts.pass, counts.total)
  }

  const latencies = results.map((r) => r.latencyMs)

  return {
    providerId,
    itemCount: results.length,
    hardPassCount,
    hardPassRate: results.length > 0 ? hardPassCount / results.length : 0,
    byMode: {
      zh: makeBucket(modeCounts.zh.pass, modeCounts.zh.total),
      id: makeBucket(modeCounts.id.pass, modeCounts.id.total)
    },
    byFailureMode,
    styleBucket: makeBucket(stylePassCount, results.length),
    judgedHardPassCount: judgedHardPasses.length,
    judgeErrorCount,
    passOnlyAverageScores,
    scoreDistribution,
    p50LatencyMs: computePercentile(latencies, 50),
    p95LatencyMs: computePercentile(latencies, 95)
  }
}

// 局部報告中缺少結果代表「未測」，不可因沒有 FAIL 就誤列為「全數 PASS」；必須所有選定 Provider 都有 hardPass === true 紀錄
export const isItemAllPass = (
  providerIds: readonly string[],
  runsByProvider: Readonly<Record<string, BenchmarkItemRunResult | undefined>>
): boolean =>
  providerIds.length > 0 &&
  providerIds.every((pid) => Object.hasOwn(runsByProvider, pid) && runsByProvider[pid]?.hardPass === true)

export const summarizeBenchmarkReport = (
  report: BenchmarkReportJson
): ProviderTierSummary[] =>
  Object.entries(report.results).map(([providerId, items]) =>
    summarizeProviderRun(providerId, items, report.judgeEnabled)
  )
