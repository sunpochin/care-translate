// 檔案用途：驗證 LINE 群組成員查詢的轉接層：端點選擇（群組／多人聊天室）、授權標頭，以及只有 200／404 才下結論。
// 所在層：test/line，與 pushClient、replyClient 等 LINE 轉接層測試並列；fetch 一律 mock，不打真實 API。
// 主要關聯：src/line/groupMemberClient.ts；呼叫端的快取與保守處理見 test/auth/ownerGroupMembership.test.ts。

import { afterEach, describe, expect, it, vi } from "vitest"
import { checkGroupMembership } from "../../src/line/groupMemberClient"

// 假 identifier：格式模仿 LINE 的 C/R/U + 32 碼 hex，但不是任何真實帳號。
const GROUP = "C00000000000000000000000000000001"
const ROOM = "R00000000000000000000000000000001"
const OWNER = "U00000000000000000000000000000001"

afterEach(() => {
  vi.unstubAllGlobals()
})

const stubStatus = (status: number) => {
  const fetchSpy = vi.fn().mockResolvedValue({ status, ok: status >= 200 && status < 300 })
  vi.stubGlobal("fetch", fetchSpy)
  return fetchSpy
}

describe("checkGroupMembership", () => {
  it("群組用 /group/{id}/member/{userId} 端點，並帶 Bearer token", async () => {
    const fetchSpy = stubStatus(200)

    const result = await checkGroupMembership(GROUP, OWNER, "tok")

    expect(result).toEqual({ membership: "member", status: 200 })
    expect(fetchSpy).toHaveBeenCalledWith(
      `https://api.line.me/v2/bot/group/${GROUP}/member/${OWNER}`,
      expect.objectContaining({
        method: "GET",
        headers: { Authorization: "Bearer tok" }
      })
    )
  })

  it("多人聊天室用 /room/{id}/member/{userId} 端點", async () => {
    const fetchSpy = stubStatus(200)

    await checkGroupMembership(ROOM, OWNER, "tok")

    expect(fetchSpy.mock.calls[0]![0]).toBe(
      `https://api.line.me/v2/bot/room/${ROOM}/member/${OWNER}`
    )
  })

  it("404 代表不在群組裡", async () => {
    stubStatus(404)
    expect(await checkGroupMembership(GROUP, OWNER, "tok")).toEqual({
      membership: "not_member",
      status: 404
    })
  })

  // 限流、LINE 故障、token 失效都不能被誤判成「在」或「不在」，否則會錯放無限額度或錯寫負面快取。
  for (const status of [401, 429, 500, 503]) {
    it(`${status} 回 unknown，不下結論`, async () => {
      stubStatus(status)
      expect(await checkGroupMembership(GROUP, OWNER, "tok")).toEqual({
        membership: "unknown",
        status
      })
    })
  }

  it("網路錯誤回 unknown，不 throw", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")))
    expect(await checkGroupMembership(GROUP, OWNER, "tok")).toEqual({ membership: "unknown" })
  })

  it("不是群組或聊天室 ID（例如一對一的 U 開頭）時不打 API", async () => {
    const fetchSpy = stubStatus(200)
    expect(await checkGroupMembership(OWNER, OWNER, "tok")).toEqual({ membership: "unknown" })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
