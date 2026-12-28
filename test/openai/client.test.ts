// 檔案用途：驗證 OpenAI Responses API adapter 的請求格式、結果解析與錯誤回傳。
// 所在層：test/openai，對應 src/openai/client.ts 的外部服務邊界測試。
// 主要關聯：使用 mock fetch，不接觸真實 API key，確保 Worker 可在 CI 離線驗證。

import { afterEach, describe, expect, it, vi } from "vitest"
import { callOpenAI } from "../../src/openai/client"

describe("callOpenAI", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("calls Responses API and extracts output text", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        output: [{ content: [{ type: "output_text", text: "Saya sudah minum obat." }] }]
      })
    })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await callOpenAI("翻譯這句話", "fake-key")

    expect(result).toBe("Saya sudah minum obat.")
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://api.openai.com/v1/responses",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer fake-key" })
      })
    )
    const requestBody = JSON.parse(fetchSpy.mock.calls[0]![1].body as string)
    expect(requestBody.model).toBe("gpt-5.6-sol")
    expect(requestBody.reasoning.effort).toBe("low")
  })

  it("returns null on provider failure so the caller can use its fallback", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }))

    await expect(callOpenAI("prompt", "fake-key")).resolves.toBeNull()
  })

  it("returns null instead of a truncated translation when max_output_tokens cuts the response off", async () => {
    // 迴歸測試：reasoning 模型的 reasoning token 會跟輸出文字共用 max_output_tokens 額度，
    // 額度用完時 API 回 status "incomplete"，output_text 卻仍可能有內容（只是斷在句子中間）。
    // 之前的邏輯只看 output_text 有沒有值，這種斷句翻譯會被當成翻譯成功直接回給使用者。
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ content: [{ type: "output_text", text: "Setelah operasi, tekanan darah" }] }]
        })
      })
    )

    await expect(callOpenAI("prompt", "fake-key")).resolves.toBeNull()
  })

  it("includes the caller's logLabel when logging a truncated response", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ content: [{ type: "output_text", text: "Setelah operasi, tekanan darah" }] }]
        })
      })
    )

    await expect(
      callOpenAI("prompt", "fake-key", undefined, { logLabel: "text-translate" })
    ).resolves.toBeNull()

    const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
    expect(logged).toContain("openai_truncated_response")
    expect(logged).toContain("text-translate:max_output_tokens")
  })

  it("returns null and logs openai_fetch_error when fetch itself throws", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")))

    await expect(callOpenAI("prompt", "fake-key")).resolves.toBeNull()

    const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
    expect(logged).toContain("openai_fetch_error")
  })

  it("returns null and logs openai_timeout when the request is aborted", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const abortError = new Error("The operation was aborted")
    abortError.name = "AbortError"
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError))

    await expect(callOpenAI("prompt", "fake-key")).resolves.toBeNull()

    const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
    expect(logged).toContain("openai_timeout")
  })

  it("classifies HTTP, timeout, and incomplete failures via onFailure", async () => {
    const failures: { kind: string; reason: string; status?: number }[] = []
    const onFailure = (failure: { kind: string; reason: string; status?: number }) => {
      failures.push(failure)
    }

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 429 }))
    await callOpenAI("prompt", "fake-key", undefined, { onFailure })

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }))
    await callOpenAI("prompt", "fake-key", undefined, { onFailure })

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: []
        })
      })
    )
    await callOpenAI("prompt", "fake-key", undefined, { onFailure })

    const abortError = new Error("aborted")
    abortError.name = "AbortError"
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError))
    await callOpenAI("prompt", "fake-key", undefined, { onFailure })

    expect(failures).toEqual([
      { kind: "transient", reason: "http_429", status: 429 },
      { kind: "permanent", reason: "http_401", status: 401 },
      { kind: "output_invalid", reason: "truncated_max_output_tokens" },
      { kind: "transient", reason: "timeout" }
    ])
  })
})
