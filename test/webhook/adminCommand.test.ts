// 檔案用途：驗證管理者 /後台 指令的存取邊界：只有 ALERT_LINE_USER_ID 本人在 1:1 聊天會拿到統計卡片，
// 其他人或在群組裡一律當成普通文字，不洩漏任何統計。
// 所在層：test/webhook，走完整 webhook 流程（驗簽 → 分派 → textCommands）；統計數字本身的正確性見 test/db/adminStats.test.ts。
// 主要關聯：src/webhook/textCommands.ts、src/db/adminStats.ts、src/line/flexMessage.ts 的 buildAdminStatsFlexContainer。

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import app from "../../src/index"
import { TEST_ENV, signBody, createExecutionContext } from "../helpers/webhook"
import { createTestD1, fakeLineUserId, type TestD1 } from "../helpers/d1"
import type { Env } from "../../src/config/env"

const OWNER_ID = fakeLineUserId()
const OTHER_ID = fakeLineUserId()
const GROUP_ID = "C0000000000000000000000000000group"

let d1: TestD1

beforeAll(async () => {
  d1 = await createTestD1()
}, 30_000)

afterAll(async () => {
  await d1?.dispose()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// 送一則文字進 webhook，回傳所有送往 LINE reply API 的訊息 JSON 字串（可能沒有，例如翻譯失敗的路徑）。
const sendText = async (
  text: string,
  source: Record<string, string>,
  env: Env
): Promise<string[]> => {
  const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
  vi.stubGlobal("fetch", fetchSpy)
  const { ctx, waitForBackgroundTasks } = createExecutionContext()

  const rawBody = JSON.stringify({
    destination: "x",
    events: [
      {
        type: "message",
        replyToken: "reply-admin-token",
        source,
        message: { type: "text", id: "m1", text }
      }
    ]
  })
  const response = await app.request(
    "/webhook",
    {
      method: "POST",
      headers: { "x-line-signature": await signBody(rawBody), "Content-Type": "application/json" },
      body: rawBody
    },
    env,
    ctx
  )
  await waitForBackgroundTasks()
  expect(response.status).toBe(200)

  return fetchSpy.mock.calls
    .filter((call) => (call[0] as string).includes("message/reply"))
    .map((call) => (call[1] as RequestInit).body as string)
}

describe("/後台 管理者指令", () => {
  const ownerEnv = (): Env => ({ ...TEST_ENV, ALERT_LINE_USER_ID: OWNER_ID, DB: d1.db })

  for (const command of ["/後台", "/admin"]) {
    it(`管理者本人在 1:1 傳 ${command} 會拿到雙語統計卡片`, async () => {
      const replies = await sendText(command, { type: "user", userId: OWNER_ID }, ownerEnv())

      expect(replies).toHaveLength(1)
      const message = JSON.parse(replies[0]!).messages[0]
      expect(message.type).toBe("flex")
      expect(message.altText).toContain("後台統計")
      const json = JSON.stringify(message)
      expect(json).toContain("Statistik Admin")
      expect(json).toContain("總用戶 / Total")
    })
  }

  it("不是管理者傳 /後台 時不會拿到任何統計", async () => {
    const replies = await sendText("/後台", { type: "user", userId: OTHER_ID }, ownerEnv())

    // 仍然有回覆（落回一般翻譯流程），確保這個測試不是因為「什麼都沒回」而空洞地通過。
    expect(replies.length).toBeGreaterThan(0)
    for (const body of replies) {
      expect(body).not.toContain("後台統計")
      expect(body).not.toContain("Statistik Admin")
    }
  })

  it("管理者在群組裡傳 /後台 也不回統計（看護與家屬都看得到群組）", async () => {
    const replies = await sendText(
      "/後台",
      { type: "group", groupId: GROUP_ID, userId: OWNER_ID },
      ownerEnv()
    )

    for (const body of replies) {
      expect(body).not.toContain("後台統計")
      expect(body).not.toContain("Statistik Admin")
    }
  })

  it("沒有設定管理者 ID 時，任何人都拿不到統計", async () => {
    const replies = await sendText(
      "/後台",
      { type: "user", userId: OWNER_ID },
      { ...TEST_ENV, DB: d1.db }
    )

    for (const body of replies) {
      expect(body).not.toContain("Statistik Admin")
    }
  })

  it("沒有 D1 時回雙語的讀不到提示，而不是沒有回應", async () => {
    const replies = await sendText(
      "/後台",
      { type: "user", userId: OWNER_ID },
      { ...TEST_ENV, ALERT_LINE_USER_ID: OWNER_ID }
    )

    expect(replies).toHaveLength(1)
    const message = JSON.parse(replies[0]!).messages[0]
    expect(message.type).toBe("text")
    expect(message.text).toContain("後台統計暫時讀不到")
    expect(message.text).toContain("Statistik admin tidak dapat dimuat")
  })
})
