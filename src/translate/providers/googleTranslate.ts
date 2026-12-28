// 檔案用途：把 Google Cloud Translation API v2 包成 TranslationProvider，作為純機器翻譯基準對照 adapter。
// 所在層：src/translate/providers，供 scripts/benchmark-translation.ts 直接呼叫比較延遲與硬性檢查 PASS 率。
// 主要關聯：實作 src/translate/provider.ts 契約；已登錄於 src/translate/providerRouter.ts 的 registry，
// 但因 capabilities.caregiverTone 為 false 且尚未定價，不會進入 TASK_PROVIDER_ORDER 或正式回覆流量。

import type { Env } from "../../config/env"
import { safeLog } from "../../privacy/logGuard"
import type { LanguageMode } from "../languageDetect"
import type { TranslationProvider } from "../provider"

export const GOOGLE_TRANSLATE_ENDPOINT = "https://translation.googleapis.com/language/translate/v2"
// 專用翻譯 API 正常延遲在數百毫秒內；設 10 秒上限以容許暫時性網路抖動，同時避免呼叫無限掛住。
export const GOOGLE_TRANSLATE_TIMEOUT_MS = 10_000

export interface GoogleTranslateLanguagePair {
  source: "zh-TW" | "id"
  target: "id" | "zh-TW"
}

// 語言模式轉成 Google Translation v2 語言代碼。
// 遇到 unknown 時回 null 而不是猜測方向：照護訊息不能默認翻錯語言，純數字或表情符號也不該多打一次付費請求。
export const mapLanguageModeToGooglePair = (
  mode: LanguageMode
): GoogleTranslateLanguagePair | null => {
  if (mode === "zh") return { source: "zh-TW", target: "id" }
  if (mode === "id") return { source: "id", target: "zh-TW" }
  return null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// 不用 as 斷言外部 API 回應；逐層驗證形狀，避免欄位缺漏或 API 改版時在執行期炸出例外。
const extractTranslatedText = (body: unknown): string | null => {
  if (!isRecord(body)) return null
  const data = body.data
  if (!isRecord(data)) return null
  const translations = data.translations
  if (!Array.isArray(translations)) return null
  const first = translations[0]
  if (!isRecord(first) || typeof first.translatedText !== "string") return null
  const text = first.translatedText.trim()
  return text || null
}

const getApiKey = (env: Env): string | null => {
  const key = env.GOOGLE_TRANSLATE_API_KEY?.trim()
  return key || null
}

const callGoogleTranslate = async (
  mode: LanguageMode,
  text: string,
  apiKey: string,
  logLabel: string
): Promise<string | null> => {
  const trimmedText = text.trim()
  if (!trimmedText) return null

  const langPair = mapLanguageModeToGooglePair(mode)
  if (!langPair) {
    safeLog({ type: "google_translate_unsupported_mode", detail: logLabel })
    return null
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), GOOGLE_TRANSLATE_TIMEOUT_MS)

  try {
    const response = await fetch(GOOGLE_TRANSLATE_ENDPOINT, {
      method: "POST",
      headers: {
        // 用 header 傳金鑰而非 URL query string，避免金鑰隨 URL 出現在 proxy 或錯誤追蹤 log 中。
        "X-Goog-Api-Key": apiKey,
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify({
        q: trimmedText,
        source: langPair.source,
        target: langPair.target,
        // v2 預設 format 是 "html"，會把單引號／雙引號轉成 HTML entity（如 &#39;），必須明確指定 "text"。
        format: "text"
      }),
      signal: controller.signal
    })

    if (!response.ok) {
      safeLog({ type: "google_translate_api_error", status: response.status, detail: logLabel })
      return null
    }

    const body: unknown = await response.json()
    const translated = extractTranslatedText(body)
    if (!translated) {
      safeLog({ type: "google_translate_empty_response", detail: logLabel })
    }
    return translated
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError"
    // 只記事件類型與任務標籤，不記原文、回應本文、error.message 或金鑰，維持 logGuard 隱私界線。
    safeLog({
      type: isAbort ? "google_translate_timeout" : "google_translate_fetch_error",
      detail: logLabel
    })
    return null
  } finally {
    clearTimeout(timeout)
  }
}

export const googleTranslateProvider: TranslationProvider = {
  id: "google_translate",
  // 純機器翻譯未套用照護語氣規則，必須維持 false，防止 router 在語氣後處理層完成前直接回覆看護。
  capabilities: { caregiverTone: false },
  // 步驟 2 僅供 benchmark 基準對照，尚未決定計費 units；刻意不填假數字或 0，避免被誤算成免費或誤扣款。
  pricing: {},
  isConfigured: (env) => getApiKey(env) !== null,
  translateText: (request, env) => {
    // 基準腳本會繞過 router 直接呼叫 adapter，這裡再檢查一次 key，避免送出空的 X-Goog-Api-Key header。
    const apiKey = getApiKey(env)
    if (!apiKey) return Promise.resolve(null)
    return callGoogleTranslate(request.mode, request.text, apiKey, request.logLabel)
  }
}
