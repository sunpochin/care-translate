// 檔案用途：封裝 Gemini generateContent HTTP 呼叫、暫時性狀態重試、截斷偵測與安全用量紀錄。
// 所在層：src/gemini，為底層外部模型 HTTP adapter，與 src/openai/client.ts 並列。
// 主要關聯：由 src/translate/providers/gemini.ts 呼叫；失敗語意與分類對齊 src/translate/provider.ts。

import type { GeminiGenerateContentResponse } from "./types"
import { safeLog } from "../privacy/logGuard"
import { classifyHttpFailure, type ProviderFailureDetail } from "../translate/provider"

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
  onFailure?: (failure: ProviderFailureDetail) => void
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
      // status 缺漏（例如簡化 mock）時視同 unknown-ish 的暫時性錯誤，避免誤判成設定失效。
      options.onFailure?.(
        typeof response.status === "number"
          ? classifyHttpFailure(response.status)
          : { kind: "transient", reason: "http_error" }
      )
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
      options.onFailure?.({ kind: "output_invalid", reason: "truncated_max_tokens" })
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
      options.onFailure?.({ kind: "output_invalid", reason: "empty_response" })
    }

    return text ?? null
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError"
    safeLog({ type: isAbort ? "gemini_timeout" : "gemini_fetch_error" })
    options.onFailure?.({ kind: "transient", reason: isAbort ? "timeout" : "fetch_error" })
    return null
  } finally {
    clearTimeout(timeout)
  }
}
