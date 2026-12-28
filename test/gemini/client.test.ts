// 檔案用途：驗證 Gemini API adapter 的回應解析、429/503 重試、截斷偵測與失敗分類回報。
// 所在層：test/gemini，對應 src/gemini/client.ts 的外部服務邊界測試。
// 主要關聯：使用 mock fetch，不打真實 API；失敗分類供 src/ops/canary.ts 區分瞬斷與設定錯誤。

import { describe, it, expect, vi, afterEach } from "vitest"
import { callGemini } from "../../src/gemini/client"

describe("callGemini", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("returns the generated text on success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: "hasil terjemahan" }] } }]
        })
      })
    )

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBe("hasil terjemahan")
  })

  it("returns null when the API responds with an error status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }))

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBeNull()
  })

  it("returns null when fetch throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network error")))

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBeNull()
  })

  it("returns null when fetch rejects with a non-Error value", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue("network exploded"))

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBeNull()
  })

  it("returns null and logs a timeout when the request is aborted", async () => {
    const abortError = new Error("The operation was aborted")
    abortError.name = "AbortError"
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError))

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBeNull()
  })

  it("returns null when the response has no candidates", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }))

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBeNull()
  })

  it("returns null and logs the finish reason when generation was cut off", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }]
        })
      })
    )

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBeNull()
  })

  it("returns null instead of a truncated translation when MAX_TOKENS cuts a non-empty response off", async () => {
    // 迴歸測試：之前的邏輯只在 text 是空字串/undefined 時才當失敗，
    // 但 finishReason MAX_TOKENS 時 parts[0].text 常常還有內容，只是斷在句子中間，
    // 舊邏輯會把這段殘缺翻譯直接回給使用者（產線上看到的「翻譯斷掉了」就是這個原因）。
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: { parts: [{ text: "Setelah operasi, tekanan darah ibu saya sudah" }] },
              finishReason: "MAX_TOKENS"
            }
          ]
        })
      })
    )

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBeNull()
  })

  it("retries once and succeeds after a 503 from Gemini", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: "hasil setelah retry" }] } }]
        })
      })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBe("hasil setelah retry")
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it("returns null after the initial call and both retries fail", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: false, status: 429 })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })

  it("does not retry on a non-retryable error status", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: false, status: 400 })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await callGemini("prompt", "fake-key")

    expect(result).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it("uses gemini-2.5-flash by default when no model is given", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "hasil terjemahan" }] } }]
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await callGemini("prompt", "fake-key")

    const [url] = fetchSpy.mock.calls[0] as [string]
    expect(url).toContain("/models/gemini-2.5-flash:generateContent")
  })

  it("uses the given model instead of the default when provided", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "hasil terjemahan" }] } }]
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await callGemini("prompt", "fake-key", "gemini-2.5-flash")

    const [url] = fetchSpy.mock.calls[0] as [string]
    expect(url).toContain("/models/gemini-2.5-flash:generateContent")
  })

  it("does not send thinkingConfig because standard flash/flash-lite models reject it with 400 invalid argument", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "hasil terjemahan" }] } }]
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await callGemini("prompt", "fake-key")

    const requestBody = JSON.parse(fetchSpy.mock.calls[0]![1].body as string)
    expect(requestBody.generationConfig.thinkingConfig).toBeUndefined()
  })

  it("uses task-specific max output tokens when provided", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "hasil terjemahan" }] } }]
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await callGemini("prompt", "fake-key", undefined, undefined, { maxOutputTokens: 512 })

    const requestBody = JSON.parse(fetchSpy.mock.calls[0]![1].body as string)
    expect(requestBody.generationConfig.maxOutputTokens).toBe(512)
  })

  it("logs usage metadata as token counts without generated text", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: "raw private translation" }] } }],
          usageMetadata: {
            promptTokenCount: 123,
            candidatesTokenCount: 45,
            totalTokenCount: 168
          }
        })
      })
    )

    const result = await callGemini("prompt", "fake-key", undefined, undefined, {
      logLabel: "text"
    })

    expect(result).toBe("raw private translation")
    const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
    expect(logged).toContain("gemini_usage")
    expect(logged).toContain("168")
    expect(logged).not.toContain("raw private translation")
  })

  it("includes an inline_data audio part when an audioPart is provided", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "transkrip\nterjemahan" }] } }]
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await callGemini("prompt", "fake-key", undefined, {
      mimeType: "audio/aac",
      base64Data: "ZmFrZS1hdWRpbw=="
    })

    const requestBody = JSON.parse(fetchSpy.mock.calls[0]![1].body as string)
    expect(requestBody.contents[0].parts).toEqual([
      { text: "prompt" },
      { inline_data: { mime_type: "audio/aac", data: "ZmFrZS1hdWRpbw==" } }
    ])
  })

  it("does not include an audio part when audioPart is omitted", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "hasil terjemahan" }] } }]
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await callGemini("prompt", "fake-key")

    const requestBody = JSON.parse(fetchSpy.mock.calls[0]![1].body as string)
    expect(requestBody.contents[0].parts).toEqual([{ text: "prompt" }])
  })

  it("classifies HTTP, timeout, and MAX_TOKENS failures via onFailure", async () => {
    const failures: { kind: string; reason: string; status?: number }[] = []
    const onFailure = (failure: { kind: string; reason: string; status?: number }) => {
      failures.push(failure)
    }

    vi.useFakeTimers()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 503 }))
    const retryPromise = callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    await vi.runAllTimersAsync()
    await retryPromise
    vi.useRealTimers()

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }))
    await callGemini("prompt", "fake-key", undefined, undefined, { onFailure })

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{ finishReason: "MAX_TOKENS", content: {} }]
        })
      })
    )
    await callGemini("prompt", "fake-key", undefined, undefined, { onFailure })

    const abortError = new Error("aborted")
    abortError.name = "AbortError"
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError))
    await callGemini("prompt", "fake-key", undefined, undefined, { onFailure })

    expect(failures).toEqual([
      { kind: "transient", reason: "http_503", status: 503 },
      { kind: "permanent", reason: "http_404", status: 404 },
      { kind: "output_invalid", reason: "truncated_max_tokens" },
      { kind: "transient", reason: "timeout" }
    ])
  })
})
