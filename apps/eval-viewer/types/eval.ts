// 檔案用途：定義 Eval Viewer 前端共用的領域型別（對齊根目錄 benchmarkRules、benchmark-translation 與 safetyGuard）。
// 所在層：apps/eval-viewer/types，供 composables、utils、pages 與元件測試引用。
// 主要關聯：直接重用 @care-benchmark-rules 與 @care-safety-guard 的核心型別，避免前後端定義分叉。

import type {
  BenchmarkFixture,
  BenchmarkItem,
  BenchmarkMode,
  HardCheckResult
} from "@care-benchmark-rules"
import type { DangerCategory } from "@care-safety-guard"

export type { BenchmarkFixture, BenchmarkItem, BenchmarkMode, HardCheckResult, DangerCategory }

export type ScoreAxis = "tone" | "naturalness" | "cultural"
export type SofteningVerdict = "none" | "allowed" | "forbidden"

export interface JudgeHardChecks {
  direction: boolean
  negation: boolean
  numbers: boolean
  noAddedInfo: boolean
  certainty: boolean
}

export interface JudgeScores {
  tone: 0 | 1 | 2
  naturalness: 0 | 1 | 2
  cultural: 0 | 1 | 2
}

export interface JudgeResult {
  id: string
  hard: JudgeHardChecks
  hardFailReasons: string[]
  scores: JudgeScores
  softening: SofteningVerdict
  comment: string
}

export interface BenchmarkItemRunResult {
  id: string
  mode: BenchmarkMode
  failureModes: string[]
  output: string | null
  latencyMs: number
  hardCheck: HardCheckResult | null
  hardPass: boolean
  judge: JudgeResult | null
  judgeError: boolean
}

export interface BenchmarkReportJson {
  fixtureVersion: string
  judgeEnabled: boolean
  judgeModelId: string | null
  generatedAt: string
  // 區分「內建示範快照」與「使用者匯入的真實 benchmark-translation.ts 報告」，避免誤導審查者將示範資料當成正式 API 跑分
  isDemoSnapshot?: boolean
  demoNote?: string
  results: Record<string, BenchmarkItemRunResult[]>
}

export interface RateBucket {
  pass: number
  total: number
  rate: number
}

export type ScoreDistribution = Record<ScoreAxis, Record<0 | 1 | 2, number>>

export interface ProviderTierSummary {
  providerId: string
  itemCount: number
  // 第一層：硬性 PASS/FAIL（程式規則 AND 評審五項硬性布林）
  hardPassCount: number
  hardPassRate: number
  byMode: Record<BenchmarkMode, RateBucket>
  byFailureMode: Record<string, RateBucket>
  // 第二層：風格檢查（獨立回報，絕不併入硬性 PASS）
  styleBucket: RateBucket
  // 第三層：0–2 語氣／自然度／文化契合度（僅針對 hardPass === true 的句子採計，防止流暢但意思錯誤的譯文拉高平均）
  judgedHardPassCount: number
  judgeErrorCount: number
  passOnlyAverageScores: {
    tone: number
    naturalness: number
    cultural: number
  } | null
  scoreDistribution: ScoreDistribution | null
  p50LatencyMs: number
  p95LatencyMs: number
}

export type SafetySuppressionType =
  | "negation"
  | "hypothetical"
  | "question"
  | "history"
  | "homonym"
  | "object-not-person"
  | "below-threshold"
  | "no-signal"

export interface SafetyFixtureItem {
  id: string
  mode: BenchmarkMode
  source: string
  expectedCategories: DangerCategory[]
  suppression?: SafetySuppressionType
  notes: string
}

export interface SafetyFixture {
  version: string
  spec: string
  items: SafetyFixtureItem[]
}

export interface EvaluatedSafetyItem extends SafetyFixtureItem {
  actualCategories: DangerCategory[]
  passed: boolean
  isPositiveCase: boolean
}
