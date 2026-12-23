// 檔案用途：驗證「群組開放、私訊關閉」時，陌生人一對一私訊的提示判斷與送出（Issue #115）。
// 所在層：test/webhook，只保護 src/webhook/groupOnlyHint.ts；路由層的整合行為在 test/routes/webhook.test.ts。
// 主要關聯：判斷沿用 src/auth/allowedUsers.ts，文案出自 src/webhook/messages.ts；識別碼一律是假的。

import { describe, it, expect, vi, afterEach } from "vitest"
import type { Env } from "../../src/config/env"
import { sendGroupOnlyHint, shouldSendGroupOnlyHint } from "../../src/webhook/groupOnlyHint"
import { GROUP_ONLY_HINT_MESSAGE } from "../../src/webhook/messages"
import { TEST_ENV } from "../helpers/webhook"

// 對照正式環境推廣期的形狀：使用者白名單有設、群組白名單沒設。
const PROMO_ENV: Env = { ...TEST_ENV, ALLOWED_USER_IDS: "U-family-a,U-family-b" }

describe("shouldSendGroupOnlyHint", () => {
  it("陌生人一對一私訊、群組開放 → 要回提示", () => {
    expect(shouldSendGroupOnlyHint({ userId: "U-stranger" }, PROMO_ENV)).toBe(true)
  })

  it("白名單內的人不回提示（他們照常翻譯）", () => {
    expect(shouldSendGroupOnlyHint({ userId: "U-family-b" }, PROMO_ENV)).toBe(false)
  })

  it("群組訊息一律不回提示", () => {
    expect(shouldSendGroupOnlyHint({ userId: "U-stranger", groupId: "G-x" }, PROMO_ENV)).toBe(false)
  })

  it("群組白名單也有設（私人模式）→ 不回提示", () => {
    const env = { ...PROMO_ENV, ALLOWED_GROUP_IDS: "G-family" }
    expect(shouldSendGroupOnlyHint({ userId: "U-stranger" }, env)).toBe(false)
  })

  it("群組白名單只有空白＝沒設定，仍然回提示（與 isGroupAllowed 的認定一致）", () => {
    const env = { ...PROMO_ENV, ALLOWED_GROUP_IDS: "   " }
    expect(shouldSendGroupOnlyHint({ userId: "U-stranger" }, env)).toBe(true)
  })

  it("使用者白名單沒設時所有人都放行，不會走到提示", () => {
    expect(shouldSendGroupOnlyHint({ userId: "U-stranger" }, TEST_ENV)).toBe(false)
  })
})

describe("sendGroupOnlyHint", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("用 Reply API 送出雙語提示", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)

    await sendGroupOnlyHint("reply-token-1", PROMO_ENV)

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toContain("message/reply")
    const body = JSON.parse(String(init.body))
    expect(body.replyToken).toBe("reply-token-1")
    expect(body.messages[0].text).toBe(GROUP_ONLY_HINT_MESSAGE)
  })

  it("文案同時有印尼文與中文，且不提額度或推廣期數字（推廣結束後不必改）", () => {
    expect(GROUP_ONLY_HINT_MESSAGE).toContain("grup LINE")
    expect(GROUP_ONLY_HINT_MESSAGE).toContain("LINE 群組")
    expect(GROUP_ONLY_HINT_MESSAGE).not.toMatch(/\d{2,}|units?|unit\b|推廣|promosi/i)
  })

  it("網路錯誤時不拋錯、不推播告警，只留 log", async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error("network down"))
    vi.stubGlobal("fetch", fetchSpy)
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)

    await expect(
      sendGroupOnlyHint("reply-token-1", { ...PROMO_ENV, ALERT_LINE_USER_ID: "U-owner" })
    ).resolves.toBeUndefined()

    // 只打了那一次 reply，沒有額外的 push 告警。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(
      logSpy.mock.calls.some((call) => String(call[0]).includes("group_only_hint_failed"))
    ).toBe(true)
    logSpy.mockRestore()
  })

  it("LINE 回非 2xx 時同樣不告警", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)

    await sendGroupOnlyHint("reply-token-1", { ...PROMO_ENV, ALERT_LINE_USER_ID: "U-owner" })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})
