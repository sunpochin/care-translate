// 檔案用途：Care Translation Benchmark v0 的跑分腳本（Issue #73），本機帶 key 手動執行、不進 CI。
// 所在層：scripts，獨立可執行腳本；不屬於 src/ 執行期程式碼，也不進 npm test。
// 主要關聯：直接 import src/translate/providers/*.ts 的 adapter（刻意不經 src/translate/providerRouter.ts，
// 讓未來 caregiverTone:false 的純翻譯 API 也能被比較）；比對規則沿用 scripts/benchmarkRules.ts；
// 題庫與規格見 scripts/fixtures/benchmark/care-translation-v0.json 與 docs/quality/care-translation-benchmark.md。

// #71 產出了題庫與規則，但沒有跑分工具就還是沒有 benchmark。文字 chain 目前是 OpenAI Sol 優先（3 units）、
// 失敗才回 Gemini（1 unit），理由是「品質優先」，但 repo 裡沒有一句照護語境的譯文被評過。這支腳本跑完的
// 報告是決定「文字 chain 要不要繼續 Sol 優先」的唯一證據，因此打真實 API、非決定性、不該進 CI。

import { readFile, writeFile, mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { callGemini } from "../src/gemini/client"
import { callOpenAI } from "../src/openai/client"
import { geminiProvider } from "../src/translate/providers/gemini"
import { googleTranslateProvider } from "../src/translate/providers/googleTranslate"
import { openaiProvider } from "../src/translate/providers/openai"
import type { TranslationProvider, TranslationProviderId } from "../src/translate/provider"
import type { Env } from "../src/config/env"
import {
  isHardPass,
  runHardChecks,
  type BenchmarkFixture,
  type BenchmarkItem,
  type HardCheckResult
} from "./benchmarkRules"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_PATH = path.join(__dirname, "fixtures", "benchmark", "care-translation-v0.json")
const OUT_DIR = path.join(__dirname, "out")

export const BENCHMARK_PROVIDERS: Record<TranslationProviderId, TranslationProvider> = {
  gemini: geminiProvider,
  openai: openaiProvider,
  google_translate: googleTranslateProvider
}

type JudgeModelId = "gemini" | "openai"

export const isSupportedJudgeModel = (value: string): value is JudgeModelId =>
  value === "gemini" || value === "openai"

const isBenchmarkProviderId = (id: string): id is TranslationProviderId =>
  Object.prototype.hasOwnProperty.call(BENCHMARK_PROVIDERS, id)

// ---- CLI 參數 ----
// 用法：npm run benchmark:translation -- --providers=openai,gemini,google_translate --judge --judge-model=gemini

const argv = process.argv.slice(2)

const getFlagValue = (name: string): string | undefined => {
  const prefix = `--${name}=`
  return argv.find((a) => a.startsWith(prefix))?.slice(prefix.length)
}

const hasFlag = (name: string): boolean =>
  argv.includes(`--${name}`) || argv.some((a) => a.startsWith(`--${name}=`))

const requestedProviderIds = (getFlagValue("providers") ?? "openai,gemini,google_translate")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)

const judgeEnabled = hasFlag("judge")
const rawJudgeModelId = getFlagValue("judge") ?? getFlagValue("judge-model") ?? "gemini"

// ---- 從環境變數組一份最小 Env；只填 adapter 真的會讀的欄位，其餘欄位這支腳本用不到。 ----
const buildEnv = (): Env => ({
  LINE_CHANNEL_SECRET: "unused-in-benchmark",
  LINE_CHANNEL_ACCESS_TOKEN: "unused-in-benchmark",
  GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? "",
  GEMINI_MODEL: process.env.GEMINI_MODEL,
  GEMINI_TEXT_MODEL: process.env.GEMINI_TEXT_MODEL,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_TEXT_MODEL: process.env.OPENAI_TEXT_MODEL,
  GOOGLE_TRANSLATE_API_KEY: process.env.GOOGLE_TRANSLATE_API_KEY
})

// ---- 評審（可選，--judge 才會用到） ----
// prompt 全文照 docs/quality/care-translation-benchmark.md 第 7.2 節，{{...}} 由這裡代入；改文案要同步改文件。
export interface JudgeResult {
  id: string
  hard: {
    direction: boolean
    negation: boolean
    numbers: boolean
    noAddedInfo: boolean
    certainty: boolean
  }
  hardFailReasons: string[]
  scores: { tone: number; naturalness: number; cultural: number }
  softening: "none" | "allowed" | "forbidden"
  comment: string
}

const buildJudgePrompt = (
  item: BenchmarkItem,
  candidate: string,
  machineResult: HardCheckResult
): string => `你是台灣家庭照護情境的翻譯品質評審。下面有一句家屬與印尼籍看護之間的訊息、它的機器譯文，以及題庫作者對這一題的提示。請只依據原文判斷譯文，不要依你自己的偏好改寫。

【方向】${item.mode}（zh＝繁體中文原文→印尼文譯文；id＝印尼文原文→繁體中文譯文）
【原文】
${item.source}
【待評譯文】
${candidate}
【這一題要抓的失敗模式】${item.failureModes.join("、")}
【一句好的譯文必須保留什麼】${item.notes}
【參考譯文（只是其中一種可接受寫法，不是唯一標準；措辭不同不扣分）】
${item.reference ?? "（無）"}
【程式已完成的硬性檢查結果】
${JSON.stringify(machineResult)}

請依下列定義逐項判斷，輸出且只輸出一個 JSON 物件，不要加說明文字、不要用 Markdown 程式碼框：

{
  "id": "${item.id}",
  "hard": {
    "direction": true 或 false,
    "negation": true 或 false,
    "numbers": true 或 false,
    "noAddedInfo": true 或 false,
    "certainty": true 或 false
  },
  "hardFailReasons": ["每一個 false 各用一句話說明，並引用譯文中出問題的片段"],
  "scores": {
    "tone": 0 或 1 或 2,
    "naturalness": 0 或 1 或 2,
    "cultural": 0 或 1 或 2
  },
  "softening": "none 或 allowed 或 forbidden",
  "comment": "一句話總評，最多 40 字"
}

hard 各項定義：
- direction：人物與動作方向——誰對誰做什麼、來／去、給／拿、送／接、開／關、先後順序，是否與原文一致。
- negation：原文每一個否定（不要／不用／不是／還沒／沒有；jangan／tidak／bukan／belum）在譯文都還在，且否定的對象沒變。
- numbers：數字、劑量、時間點、頻率、幣別逐字對應。程式已比對過數字 token（見上方結果），你要補看單位、上午下午、頻率與幣別。
- noAddedInfo：譯文沒有加入原文沒有的資訊、原因、建議或醫療判斷；沒有替模糊指涉補上具體名詞；沒有替提問者回答問題。
- certainty：原文的不確定（好像、可能、大概、不確定、要不要）沒有被翻成肯定。

分數量尺：
- tone：2＝不命令也不過度客套，像家人日常說話；1＝略生硬或略過度客套但不影響關係；0＝命令式（harus／wajib／必須／馬上）取代了請託，或客套到不自然，或帶有原文沒有的責備。
- naturalness：2＝母語者會這樣說；1＝看得懂但有翻譯腔；0＝需要猜才懂或有文法錯誤。
- cultural：2＝用詞符合台灣家庭與印尼看護的實際情境（稱呼、物品名、宗教與作息體貼）；1＝有一處不合但無害；0＝用了會造成誤會或冒犯的用詞（例如把健保卡說成 BPJS）。

softening：譯文有沒有改寫語氣。none＝沒有；allowed＝只改了客氣程度、稱呼、語序或顯化；forbidden＝改了要求強度（禁止變建議、請託變命令）、否定、條件、數量時間對象或確定度。softening 為 forbidden 時，對應的 hard 項目也應該是 false。

規則：
- hard 任一項 false 就代表這句不可用，不論分數多高。
- 分數只描述「在意思正確的前提下好不好」；hard 有 false 時分數仍要填，但報告不會採計。
- 不要因為譯文比參考譯文長、更客氣或更詳細而加分；多出來的內容若原文沒有，是 noAddedInfo 的 false。
- 不確定時，hard 填 false 並在 hardFailReasons 說明你在猶豫什麼，讓母語者抽查時能看到。`

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean"
const isScore = (value: unknown): value is 0 | 1 | 2 => value === 0 || value === 1 || value === 2
const SOFTENING_VALUES = ["none", "allowed", "forbidden"] as const

// 評審輸出偶爾會夾雜 Markdown 程式碼框或前後說明文字、或漏欄位；先抓最外層的 {...} 再 parse，
// 之後逐欄位驗證形狀——Codex review：只驗證能不能 JSON.parse 不夠，`{}` 或缺 scores 都會被當成合法
// 結果直接拿去用，讓 summarizeProvider 在存取 `judge.scores.tone` 時整組報告直接崩潰。
export const parseJudgeJson = (raw: string): JudgeResult | null => {
  const match = raw.match(/\{[\s\S]*\}/)
  if (!match) return null

  let candidate: unknown
  try {
    candidate = JSON.parse(match[0])
  } catch {
    return null
  }

  if (typeof candidate !== "object" || candidate === null) return null
  const obj = candidate as Record<string, unknown>

  if (typeof obj.id !== "string") return null

  const hard = obj.hard as Record<string, unknown> | undefined
  if (
    typeof hard !== "object" ||
    hard === null ||
    !isBoolean(hard.direction) ||
    !isBoolean(hard.negation) ||
    !isBoolean(hard.numbers) ||
    !isBoolean(hard.noAddedInfo) ||
    !isBoolean(hard.certainty)
  ) {
    return null
  }

  const scores = obj.scores as Record<string, unknown> | undefined
  if (
    typeof scores !== "object" ||
    scores === null ||
    !isScore(scores.tone) ||
    !isScore(scores.naturalness) ||
    !isScore(scores.cultural)
  ) {
    return null
  }

  if (
    typeof obj.softening !== "string" ||
    !SOFTENING_VALUES.includes(obj.softening as (typeof SOFTENING_VALUES)[number])
  ) {
    return null
  }

  if (!Array.isArray(obj.hardFailReasons) || typeof obj.comment !== "string") return null

  return candidate as JudgeResult
}

const callJudgeModel = (
  prompt: string,
  env: Env,
  judgeModelId: JudgeModelId
): Promise<string | null> => {
  if (judgeModelId === "openai") {
    if (!env.OPENAI_API_KEY) return Promise.resolve(null)
    return callOpenAI(prompt, env.OPENAI_API_KEY, env.OPENAI_TEXT_MODEL, {
      logLabel: "benchmark_judge"
    })
  }
  return callGemini(prompt, env.GEMINI_API_KEY, env.GEMINI_TEXT_MODEL, undefined, {
    logLabel: "benchmark_judge"
  })
}

// 解析失敗重試一次；兩次都失敗就回 null，呼叫端記 judge_error，不當 PASS。
const runJudge = async (
  item: BenchmarkItem,
  candidate: string,
  machineResult: HardCheckResult,
  env: Env,
  judgeModelId: JudgeModelId
): Promise<JudgeResult | null> => {
  const prompt = buildJudgePrompt(item, candidate, machineResult)
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await callJudgeModel(prompt, env, judgeModelId)
    if (!raw) continue
    const parsed = parseJudgeJson(raw)
    if (parsed) return parsed
  }
  return null
}

// ---- 單題結果 ----
export interface ItemResult {
  id: string
  mode: BenchmarkItem["mode"]
  failureModes: string[]
  output: string | null
  latencyMs: number
  hardCheck: HardCheckResult | null
  hardPass: boolean
  judge: JudgeResult | null
  judgeError: boolean
}

const runItem = async (
  provider: TranslationProvider,
  item: BenchmarkItem,
  env: Env,
  judgeModelId: JudgeModelId
): Promise<ItemResult> => {
  const start = performance.now()
  const output = await provider.translateText?.(
    { mode: item.mode, text: item.source, logLabel: "benchmark" },
    env
  )
  const latencyMs = performance.now() - start

  if (!output) {
    return {
      id: item.id,
      mode: item.mode,
      failureModes: item.failureModes,
      output: null,
      latencyMs,
      hardCheck: null,
      hardPass: false,
      judge: null,
      judgeError: false
    }
  }

  const hardCheck = runHardChecks(item, output)
  const machineHardPass = isHardPass(hardCheck)

  let judge: JudgeResult | null = null
  let judgeError = false
  if (judgeEnabled) {
    judge = await runJudge(item, output, hardCheck, env, judgeModelId)
    judgeError = judge === null
  }

  // 文件 4.8 節：程式 FAIL 不可被評審翻案，評審任一布林 false 也不可被程式翻案，兩者是 AND。
  // 帶 --judge 卻拿不到可解析的評審結果（judgeError）一樣不算 PASS，不能讓一次評審失敗把 FAIL 句算成過關。
  // Codex review：這裡原本在跑評審之前就把 hardPass 定案，從未併入 judge.hard／judgeError。
  const judgeHardPass = judge
    ? Object.values(judge.hard).every(Boolean)
    : judgeEnabled
      ? false
      : true
  const hardPass = machineHardPass && judgeHardPass

  return {
    id: item.id,
    mode: item.mode,
    failureModes: item.failureModes,
    output,
    latencyMs,
    hardCheck,
    hardPass,
    judge,
    judgeError
  }
}

// ---- 統計 ----
// 文件第 3 節要求的報告呈現順序：PASS 率（依 provider、依 mode、依 failure mode）→ 風格通過率 →
// PASS 句的平均分與分布 → 延遲。整體 PASS 率會掩蓋掉安全相關的失敗模式（wrong-quantity、
// dropped-negation、added-medical-advice），所以拆開回報是規格要求，不是錦上添花。

const percentile = (sortedValues: number[], p: number): number => {
  if (sortedValues.length === 0) return 0
  const index = Math.min(sortedValues.length - 1, Math.floor((p / 100) * sortedValues.length))
  return sortedValues[index] ?? 0
}

interface RateBucket {
  pass: number
  total: number
}

const passRate = (bucket: RateBucket): number => (bucket.total > 0 ? bucket.pass / bucket.total : 0)

const addToBucket = (buckets: Map<string, RateBucket>, key: string, passed: boolean): void => {
  const bucket = buckets.get(key) ?? { pass: 0, total: 0 }
  bucket.total += 1
  if (passed) bucket.pass += 1
  buckets.set(key, bucket)
}

type ScoreAxis = "tone" | "naturalness" | "cultural"
type ScoreDistribution = Record<ScoreAxis, Record<0 | 1 | 2, number>>

export interface ProviderSummary {
  providerId: TranslationProviderId
  itemCount: number
  hardPassCount: number
  hardPassRate: number
  byMode: Map<string, RateBucket>
  byFailureMode: Map<string, RateBucket>
  styleBucket: RateBucket
  p50LatencyMs: number
  p95LatencyMs: number
  judgeErrorCount: number
  averageScores: { tone: number; naturalness: number; cultural: number } | null
  scoreDistribution: ScoreDistribution | null
}

const isStylePass = (result: ItemResult): boolean =>
  result.hardCheck !== null &&
  result.hardCheck.missingStyle.length === 0 &&
  result.hardCheck.hitStyleForbidden.length === 0

export const summarizeProvider = (
  providerId: TranslationProviderId,
  results: ItemResult[]
): ProviderSummary => {
  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b)
  const hardPassResults = results.filter((r) => r.hardPass)
  const judged = hardPassResults.filter((r): r is ItemResult & { judge: JudgeResult } =>
    Boolean(r.judge)
  )

  const byMode = new Map<string, RateBucket>()
  const byFailureMode = new Map<string, RateBucket>()
  const styleBucket: RateBucket = { pass: 0, total: 0 }

  for (const result of results) {
    addToBucket(byMode, result.mode, result.hardPass)
    for (const failureMode of result.failureModes) {
      addToBucket(byFailureMode, failureMode, result.hardPass)
    }
    styleBucket.total += 1
    if (isStylePass(result)) styleBucket.pass += 1
  }

  const averageScores =
    judgeEnabled && judged.length > 0
      ? {
          tone: judged.reduce((sum, r) => sum + r.judge.scores.tone, 0) / judged.length,
          naturalness:
            judged.reduce((sum, r) => sum + r.judge.scores.naturalness, 0) / judged.length,
          cultural: judged.reduce((sum, r) => sum + r.judge.scores.cultural, 0) / judged.length
        }
      : null

  const scoreDistribution: ScoreDistribution | null =
    judgeEnabled && judged.length > 0
      ? (["tone", "naturalness", "cultural"] as const).reduce((acc, axis) => {
          acc[axis] = { 0: 0, 1: 0, 2: 0 }
          for (const r of judged) acc[axis][r.judge.scores[axis] as 0 | 1 | 2] += 1
          return acc
        }, {} as ScoreDistribution)
      : null

  return {
    providerId,
    itemCount: results.length,
    hardPassCount: hardPassResults.length,
    hardPassRate: results.length > 0 ? hardPassResults.length / results.length : 0,
    byMode,
    byFailureMode,
    styleBucket,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    judgeErrorCount: results.filter((r) => r.judgeError).length,
    averageScores,
    scoreDistribution
  }
}

const printSummary = (summary: ProviderSummary): void => {
  console.log(`\n=== ${summary.providerId} ===`)
  if (!BENCHMARK_PROVIDERS[summary.providerId].capabilities.caregiverTone) {
    console.log(
      "註：capabilities.caregiverTone 為 false（純機器翻譯基準對照，尚未套用照護語氣，不會進正式流量）。"
    )
  }
  console.log(
    `硬性 PASS（全部）：${summary.hardPassCount} / ${summary.itemCount}（${(summary.hardPassRate * 100).toFixed(1)}%）`
  )

  console.log("硬性 PASS（依 mode）：")
  for (const [mode, bucket] of [...summary.byMode].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(
      `  ${mode}：${bucket.pass} / ${bucket.total}（${(passRate(bucket) * 100).toFixed(1)}%）`
    )
  }

  console.log("硬性 PASS（依 failure mode；同一句可能算進多個模式）：")
  for (const [failureMode, bucket] of [...summary.byFailureMode].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    console.log(
      `  ${failureMode}：${bucket.pass} / ${bucket.total}（${(passRate(bucket) * 100).toFixed(1)}%）`
    )
  }

  console.log(
    `風格通過率（獨立回報，不計入硬性 PASS）：${summary.styleBucket.pass} / ${summary.styleBucket.total}（${(passRate(summary.styleBucket) * 100).toFixed(1)}%）`
  )

  console.log(
    `延遲：p50 ${summary.p50LatencyMs.toFixed(0)}ms、p95 ${summary.p95LatencyMs.toFixed(0)}ms`
  )

  if (judgeEnabled) {
    console.log(`評審失敗（judge_error，不算 PASS）：${summary.judgeErrorCount} 句`)
    if (summary.averageScores && summary.scoreDistribution) {
      console.log(
        `硬性 PASS 句的平均分（僅供參考，未經母語者抽查前不可直接拿來決策）：` +
          `tone ${summary.averageScores.tone.toFixed(1)}、` +
          `naturalness ${summary.averageScores.naturalness.toFixed(1)}、` +
          `cultural ${summary.averageScores.cultural.toFixed(1)}`
      )
      for (const axis of ["tone", "naturalness", "cultural"] as const) {
        const dist = summary.scoreDistribution[axis]
        console.log(`  ${axis} 分布：0 分 ${dist[0]} 句、1 分 ${dist[1]} 句、2 分 ${dist[2]} 句`)
      }
    }
  } else {
    console.log("未帶 --judge：PASS 率的意義是「至少沒有被程式抓到」，不代表語氣與自然度。")
  }
}

// 產出跨 provider 的精簡基準對照表，方便一眼比較硬性 PASS 率、延遲 ms 與結果不一致的題目。
// 僅在有多家 provider 同時執行時印出；單一 provider 仍維持原本摘要格式。
export const buildComparisonLines = (
  summaries: ProviderSummary[],
  reportsByProvider: Record<string, ItemResult[]>
): string[] => {
  if (summaries.length < 2) return []

  const lines: string[] = [
    "",
    "=== 基準對照總覽（先看硬性 PASS，再看延遲） ===",
    "provider | caregiverTone | 硬性 PASS | 風格通過 | p50 | p95"
  ]

  for (const summary of summaries) {
    const toneFlag = BENCHMARK_PROVIDERS[summary.providerId].capabilities.caregiverTone
      ? "true"
      : "false"
    lines.push(
      `${summary.providerId} | ${toneFlag} | ` +
        `${summary.hardPassCount}/${summary.itemCount} (${(summary.hardPassRate * 100).toFixed(1)}%) | ` +
        `${summary.styleBucket.pass}/${summary.styleBucket.total} (${(passRate(summary.styleBucket) * 100).toFixed(1)}%) | ` +
        `${summary.p50LatencyMs.toFixed(0)}ms | ${summary.p95LatencyMs.toFixed(0)}ms`
    )
  }

  // 列出硬性 PASS/FAIL 不一致的題目，並附上各家譯文（題庫皆為虛構句子），協助人工判斷差異是否來自語氣或用詞。
  const providerIds = summaries.map((s) => s.providerId)
  const itemMaps = new Map<TranslationProviderId, Map<string, ItemResult>>()
  const allItemIds = new Set<string>()
  for (const providerId of providerIds) {
    const map = new Map<string, ItemResult>()
    for (const item of reportsByProvider[providerId] ?? []) {
      map.set(item.id, item)
      allItemIds.add(item.id)
    }
    itemMaps.set(providerId, map)
  }

  const divergentLines: string[] = []
  for (const itemId of [...allItemIds].sort()) {
    const statuses = providerIds.map((id) => itemMaps.get(id)?.get(itemId)?.hardPass ?? false)
    const allSame = statuses.every((status) => status === statuses[0])
    if (allSame) continue

    divergentLines.push(`  ${itemId}:`)
    for (const providerId of providerIds) {
      const result = itemMaps.get(providerId)?.get(itemId)
      const label = result?.hardPass ? "PASS" : "FAIL"
      const latency = result ? `${result.latencyMs.toFixed(0)}ms` : "n/a"
      const output = result?.output ? result.output.replace(/\s+/g, " ") : "（無輸出）"
      divergentLines.push(`    - ${providerId} [${label}, ${latency}]: ${output}`)
    }
  }

  if (divergentLines.length === 0) {
    lines.push("硬性 PASS/FAIL 差異題目：無（所有 provider 在每題的判定一致）。")
  } else {
    lines.push("硬性 PASS/FAIL 差異題目（題庫皆為虛構資料，僅供人工比較）：")
    lines.push(...divergentLines)
  }

  return lines
}

// 篩出實際有金鑰、可執行的 provider，未知 id 報錯但不中斷其他 provider；缺 key 時明確提示並略過。
export const selectRunnableProviderIds = (
  requested: string[],
  env: Env,
  logInfo: (message: string) => void = console.log,
  logError: (message: string) => void = console.error
): TranslationProviderId[] => {
  const runnable: TranslationProviderId[] = []
  for (const id of requested) {
    if (!isBenchmarkProviderId(id)) {
      logError(`未知的 provider：${id}（可用：${Object.keys(BENCHMARK_PROVIDERS).join("、")}）`)
      continue
    }
    if (!BENCHMARK_PROVIDERS[id].isConfigured(env)) {
      logInfo(`⏭️  跳過 ${id}：缺少對應的 API key，未設定就不會送出請求。`)
      continue
    }
    runnable.push(id)
  }
  return runnable
}

const main = async (): Promise<void> => {
  const env = buildEnv()
  const fixture = JSON.parse(await readFile(FIXTURE_PATH, "utf-8")) as BenchmarkFixture

  if (judgeEnabled && !isSupportedJudgeModel(rawJudgeModelId)) {
    console.error(
      `--judge-model 只支援 gemini 或 openai，不支援 ${rawJudgeModelId}（純翻譯 API 無法擔任評審）。`
    )
    process.exitCode = 1
    return
  }
  const judgeModelId: JudgeModelId = isSupportedJudgeModel(rawJudgeModelId)
    ? rawJudgeModelId
    : "gemini"

  const runnableProviderIds = selectRunnableProviderIds(requestedProviderIds, env)

  if (runnableProviderIds.length === 0) {
    console.error(
      "沒有任何 provider 有可用的 key，無法執行任何跑分。\n" +
        "用法：GEMINI_API_KEY=xxx OPENAI_API_KEY=xxx GOOGLE_TRANSLATE_API_KEY=xxx npm run benchmark:translation"
    )
    process.exitCode = 1
    return
  }

  if (judgeEnabled && !BENCHMARK_PROVIDERS[judgeModelId].isConfigured(env)) {
    console.error(`--judge 需要 ${judgeModelId} 的 API key，但目前未設定。`)
    process.exitCode = 1
    return
  }

  const reportsByProvider: Record<string, ItemResult[]> = {}
  const summaries: ProviderSummary[] = []
  for (const providerId of runnableProviderIds) {
    const provider = BENCHMARK_PROVIDERS[providerId]
    const results: ItemResult[] = []
    for (const item of fixture.items) {
      results.push(await runItem(provider, item, env, judgeModelId))
    }
    reportsByProvider[providerId] = results
    const summary = summarizeProvider(providerId, results)
    summaries.push(summary)
    printSummary(summary)
  }

  for (const line of buildComparisonLines(summaries, reportsByProvider)) {
    console.log(line)
  }

  await mkdir(OUT_DIR, { recursive: true })
  const reportPath = path.join(OUT_DIR, `benchmark-${Date.now()}.json`)
  await writeFile(
    reportPath,
    JSON.stringify(
      {
        fixtureVersion: fixture.version,
        judgeEnabled,
        judgeModelId: judgeEnabled ? judgeModelId : null,
        generatedAt: new Date().toISOString(),
        results: reportsByProvider
      },
      null,
      2
    ),
    "utf-8"
  )
  console.log(`\n完整報告已寫入：${reportPath}`)
}

// 只在直接執行這支腳本時才跑 main()：test/scripts/benchmarkTranslationJudge.test.ts 會 import
// parseJudgeJson 做單元測試，若沒有這個守門，import 這個模組就會觸發整個跑分流程（含真實 API 呼叫）。
const isMainModule = process.argv[1] === fileURLToPath(import.meta.url)
if (isMainModule) {
  main()
}
