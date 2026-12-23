// 檔案用途：驗證 cron 觸發真的接到金絲雀，而且排程不會影響既有的 HTTP 路由。
// 所在層：test/ops，對應 src/index.ts 的 scheduled handler 接線。
// 主要關聯：cron 時間設定在 wrangler.jsonc 的 triggers；實際工作在 src/ops/canary.ts。
// 這支測試存在的理由：接線壞掉（例如 default export 改成沒有 scheduled 的形狀）時，
// 金絲雀會安靜地永遠不執行，而「監控壞了」不會有任何人通知你——正是要避免的那種無聲失效。

import { afterEach, describe, expect, it, vi } from "vitest"
import app from "../../src/index"
import { createExecutionContext, TEST_ENV } from "../helpers/webhook"

describe("scheduled handler（cron → 金絲雀）", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("default export 同時帶著 fetch 與 scheduled", () => {
    expect(typeof app.fetch).toBe("function")
    expect(typeof app.scheduled).toBe("function")
  })

  it("cron 觸發會實際打翻譯 API（金絲雀有真的跑起來）", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text:
                        "Hari Senin depan tanggal 10/06 saya akan sampai di rumah nenek " +
                        "sekitar pukul 12:30, sorenya mengantar beliau ke poli endokrin."
                    }
                  ]
                }
              }
            ]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    app.scheduled({ cron: "0 * * * *" } as ScheduledController, TEST_ENV, ctx)
    await waitForBackgroundTasks()

    const geminiCalls = fetchSpy.mock.calls.filter((call) =>
      (call[0] as string).includes("generativelanguage.googleapis.com")
    )
    expect(geminiCalls).toHaveLength(1)
    // 金絲雀絕不走 LINE reply：看護端不該收到任何排程產生的訊息。
    expect(fetchSpy.mock.calls.some((call) => (call[0] as string).includes("message/reply"))).toBe(
      false
    )
  })

  it("加了 scheduled 之後，既有 HTTP 路由行為不變", async () => {
    const response = await app.request("/health", {}, TEST_ENV)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, service: "indo-tw-translate-bot" })
  })
})
