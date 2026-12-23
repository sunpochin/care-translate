// 檔案用途：驗證維運告警的推播行為與「是否真的送達」的回傳值契約。
// 所在層：test/ops，對應 src/ops/alert.ts。
// 主要關聯：src/ops/canary.ts 的告警去重直接依賴這個回傳值——送不出去卻回 true 會讓監控靜音。

import { describe, it, expect, vi, afterEach } from "vitest"
import { sendAlert } from "../../src/ops/alert"
import * as pushClient from "../../src/line/pushClient"
import type { Env } from "../../src/config/env"

const BASE_ENV: Env = {
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "access-token",
  GEMINI_API_KEY: "gemini-key"
}

describe("sendAlert", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("pushes an alert to ALERT_LINE_USER_ID when configured", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    const delivered = await sendAlert("文字訊息處理失敗", {
      ...BASE_ENV,
      ALERT_LINE_USER_ID: "U-dev"
    })

    expect(delivered).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api.line.me/v2/bot/message/push")
    const body = JSON.parse(init.body as string)
    expect(body.to).toBe("U-dev")
    expect(body.messages[0].text).toContain("文字訊息處理失敗")
  })

  it("does nothing when ALERT_LINE_USER_ID is not configured", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    const delivered = await sendAlert("文字訊息處理失敗", BASE_ENV)

    // 回 false 而不是 undefined：呼叫端要分得出「沒設定所以沒送」和「送出去了」。
    expect(delivered).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("does not throw and reports false when the push call itself fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")))

    await expect(
      sendAlert("文字訊息處理失敗", { ...BASE_ENV, ALERT_LINE_USER_ID: "U-dev" })
    ).resolves.toBe(false)
  })

  it("LINE 回非 2xx 時回報 false，而不是當成已送達", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }))

    await expect(
      sendAlert("文字訊息處理失敗", { ...BASE_ENV, ALERT_LINE_USER_ID: "U-dev" })
    ).resolves.toBe(false)
  })

  it("does not throw and logs alert_send_failed when pushMessage itself throws", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.spyOn(pushClient, "pushMessage").mockRejectedValue(new Error("unexpected throw"))

    await expect(
      sendAlert("文字訊息處理失敗", { ...BASE_ENV, ALERT_LINE_USER_ID: "U-dev" })
    ).resolves.toBe(false)

    const logged = logSpy.mock.calls.map((call) => call[0] as string).join("\n")
    expect(logged).toContain("alert_send_failed")
  })
})
