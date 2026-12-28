// 檔案用途：驗證 Gemini adapter 把契約請求正確轉成既有 callGemini 呼叫：模型對照、prompt、token 上限與 log 標籤。
// 所在層：test/translate/providers，對應 src/translate/providers/gemini.ts；用 mock fetch，不接觸真實 API key。
// 主要關聯：這些設定以前散在 src/routes/webhook.ts，搬家後由本測試保護不漂移。

import { afterEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../../../src/config/env"
import { geminiProvider } from "../../../src/translate/providers/gemini"

const ENV: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "gemini-key",
  GEMINI_MODEL: "gemini-fallback-model",
  GEMINI_TEXT_MODEL: "gemini-text-model",
  GEMINI_AUDIO_MODEL: "gemini-audio-model",
  GEMINI_PHOTO_MODEL: "gemini-photo-model"
}

const stubGemini = (text: string, usageMetadata?: Record<string, number>) => {
  const fetchSpy = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts: [{ text }] } }],
      ...(usageMetadata ? { usageMetadata } : {})
    })
  })
  vi.stubGlobal("fetch", fetchSpy)
  return fetchSpy
}

const requestOf = (fetchSpy: ReturnType<typeof vi.fn>) => {
  const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
  return { url, body: JSON.parse(init.body as string) }
}

describe("geminiProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("宣告穩定 id、可負責最終照護譯文，且價格數字與 PAYG 決策一致", () => {
    expect(geminiProvider.id).toBe("gemini")
    expect(geminiProvider.capabilities.caregiverTone).toBe(true)
    expect(geminiProvider.pricing).toEqual({
      text: 1,
      photo: 5,
      audio: { segmentMs: 30_000, unitsPerSegment: 5, maxUnits: 10 }
    })
  })

  it("只有在 GEMINI_API_KEY 非空時才算已設定", () => {
    expect(geminiProvider.isConfigured(ENV)).toBe(true)
    expect(geminiProvider.isConfigured({ ...ENV, GEMINI_API_KEY: "" })).toBe(false)
  })

  it("文字翻譯用文字模型、照護 prompt，token 上限含推理保留區且隨原文長度成長", async () => {
    const fetchSpy = stubGemini("Apakah nenek sudah minum obat?")

    const result = await geminiProvider.translateText!(
      { mode: "zh", text: "阿嬤今天吃藥了嗎", logLabel: "text" },
      ENV
    )

    expect(result).toBe("Apakah nenek sudah minum obat?")
    const { url, body } = requestOf(fetchSpy)
    expect(url).toContain("/models/gemini-text-model:generateContent")
    expect(body.contents[0].parts).toHaveLength(1)
    expect(body.contents[0].parts[0].text).toContain("阿嬤今天吃藥了嗎")
    expect(body.contents[0].parts[0].text).toContain("輸入是繁體中文")
    // 2048 推理保留區 + 640 譯文下限。舊值 512 會讓 thinking token 吃光額度、回傳截斷結果。
    expect(body.generationConfig.maxOutputTokens).toBe(2688)
  })

  it("印尼文輸入時改用印尼文→繁體中文的指示", async () => {
    const fetchSpy = stubGemini("阿嬤已經吃藥了。")

    await geminiProvider.translateText!(
      { mode: "id", text: "Nenek sudah minum obat", logLabel: "text" },
      ENV
    )

    expect(requestOf(fetchSpy).body.contents[0].parts[0].text).toContain("輸入是印尼文")
  })

  it("帶有極短窗上下文時將參考配對注入 prompt，並維持指涉警告指示", async () => {
    const fetchSpy = stubGemini("Minum setengah butir setelah makan.")

    await geminiProvider.translateText!(
      {
        mode: "zh",
        text: "飯後吃半顆",
        logLabel: "text",
        context: [{ source: "那罐藍色的", translation: "Botol yang berwarna biru." }]
      },
      ENV
    )

    const promptText = requestOf(fetchSpy).body.contents[0].parts[0].text
    expect(promptText).toContain("不可信的歷史對話資料 JSON")
    expect(promptText).toContain(
      JSON.stringify({ source: "那罐藍色的", translation: "Botol yang berwarna biru." })
    )
    expect(promptText).toContain("原始訊息：\n飯後吃半顆")
  })

  it("語音逐字稿用音訊模型、帶 inline_data、含推理保留區的 token 上限，usage log 標籤是 audio_transcript", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const fetchSpy = stubGemini("阿嬤今天吃藥了嗎", { totalTokenCount: 99 })

    const result = await geminiProvider.transcribeAudio!(
      { audio: { mimeType: "audio/x-m4a", base64Data: "AQID" } },
      ENV
    )

    expect(result).toBe("阿嬤今天吃藥了嗎")
    const { url, body } = requestOf(fetchSpy)
    expect(url).toContain("/models/gemini-audio-model:generateContent")
    expect(body.contents[0].parts[1]).toEqual({
      inline_data: { mime_type: "audio/x-m4a", data: "AQID" }
    })
    expect(body.contents[0].parts[0].text).toContain("逐字轉換成文字")
    // 2048 推理保留區 + 1536 逐字稿空間（對應 60 秒語音上限）。
    expect(body.generationConfig.maxOutputTokens).toBe(3584)
    const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
    expect(logged).toContain('"type":"gemini_usage","detail":"audio_transcript"')
  })

  it("照片辨識用照片模型、帶 inline_data 與含推理保留區的 token 上限", async () => {
    const fetchSpy = stubGemini("辨識原文：\n每日三次")

    const result = await geminiProvider.recognizePhoto!(
      { photo: { mimeType: "image/jpeg", base64Data: "AQID" } },
      ENV
    )

    expect(result).toBe("辨識原文：\n每日三次")
    const { url, body } = requestOf(fetchSpy)
    expect(url).toContain("/models/gemini-photo-model:generateContent")
    expect(body.contents[0].parts[1]).toEqual({
      inline_data: { mime_type: "image/jpeg", data: "AQID" }
    })
    expect(body.contents[0].parts[0].text).toContain("辨識原文：")
    // 2048 推理保留區 + 3072 四段輸出空間（辨識原文／印尼文翻譯／中文摘要／需要確認的地方）。
    expect(body.generationConfig.maxOutputTokens).toBe(5120)
  })

  it("任務專屬模型未設定時退回 GEMINI_MODEL", async () => {
    const fetchSpy = stubGemini("ok")
    const env: Env = { ...ENV, GEMINI_TEXT_MODEL: undefined, GEMINI_PHOTO_MODEL: undefined }

    await geminiProvider.translateText!({ mode: "zh", text: "好", logLabel: "text" }, env)
    await geminiProvider.recognizePhoto!(
      { photo: { mimeType: "image/png", base64Data: "AQID" } },
      env
    )

    const urls = fetchSpy.mock.calls.map((call) => call[0] as string)
    expect(urls[0]).toContain("/models/gemini-fallback-model:generateContent")
    expect(urls[1]).toContain("/models/gemini-fallback-model:generateContent")
  })

  it("底層失敗時回 null 而不是 throw，並透過 onFailure 轉傳失敗類別", async () => {
    const onFailure = vi.fn()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }))

    await expect(
      geminiProvider.translateText!({ mode: "zh", text: "好", logLabel: "text" }, ENV, {
        onFailure
      })
    ).resolves.toBeNull()
    // 500 屬於暫時性上游錯誤，統一映射為 transient_http，避免金絲雀誤判為永久設定錯誤。
    expect(onFailure).toHaveBeenCalledWith("transient_http")
  })
})
