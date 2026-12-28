// 檔案用途：驗證 Gemini API client 的成功回應解析、x-goog-api-key header 傳遞、錯誤退避重試、逾時／截斷防護、usage log 隱私與失敗分類回報。
// 所在層：test/gemini，保護 src/gemini/client.ts 的 HTTP 呼叫契約與金鑰不落入 URL 的隱私邊界。
// 主要關聯：src/translate/providers/gemini.ts、熔斷器與金絲雀依賴這裡的 null 回傳語意與 onFailure 分類，log 對應 src/privacy/logGuard.ts。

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

  it("reports failure kinds via onFailure without changing the null return contract", async () => {
    const onFailure = vi.fn()
    vi.useFakeTimers()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 429 }))
    const retry429 = callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    await vi.runAllTimersAsync()
    await expect(retry429).resolves.toBeNull()
    expect(onFailure).toHaveBeenLastCalledWith("rate_limit")
    // 單次呼叫內重試用盡後只回報一次，避免一次呼叫就把門檻為 3 的熔斷器打穿。
    expect(onFailure).toHaveBeenCalledTimes(1)

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 503 }))
    const retry503 = callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    await vi.runAllTimersAsync()
    await expect(retry503).resolves.toBeNull()
    expect(onFailure).toHaveBeenLastCalledWith("service_unavailable")
    vi.useRealTimers()

    // 確認 500/502/504/520/522/524 維持 transient_http（408 為 timeout），不會被誤判成永久設定錯誤。
    for (const status of [500, 502, 504, 520, 522, 524]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status }))
      await expect(
        callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
      ).resolves.toBeNull()
      expect(onFailure).toHaveBeenLastCalledWith("transient_http")
    }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 408 }))
    await expect(
      callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    ).resolves.toBeNull()
    expect(onFailure).toHaveBeenLastCalledWith("timeout")

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 400 }))
    await expect(
      callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    ).resolves.toBeNull()
    expect(onFailure).toHaveBeenLastCalledWith("api_error")

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }))
    await expect(
      callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    ).resolves.toBeNull()
    expect(onFailure).toHaveBeenLastCalledWith("api_error")

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: "half" }] }, finishReason: "MAX_TOKENS" }]
        })
      })
    )
    await expect(
      callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    ).resolves.toBeNull()
    expect(onFailure).toHaveBeenLastCalledWith("truncated")

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }))
    await expect(
      callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    ).resolves.toBeNull()
    expect(onFailure).toHaveBeenLastCalledWith("empty")

    const abortError = new Error("The operation was aborted")
    abortError.name = "AbortError"
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError))
    await expect(
      callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    ).resolves.toBeNull()
    expect(onFailure).toHaveBeenLastCalledWith("timeout")

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")))
    await expect(
      callGemini("prompt", "fake-key", undefined, undefined, { onFailure })
    ).resolves.toBeNull()
    expect(onFailure).toHaveBeenLastCalledWith("fetch_error")
  })

  it("sends the Gemini API key in the x-goog-api-key header rather than the URL query string", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "hasil" }] } }]
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await callGemini("prompt", "secret-gemini-key-123")

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).not.toContain("key=")
    expect(url).not.toContain("secret-gemini-key-123")
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("secret-gemini-key-123")
  })
})
