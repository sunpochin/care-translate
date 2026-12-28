// 檔案用途：驗證 callGemini 的「總時間預算 + 每次嘗試逾時」語意，確保重試不會在預算快用完時白白發出。
// 所在層：test/gemini，Gemini adapter 的 focused 單元測試；與 client.test.ts 分檔，避免與 API key 傳遞方式的修改互相衝突。
// 主要關聯：測試 src/gemini/client.ts 的 GEMINI_TOTAL_BUDGET_MS／GEMINI_MIN_ATTEMPT_MS；預算表見 TECHNICAL.md。

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import { callGemini, GEMINI_MIN_ATTEMPT_MS, GEMINI_TOTAL_BUDGET_MS } from "../../src/gemini/client"

// 模擬一個「過了 delayMs 才回應」且會遵守 AbortSignal 的 fetch，貼近真實 runtime 行為。
const delayedResponse = (delayMs: number, response: unknown) =>
  vi.fn((_url: string, init: RequestInit) => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(response), delayMs)
      init.signal?.addEventListener("abort", () => {
        clearTimeout(timer)
        const error = new Error("The operation was aborted")
        error.name = "AbortError"
        reject(error)
      })
    })
  })

const okResponse = {
  ok: true,
  json: async () => ({ candidates: [{ content: { parts: [{ text: "hasil" }] } }] })
}

describe("callGemini timeout budget", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, "log").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("does not start a retry when the remaining budget is below the minimum attempt time", async () => {
    // 第一次嘗試拖到預算只剩不到「退避 + 最低嘗試時間」才回 503：
    // 舊版會照樣重試，送出一個幾乎立刻被 abort 的請求。
    const slowFailure = GEMINI_TOTAL_BUDGET_MS - GEMINI_MIN_ATTEMPT_MS
    const fetchSpy = delayedResponse(slowFailure, { ok: false, status: 503 })
    vi.stubGlobal("fetch", fetchSpy)

    const pending = callGemini("prompt", "fake-key")
    await vi.advanceTimersByTimeAsync(GEMINI_TOTAL_BUDGET_MS + 1_000)

    expect(await pending).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const logged = vi.mocked(console.log).mock.calls.map((call) => String(call[0]))
    expect(logged.some((line) => line.includes("gemini_retry_skipped_budget"))).toBe(true)
  })

  it("still retries a fast 503 because plenty of budget remains", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce(okResponse)
    vi.stubGlobal("fetch", fetchSpy)

    const pending = callGemini("prompt", "fake-key")
    await vi.advanceTimersByTimeAsync(1_000)

    expect(await pending).toBe("hasil")
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it("aborts a hanging request once the total budget is spent", async () => {
    const fetchSpy = delayedResponse(60_000, okResponse)
    vi.stubGlobal("fetch", fetchSpy)

    const pending = callGemini("prompt", "fake-key")
    await vi.advanceTimersByTimeAsync(GEMINI_TOTAL_BUDGET_MS)

    expect(await pending).toBeNull()
    const logged = vi.mocked(console.log).mock.calls.map((call) => String(call[0]))
    expect(logged.some((line) => line.includes("gemini_timeout"))).toBe(true)
  })

  it("never runs past the total budget even when every attempt is a slow 503", async () => {
    // 每次 503 都花 6 秒：第一次 6s、重試在 6.5s 開始、12.5s 回 503，
    // 此時剩 2.5s，扣掉退避後不足最低嘗試時間，應停止而不是再發第三次。
    const fetchSpy = delayedResponse(6_000, { ok: false, status: 503 })
    vi.stubGlobal("fetch", fetchSpy)

    const pending = callGemini("prompt", "fake-key")
    await vi.advanceTimersByTimeAsync(GEMINI_TOTAL_BUDGET_MS + 1_000)

    expect(await pending).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
})
