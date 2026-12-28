// 檔案用途：封裝 Gemini generateContent HTTP 呼叫、逾時重試、標頭金鑰驗證與輸出 token 上限檢查。
// 所在層：src/gemini，負責與 Google Gemini API 通訊的外部服務轉接層。
// 主要關聯：由 src/translate/providers/gemini.ts 與 scripts/ 下的驗證／跑分腳本呼叫；失敗分類供熔斷器與金絲雀判斷，時間預算見 TECHNICAL.md「外部呼叫逾時與資源上限預算」，log 遵守 src/privacy/logGuard.ts。

import type { GeminiGenerateContentResponse } from "./types"
import { safeLog } from "../privacy/logGuard"
import { classifyHttpFailureStatus, type ProviderFailureKind } from "../translate/provider"

// 照護訊息常有家用品名與委婉語氣，Lite 曾把「安裝」誤譯成「放進去」，所以預設保守用 Flash。
const DEFAULT_MODEL = "gemini-2.5-flash"
// 整次 callGemini（含所有重試與讀 body）的總時間預算。刻意維持舊值 15 秒不加大：
// 語音流程會連打兩次 Gemini，背景處理又只有 Cloudflare waitUntil 約 30 秒，加大只會讓 LINE 回覆更晚。
export const GEMINI_TOTAL_BUDGET_MS = 15_000
// 每一次嘗試的逾時 = 「總預算剩下的時間」，不另設固定值：第一次嘗試仍有完整 15 秒（照片辨識偶爾需要），
// 而 429／503 通常秒回，重試自然拿到大部分預算。
// 剩餘時間少於這個值就不再重試：舊版共用計時器時，重試可能只剩幾毫秒就被 abort，
// 白白多花一次請求又被記成 timeout，不如直接當失敗讓上層 fallback 到下一家 provider。
export const GEMINI_MIN_ATTEMPT_MS = 3_000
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
  apiKey: string,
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
    // API key 放 header 而不是 ?key= query：URL 會被 fetch 錯誤訊息、代理與觀測工具整串記下來，
    // header 不會出現在這些地方，可避免 key 隨 URL 外洩（Google 官方同樣支援 x-goog-api-key）。
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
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
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`

  // 單一 controller 承擔「總預算」：任何一次嘗試或讀 body 都不可能超過截止時間，
  // 因此每次嘗試的實際逾時就是 deadline - now，無須再疊第二層計時器。
  const deadline = Date.now() + GEMINI_TOTAL_BUDGET_MS
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), GEMINI_TOTAL_BUDGET_MS)

  try {
    let response = await requestGemini(
      endpoint,
      apiKey,
      prompt,
      controller.signal,
      inlineDataPart,
      options
    )

    for (
      let attempt = 0;
      attempt < MAX_RETRIES && !response.ok && RETRYABLE_STATUSES.includes(response.status);
      attempt++
    ) {
      // 先扣掉退避等待再判斷：等完之後剩不到最低嘗試時間，就別發一個注定被 abort 的請求。
      const remainingAfterDelay = deadline - Date.now() - RETRY_DELAY_MS
      if (remainingAfterDelay < GEMINI_MIN_ATTEMPT_MS) {
        safeLog({ type: "gemini_retry_skipped_budget", status: response.status })
        break
      }
      safeLog({ type: "gemini_retry", status: response.status })
      await wait(RETRY_DELAY_MS)
      response = await requestGemini(
        endpoint,
        apiKey,
        prompt,
        controller.signal,
        inlineDataPart,
        options
      )
    }

    if (!response.ok) {
      safeLog({ type: "gemini_api_error", status: response.status })
      // 只在重試用盡後通報一次，讓 router 熔斷器與金絲雀以「邏輯呼叫」而不是單次重試為單位累計失敗。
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
