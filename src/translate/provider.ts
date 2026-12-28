// 檔案用途：定義翻譯 provider 的共用契約——任務種類、請求／結果形狀、能力宣告與計價資料。
// 所在層：src/translate，是 Gemini／OpenAI adapter 與未來任何翻譯 API adapter 都必須實作的介面。
// 主要關聯：src/translate/providers/*.ts 實作本契約；src/translate/providerRouter.ts 依契約選路；
// src/billing/metering.ts 只透過這裡的計價資料換算 units，不再自己維護價目表。

import type { Env } from "../config/env"
import type { LanguageMode } from "./languageDetect"
import type { ShortContextEntry } from "./shortContext"

// 任務 = 使用者送來的訊息種類，同時是「選路鍵」與「計費鍵」。
// 刻意與 metering 的 MeteredMessageType 同名同值，避免兩套名字還要對照表。
export type TranslationTask = "text" | "audio" | "photo"

// provider id 會寫進 usage_events.provider 欄位與 log；改名等於改帳本語意，請當成穩定識別碼。
// google_translate 目前僅供基準對照（caregiverTone: false、未進入正式 TASK_PROVIDER_ORDER）。
export type TranslationProviderId = "gemini" | "openai" | "google_translate"

// 408 與 500/502/504/520/522/524 多屬上游逾時或暫時性錯誤，集中定義於此避免各 client 口徑漂移。
// 註：熔斷器仍只對 timeout／rate_limit／service_unavailable（503）跳脫；transient_http 保留給金絲雀將
// 500/502/504/520/522/524 視作暫時性故障而不誤判為永久設定錯誤。
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([500, 502, 504, 520, 522, 524])

export interface InlineMedia {
  mimeType: string
  base64Data: string
}

export interface TextTranslationRequest {
  // 來源語言。LLM 型 provider 拿它組照護 prompt；純翻譯 API 型 provider 則換算成 source/target 語言代碼。
  mode: LanguageMode
  text: string
  // 只進 usage log 的標籤（text／audio_translation），不含訊息內容。
  logLabel: string
  // 可選的極短窗對話上下文；僅在 SHORT_CONTEXT_ENABLED 開啟且為聊天文字時帶入，預設省略。
  context?: readonly ShortContextEntry[]
}

export interface AudioTranscriptionRequest {
  audio: InlineMedia
}

export interface PhotoRecognitionRequest {
  photo: InlineMedia
}

export interface AudioPricing {
  segmentMs: number
  unitsPerSegment: number
  maxUnits: number
}

// 「有標價」就是「支援該任務」的一半條件（另一半是實作了對應操作）；
// 沒標價的任務 router 不會派給它，metering 也算不出價，兩邊用同一份資料判斷。
export interface ProviderPricing {
  text?: number
  audio?: AudioPricing
  photo?: number
}

export interface ProviderCapabilities {
  // true 代表輸出已套用照護語氣規則（見 src/gemini/prompt.ts），可以直接當最終譯文回給使用者。
  // 純機器翻譯（未來的 DeepL／Cloud Translation）必須設 false：router 不會讓它直接回覆使用者，
  // 要等「翻譯 API 出結果 + 語氣後處理」那一層存在後才會進 chain（見 TODO.md 步驟 3）。
  caregiverTone: boolean
}

// 失敗原因只用固定枚舉標籤，不含原始訊息或外部錯誤細節，供熔斷器與金絲雀判斷及安全 log 使用。
export type ProviderFailureKind =
  | "timeout"
  | "rate_limit"
  | "service_unavailable"
  | "transient_http"
  | "api_error"
  | "fetch_error"
  | "truncated"
  | "empty"
  | "not_configured"
  | "circuit_open"
  | "thrown"

export interface ProviderFailure {
  providerId: TranslationProviderId
  kind?: ProviderFailureKind
}

export interface ProviderCallOptions {
  // 維持 adapter 回傳 string | null 不破壞既有契約，改由 per-call callback 把失敗原因帶回 router，
  // 避免多個併發請求共用模組層級變數而互相污染失敗分類。
  onFailure?: (kind: ProviderFailureKind) => void
}

export const classifyHttpFailureStatus = (status: number | undefined): ProviderFailureKind => {
  // status 缺漏（例如簡化 mock）時視同暫時性 HTTP 錯誤，避免誤判成設定失效而立即推播告警。
  if (status === undefined || !Number.isFinite(status)) return "transient_http"
  if (status === 408) return "timeout"
  if (status === 429) return "rate_limit"
  if (status === 503) return "service_unavailable"
  if (TRANSIENT_HTTP_STATUSES.has(status)) return "transient_http"
  return "api_error"
}

export interface TranslationProvider {
  readonly id: TranslationProviderId
  readonly capabilities: ProviderCapabilities
  readonly pricing: ProviderPricing
  // 有沒有這家的 key／設定。沒有就不進 chain，而不是送出一次註定失敗的請求。
  isConfigured(env: Env): boolean
  // 三個操作都遵守「失敗一律回 null、不 throw」：router 靠 null 做 fallback，webhook 靠 null 決定不扣量。
  // 用 optional method 表達「這家不支援這個操作」，不要用會 throw 的 stub 假裝支援。
  translateText?(
    request: TextTranslationRequest,
    env: Env,
    options?: ProviderCallOptions
  ): Promise<string | null>
  transcribeAudio?(
    request: AudioTranscriptionRequest,
    env: Env,
    options?: ProviderCallOptions
  ): Promise<string | null>
  recognizePhoto?(
    request: PhotoRecognitionRequest,
    env: Env,
    options?: ProviderCallOptions
  ): Promise<string | null>
}

// 成功時一定帶 providerId，失敗時一定沒有：呼叫端要先確認 ok 才拿得到可扣量的 provider，
// 型別上就擋掉「失敗還扣量」這種錯誤，而不是靠每個流程各自記得檢查。
export type ProviderOutcome =
  | { ok: true; text: string; providerId: TranslationProviderId }
  | { ok: false; text: null; providerId: null }

// LLM 型 provider 的輸出 token 上限。依任務步驟而不是依廠商，因為它描述的是「這種回覆合理多長」；
// 語音的翻譯步驟本質上就是文字翻譯，所以共用 resolveTextTranslationBudget()。純翻譯 API 型 provider 可忽略這一段。
//
// 【2026-09-19 事故：使用者連續收到「抱歉，目前無法完成翻譯」】
// 這裡原本是三個寫死的數字（textTranslation: 512）。問題不在任何一家 provider 壞掉，而在
// gpt-5.6-sol 的 reasoning token 與 gemini-2.5-flash 的 thinking token 都跟「使用者看得見的譯文」
// 共用同一個 max_output_tokens 額度。短訊息推理花得少、剛好塞得下；一旦訊息變長又資訊密集
// （多個科別、醫院、人名、日期，prompt 還要求中印並列），推理先吃掉數百 token，譯文還沒寫完額度就見底。
// 兩家 client 都刻意把截斷當成失敗（半句話的醫療譯文不能回給看護，見 src/gemini/client.ts、src/openai/client.ts），
// 而 fallback 的第二家拿到「同一個」512 必然同樣爆掉 → chain 用盡 → 使用者收到道歉訊息。
// 也就是說：訊息越長越重要，越保證翻不出來，而且每次都翻不出來，不是偶發。
//
// 修法：額度不再是固定值，改成「推理保留區 + 隨輸入長度成長的譯文區」，讓長訊息一開始就拿得到大額度。
// 這些上限只是天花板，不是預付額：沒生成到的 token 不計費，所以寧可寬鬆也不要再賭推理花得少。

// 推理保留區：純粹留給模型想事情，使用者一個字都看不到，因此不能算進「譯文多長」裡。
const REASONING_HEADROOM_TOKENS = 2048

// 譯文區：中文→印尼文本來就會變長，加上 prompt 要求科別／醫院／路名中印並列、人名加註拼音，
// 實測輸出約是輸入的 3～5 倍；取 5 留安全邊際，因為低估的代價是使用者收到道歉訊息。
const OUTPUT_TOKENS_PER_INPUT_TOKEN = 5

// 下限：短訊息也可能因為並列標註而變長（「回診」→「回診 (kontrol ulang ke dokter)」）。
const MIN_TEXT_OUTPUT_TOKENS = 640

// 上限對齊 src/translate/formatter.ts 的 LINE 5000 字限制：再長的譯文本來就會被切掉，沒必要付錢生成。
const MAX_TEXT_OUTPUT_TOKENS = 2560

// 粗估 token 數：CJK 約一字一 token，其餘約四字元一 token。
// 這裡只拿來決定「額度天花板」，不做計費，所以刻意不引入 tokenizer 相依；
// 估算方向一律偏高，寧可多開額度也不要重演額度不足。
export const estimateTokens = (text: string): number => {
  const cjkCount = (text.match(/[\u3000-\u9fff\uff00-\uffef]/g) ?? []).length
  return cjkCount + Math.ceil((text.length - cjkCount) / 4)
}

// 文字翻譯（含語音的翻譯步驟）的輸出額度：推理保留區固定，譯文區隨原文長度成長並夾在上下限之間。
export const resolveTextTranslationBudget = (text: string): number => {
  const translationTokens = Math.min(
    MAX_TEXT_OUTPUT_TOKENS,
    Math.max(MIN_TEXT_OUTPUT_TOKENS, estimateTokens(text) * OUTPUT_TOKENS_PER_INPUT_TOKEN)
  )
  return REASONING_HEADROOM_TOKENS + translationTokens
}

// 語音與照片沒有「輸入文字長度」可以參考，但同樣要含推理保留區，否則會踩到與文字翻譯一模一樣的坑。
export const OUTPUT_TOKEN_BUDGET = {
  // 逐字稿長度由語音長度決定，上限是 src/webhook/messages.ts 的 MAX_AUDIO_DURATION_MS（60 秒）。
  audioTranscript: REASONING_HEADROOM_TOKENS + 1536,
  // 照片 prompt 固定要求四段輸出（辨識原文／印尼文翻譯／中文摘要／需要確認的地方），本來就是最長的一種回覆。
  photo: REASONING_HEADROOM_TOKENS + 3072
} as const

// 唯一的 units 公式：provider 只提供數字，音訊「每段幾 units、最多幾 units」的規則不在各 adapter 重寫。
// 回傳 undefined 代表這家沒有為該任務標價，呼叫端要自己決定是「跳過」還是「炸出來」。
export const calculateProviderUnits = (
  pricing: ProviderPricing,
  task: TranslationTask,
  durationMs?: number
): number | undefined => {
  if (task === "text") return pricing.text
  if (task === "photo") return pricing.photo

  const audio = pricing.audio
  if (!audio) return undefined
  // 沒有 duration metadata 時退回一個區間，不要因為缺欄位就免費。
  const segments = Math.max(1, Math.ceil((durationMs ?? audio.segmentMs) / audio.segmentMs))
  return Math.min(audio.maxUnits, segments * audio.unitsPerSegment)
}
