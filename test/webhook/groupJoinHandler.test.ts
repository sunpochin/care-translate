// 檔案用途：驗證群組首次拉入（join 事件）會透過 Reply API 回覆雙語新手引導 Flex 卡，且失敗時不拋錯也不送 Push 告警。
// 所在層：test/webhook，對應 src/webhook/groupJoinHandler.ts。
// 主要關聯：使用 test/helpers/webhook.ts 的 TEST_ENV 與 mocked fetch。

import { describe, it, expect, vi, afterEach } from "vitest"
import { GROUP_JOIN_WELCOME_ALT_TEXT, processJoinEvent } from "../../src/webhook/groupJoinHandler"
import { TEST_ENV } from "../helpers/webhook"

describe("processJoinEvent", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("以 Reply API 送出雙語新手引導 Flex Card，不觸碰 Push API 或 D1", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)
    const prepareSpy = vi.fn()
    const env = { ...TEST_ENV, DB: { prepare: prepareSpy } as unknown as D1Database }

    await processJoinEvent({ replyToken: "reply-join-1", groupId: "G-1" }, env)

    expect(prepareSpy).not.toHaveBeenCalled()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toContain("message/reply")
    const body = JSON.parse(String(init.body))
    expect(body.replyToken).toBe("reply-join-1")
    expect(body.messages[0].type).toBe("flex")
    expect(body.messages[0].altText).toBe(GROUP_JOIN_WELCOME_ALT_TEXT)
    expect(body.messages[0].contents.type).toBe("bubble")
  })

  it("Reply API 失敗拋錯時應安全吞掉例外且不觸發 Push API 告警", async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error("network down"))
    vi.stubGlobal("fetch", fetchSpy)

    await expect(
      processJoinEvent(
        { replyToken: "reply-join-fail", groupId: "G-1" },
        {
          ...TEST_ENV,
          ALERT_LINE_USER_ID: "U-owner"
        }
      )
    ).resolves.toBeUndefined()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0]![0] as string).toContain("message/reply")
  })
})
