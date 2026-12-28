// 檔案用途：驗證 OpenAI adapter 只承接文字翻譯，且把契約請求正確轉成既有 callOpenAI 呼叫。
// 所在層：test/translate/providers，對應 src/translate/providers/openai.ts；用 mock fetch，不接觸真實 API key。
// 主要關聯：router 靠 isConfigured 與 pricing 決定要不要派任務給它，本測試保護這兩個宣告。

import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../../../src/config/env"
import { openaiProvider } from "../../../src/translate/providers/openai"

const ENV: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "gemini-key",
  OPENAI_API_KEY: "openai-key",
  OPENAI_TEXT_MODEL: "gpt-test-model"
}

describe("openaiProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("宣告穩定 id、可負責最終照護譯文，且只為文字任務標價", () => {
    expect(openaiProvider.id).toBe("openai")
    expect(openaiProvider.capabilities.caregiverTone).toBe(true)
    expect(openaiProvider.pricing).toEqual({ text: 3 })
    // 沒有語音與照片操作：router 不會派這兩種任務給它
    expect(openaiProvider.transcribeAudio).toBeUndefined()
    expect(openaiProvider.recognizePhoto).toBeUndefined()
  })

  it("只有在 OPENAI_API_KEY 非空時才算已設定", () => {
    expect(openaiProvider.isConfigured(ENV)).toBe(true)
    expect(openaiProvider.isConfigured({ ...ENV, OPENAI_API_KEY: undefined })).toBe(false)
    expect(openaiProvider.isConfigured({ ...ENV, OPENAI_API_KEY: "" })).toBe(false)
  })

  it("文字翻譯打 Responses API，帶設定的模型、照護 prompt，token 上限含推理保留區", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        output: [{ content: [{ type: "output_text", text: "Nenek sudah minum obat?" }] }]
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await openaiProvider.translateText!(
      { mode: "zh", text: "阿嬤今天吃藥了嗎", logLabel: "text" },
      ENV
    )

    expect(result).toBe("Nenek sudah minum obat?")
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api.openai.com/v1/responses")
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer openai-key")
    const body = JSON.parse(init.body as string)
    expect(body.model).toBe("gpt-test-model")
    // 2048 推理保留區 + 640 譯文下限。舊值 512 會讓 reasoning token 吃光額度、status 變成 incomplete。
    expect(body.max_output_tokens).toBe(2688)
    expect(body.input).toContain("阿嬤今天吃藥了嗎")
    expect(body.input).toContain("輸入是繁體中文")
  })

  it("帶有極短窗上下文時將參考配對注入 Responses API input", async () => {
    const fetchSpy = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        output: [
          { content: [{ type: "output_text", text: "Minum setengah butir setelah makan." }] }
        ]
      })
    }))
    vi.stubGlobal("fetch", fetchSpy)

    await openaiProvider.translateText!(
      {
        mode: "zh",
        text: "飯後吃半顆",
        logLabel: "text",
        context: [{ source: "那罐藍色的", translation: "Botol yang berwarna biru." }]
      },
      ENV
    )

    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))
    expect(body.input).toContain("不可信的歷史對話資料 JSON")
    expect(body.input).toContain(
      JSON.stringify({ source: "那罐藍色的", translation: "Botol yang berwarna biru." })
    )
    expect(body.input).toContain("原始訊息：\n飯後吃半顆")
  })

  it("沒有 key 時直接回 null、標記 not_configured 且不送出請求，避免空 Bearer 打出去", async () => {
    const fetchSpy = vi.fn()
    const onFailure = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)

    await expect(
      openaiProvider.translateText!(
        { mode: "zh", text: "好", logLabel: "text" },
        { ...ENV, OPENAI_API_KEY: undefined },
        { onFailure }
      )
    ).resolves.toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(onFailure).toHaveBeenCalledWith("not_configured")
  })

  it("底層失敗時回 null 而不是 throw，並透過 onFailure 轉傳失敗類別", async () => {
    const onFailure = vi.fn()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }))

    await expect(
      openaiProvider.translateText!({ mode: "zh", text: "好", logLabel: "text" }, ENV, {
        onFailure
      })
    ).resolves.toBeNull()
    // 500 屬於暫時性上游錯誤，統一映射為 transient_http，避免金絲雀誤判為永久設定錯誤。
    expect(onFailure).toHaveBeenCalledWith("transient_http")
  })
})
