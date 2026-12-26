// 檔案用途：驗證 LINE Push API client 的請求格式、回應狀態判斷與逾時中斷保護。
// 所在層：test/line，保護 src/line/pushClient.ts 的 HTTP 傳輸契約。
// 主要關聯：對應 src/ops/alert.ts、src/auth/quota.ts 與 src/routes/payment.ts 的推播呼叫。

import { describe, it, expect, vi, afterEach } from "vitest"
import { LINE_PUSH_TIMEOUT_MS, pushMessage } from "../../src/line/pushClient"

describe("pushMessage", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("sends the exact JSON shape LINE's Push API expects", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await pushMessage("U-alert-user", "halo", "test-access-token")

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]

    expect(url).toBe("https://api.line.me/v2/bot/message/push")
    expect(init.method).toBe("POST")
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer test-access-token"
    })
    expect(JSON.parse(init.body as string)).toEqual({
      to: "U-alert-user",
      messages: [{ type: "text", text: "halo" }]
    })
  })

  it("returns true when LINE responds ok", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }))

    const result = await pushMessage("U-alert-user", "halo", "test-access-token")

    expect(result).toBe(true)
  })

  it("returns false when LINE responds with a non-ok status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 400 }))

    const result = await pushMessage("U-alert-user", "halo", "test-access-token")

    expect(result).toBe(false)
  })

  it("aborts hung push requests after LINE_PUSH_TIMEOUT_MS and returns false", async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"))
          })
        })
      })
    )

    const pending = pushMessage("U-alert-user", "halo", "test-access-token")
    await vi.advanceTimersByTimeAsync(LINE_PUSH_TIMEOUT_MS)

    await expect(pending).resolves.toBe(false)
  })
})
