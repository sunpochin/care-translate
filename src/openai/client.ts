// 檔案用途：提供文字翻譯使用的 OpenAI Responses API 薄轉接層。
// 所在層：src/openai，與 Gemini client 並列的外部模型 adapter。
// 主要關聯：由 webhook 文字翻譯流程呼叫，失敗時回退到既有 Gemini 流程。

import { safeLog } from "../privacy/logGuard"
import { classifyHttpFailure, type ProviderFailureDetail } from "../translate/provider"

const DEFAULT_MODEL = "gpt-5.6-sol"
const OPENAI_TIMEOUT_MS = 15_000

interface OpenAIResponse {
  status?: string
  incomplete_details?: { reason?: string }
  output?: {
    type?: string
    content?: { type?: string; text?: string }[]
  }[]
}

export interface OpenAICallOptions {
  maxOutputTokens?: number
  logLabel?: string
  onFailure?: (failure: ProviderFailureDetail) => void
}

const extractOutputText = (response: OpenAIResponse): string | null => {
  const text = response.output
    ?.flatMap((item) => item.content ?? [])
    .filter((item) => item.type === "output_text")
    .map((item) => item.text ?? "")
    .join("")
    .trim()

  return text || null
}

// ponytail: 文字翻譯只需要一個可替換的 fetch adapter，不引入完整 SDK 以維持 Worker bundle 精簡。
export const callOpenAI = async (
  prompt: string,
  apiKey: string,
  model: string = DEFAULT_MODEL,
  options: OpenAICallOptions = {}
): Promise<string | null> => {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), OPENAI_TIMEOUT_MS)

  try {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        input: prompt,
        reasoning: { effort: "low" },
        max_output_tokens: options.maxOutputTokens ?? 512,
        text: { verbosity: "low" }
      }),
      signal: controller.signal
    })

    if (!response.ok) {
      safeLog({ type: "openai_api_error", status: response.status, detail: options.logLabel })
      options.onFailure?.(
        typeof response.status === "number"
          ? classifyHttpFailure(response.status)
          : { kind: "transient", reason: "http_error" }
      )
      return null
    }

    const body = (await response.json()) as OpenAIResponse

    // reasoning token 用量會跟輸出文字共用同一個 max_output_tokens 額度，額度用完時 status 會是
    // "incomplete"，output_text 常常只剩半句話。這種殘缺翻譯不能直接回給使用者，當失敗讓上層 fallback。
    if (body.status === "incomplete") {
      const reason = body.incomplete_details?.reason ?? "unknown"
      safeLog({
        type: "openai_truncated_response",
        detail: options.logLabel ? `${options.logLabel}:${reason}` : reason
      })
      options.onFailure?.({ kind: "output_invalid", reason: `truncated_${reason}` })
      return null
    }

    const text = extractOutputText(body)
    if (!text) {
      safeLog({ type: "openai_empty_response", detail: options.logLabel })
      options.onFailure?.({ kind: "output_invalid", reason: "empty_response" })
    }
    return text
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError"
    safeLog({ type: isAbort ? "openai_timeout" : "openai_fetch_error", detail: options.logLabel })
    options.onFailure?.({ kind: "transient", reason: isAbort ? "timeout" : "fetch_error" })
    return null
  } finally {
    clearTimeout(timeout)
  }
}
