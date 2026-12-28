// 檔案用途：封裝 Gemini generateContent HTTP 呼叫、逾時重試與輸出 token 上限檢查。
// 所在層：src/gemini，負責與 Google Gemini API 通訊的外部服務轉接層。
// 主要關聯：由 src/translate/providers/gemini.ts 與驗證腳本呼叫；失敗分類供熔斷器判斷，log 遵守 src/privacy/logGuard.ts。

import type { GeminiGenerateContentResponse } from "./types"
import { safeLog } from "../privacy/logGuard"
import { classifyHttpFailureStatus, type ProviderFailureKind } from "../translate/provider"

// 照護訊息常有家用品名與委婉語氣，Lite 曾把「安裝」誤譯成「放進去」，所以預設保守用 Flash。
const DEFAULT_MODEL = "gemini-2.5-flash"
const GEMINI_TIMEOUT_MS = 15000
const RETRYABLE_STATUSES = [429, 503]
const RETRY_DELAY_MS = 500
const MAX_RETRIES = 2
const DEFAULT_MAX_OUTPUT_TOKENS = 2048

export interface GeminiInlineDataPart {
  mimeType: string
  base64Data: string
}

export interface GeminiCallOptions {
  maxOutputTokens?: number
  logLabel?: string
  onFailure?: (kind: ProviderFailureKind) => void
}

const requestGemini = (
  endpoint: string,
  prompt: string,
  signal: AbortSignal,
  inlineDataPart?: GeminiInlineDataPart,
  options: GeminiCallOptions = {}
): Promise<Response> => {
  const parts: unknown[] = [{ text: prompt }]
  if (inlineDataPart) {
    parts.push({
      inline_data: { mime_type: inlineDataPart.mimeType, data: inlineDataPart.base64Data }
    })
  }

  return fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
      }
    }),
    signal
  })
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const callGemini = async (
  prompt: string,
  apiKey: string,
  model: string = DEFAULT_MODEL,
  inlineDataPart?: GeminiInlineDataPart,
  options: GeminiCallOptions = {}
): Promise<string | null> => {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS)

  try {
    let response = await requestGemini(endpoint, prompt, controller.signal, inlineDataPart, options)

    for (
      let attempt = 0;
      attempt < MAX_RETRIES && !response.ok && RETRYABLE_STATUSES.includes(response.status);
      attempt++
    ) {
      safeLog({ type: "gemini_retry", status: response.status })
      await wait(RETRY_DELAY_MS)
      response = await requestGemini(endpoint, prompt, controller.signal, inlineDataPart, options)
    }

    if (!response.ok) {
      safeLog({ type: "gemini_api_error", status: response.status })
      // 只在重試用盡後通報一次，讓 router 熔斷器以「邏輯呼叫」而不是單次重試為單位累計失敗。
      options.onFailure?.(classifyHttpFailureStatus(response.status))
      return null
    }

    const data = (await response.json()) as GeminiGenerateContentResponse
    const candidate = data.candidates?.[0]
    const text = candidate?.content?.parts?.[0]?.text
    const usage = data.usageMetadata

    // MAX_TOKENS 代表輸出被硬生生截斷，parts[0].text 可能仍有內容但只是半句話；
    // 若照樣回傳，使用者會收到斷句的翻譯而完全看不出來，寧可當失敗讓上層 fallback 到下一個 provider。
    if (candidate?.finishReason === "MAX_TOKENS") {
      safeLog({ type: "gemini_truncated_response", detail: options.logLabel })
      options.onFailure?.("truncated")
      return null
    }

    if (usage) {
      // 只記 token 數和任務類型，避免把照護內容或醫療個資寫進 production logs。
      safeLog({
        type: "gemini_usage",
        detail: options.logLabel,
        status: usage.totalTokenCount
      })
      safeLog({
        type: "gemini_usage_prompt_tokens",
        detail: options.logLabel,
        status: usage.promptTokenCount
      })
      safeLog({
        type: "gemini_usage_output_tokens",
        detail: options.logLabel,
        status: usage.candidatesTokenCount
      })
    }

    if (!text) {
      safeLog({ type: "gemini_empty_response", detail: data.candidates?.[0]?.finishReason })
      options.onFailure?.("empty")
    }

    return text ?? null
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError"
    safeLog({ type: isAbort ? "gemini_timeout" : "gemini_fetch_error" })
    options.onFailure?.(isAbort ? "timeout" : "fetch_error")
    return null
  } finally {
    clearTimeout(timeout)
  }
}
