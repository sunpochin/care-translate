// 檔案用途：驗證 LINE webhook 路由層的簽章驗證、非訊息事件短路與白名單授權過濾。
// 所在層：test/routes，只保護 src/routes/webhook.ts 的驗簽與分派決策，不含三條流程的細節。
// 主要關聯：三條訊息流程的測試已拆到 test/webhook/；共用的簽章與 D1 模擬在 test/helpers/webhook.ts。

import { describe, it, expect, vi, afterEach } from "vitest"
import app from "../../src/index"
import { TEST_ENV, signBody, createExecutionContext, createMockD1 } from "../helpers/webhook"
import { GROUP_ONLY_HINT_MESSAGE } from "../../src/webhook/messages"

// 被使用者白名單擋下、但群組開放時（Issue #115）：唯一允許的對外請求是一則 Reply API 的「請到群組使用」提示，
// 不能有任何模型或 LINE content 呼叫——陌生人私訊依然拿不到翻譯，只是不再完全沉默。
const expectOnlyGroupOnlyHint = (fetchSpy: ReturnType<typeof vi.fn>) => {
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
  expect(url).toContain("message/reply")
  expect(JSON.parse(String(init.body)).messages[0].text).toBe(GROUP_ONLY_HINT_MESSAGE)
}

describe("POST /webhook 路由與授權", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("rejects requests with an invalid signature", async () => {
    const rawBody = JSON.stringify({ destination: "x", events: [] })

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": "bogus", "Content-Type": "application/json" },
        body: rawBody
      },
      TEST_ENV
    )

    expect(response.status).toBe(401)
  })

  it("returns 200 quickly for non-message events without calling Gemini or LINE", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [{ type: "follow", replyToken: "t1", source: { type: "user", userId: "U1" } }]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("does not translate 1:1 text from users off ALLOWED_USER_IDS, only replies the group-only hint", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U-not-allowed" },
          message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_USER_IDS: "U-allowed-only" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expectOnlyGroupOnlyHint(fetchSpy)
  })

  it("skips group messages from groups not on the ALLOWED_GROUP_IDS whitelist", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "group", groupId: "G-not-allowed", userId: "U1" },
          message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_GROUP_IDS: "G-allowed-only" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("processes group messages from a group on the ALLOWED_GROUP_IDS whitelist", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "halo" }] } }]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "group", groupId: "G-allowed", userId: "U1" },
          message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_GROUP_IDS: "G-allowed" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    expect(lineCallArgs).toBeDefined()
  })

  it("processes group messages from an allowed group even if the sender is not on the ALLOWED_USER_IDS whitelist", async () => {
    // 模擬外部 API 回傳
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "halo" }] } }]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    // 建立群組訊息，發話者不在允許的使用者名單內，但群組在允許名單內
    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "group", groupId: "G-allowed", userId: "U-not-allowed" },
          message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_GROUP_IDS: "G-allowed", ALLOWED_USER_IDS: "U-allowed-only" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    // 驗證是否有發送回覆
    expect(lineCallArgs).toBeDefined()
  })

  it("does not restrict 1:1 chat messages even when ALLOWED_GROUP_IDS is configured", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "halo" }] } }]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_GROUP_IDS: "G-some-other-group" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    expect(lineCallArgs).toBeDefined()
  })

  it("does not transcribe 1:1 audio from users off ALLOWED_USER_IDS, only replies the group-only hint", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U-not-allowed" },
          message: { type: "audio", id: "audio-msg-1" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_USER_IDS: "U-allowed-only" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expectOnlyGroupOnlyHint(fetchSpy)
  })

  it("does not read 1:1 photos from users off ALLOWED_USER_IDS, only replies the group-only hint", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U-not-allowed" },
          message: { type: "image", id: "photo-msg-1" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_USER_IDS: "U-allowed-only" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expectOnlyGroupOnlyHint(fetchSpy)
  })

  // 兩個白名單都有設＝整個 bot 是私人模式：叫陌生人「拉進群組」一樣會被擋，所以維持原本的完全沉默。
  it("stays silent to 1:1 strangers when ALLOWED_GROUP_IDS is also configured (private mode)", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U-not-allowed" },
          message: { type: "text", id: "m1", text: "你好" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_USER_IDS: "U-allowed-only", ALLOWED_GROUP_IDS: "G-allowed-only" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  // 提示是免費的說明，不能順手建立租戶、查額度或寫帳本；否則每個試私訊的陌生人都會在 D1 留下一列。
  it("sends the group-only hint without touching D1 or the quota cache", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { db, prepareCalls } = createMockD1()
    const kvGet = vi.fn()
    const kvPut = vi.fn()
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U-not-allowed" },
          message: { type: "text", id: "m1", text: "/用量" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      {
        ...TEST_ENV,
        ALLOWED_USER_IDS: "U-allowed-only",
        DB: db,
        BOT_KV: { get: kvGet, put: kvPut } as unknown as KVNamespace
      },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expectOnlyGroupOnlyHint(fetchSpy)
    expect(prepareCalls).toHaveLength(0)
    expect(kvGet).not.toHaveBeenCalled()
    expect(kvPut).not.toHaveBeenCalled()
  })

  // 一次傳好幾張照片（相簿）會在同一個 webhook 裡拆成多個事件；同一個人只該收到一份說明，而不是每張照片各一份。
  it("sends only one group-only hint per user per webhook request (e.g. a photo album)", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [1, 2, 3].map((n) => ({
        type: "message",
        replyToken: `reply-token-${n}`,
        source: { type: "user", userId: "U-not-allowed" },
        message: { type: "image", id: `photo-msg-${n}` }
      }))
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_USER_IDS: "U-allowed-only" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expectOnlyGroupOnlyHint(fetchSpy)
  })

  // 陌生人第一則常常是貼圖；貼圖、影片、檔案、位置沒有專屬流程，也必須收到提示，否則 bot 看起來還是壞的（Codex review）。
  it.each(["sticker", "video", "file", "location"])(
    "replies the group-only hint to a 1:1 %s from users off ALLOWED_USER_IDS",
    async (messageType) => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-token-1",
            source: { type: "user", userId: "U-not-allowed" },
            message: { type: messageType, id: "m1" }
          }
        ]
      })
      const signature = await signBody(rawBody)

      const response = await app.request(
        "/webhook",
        {
          method: "POST",
          headers: { "x-line-signature": signature, "Content-Type": "application/json" },
          body: rawBody
        },
        { ...TEST_ENV, ALLOWED_USER_IDS: "U-allowed-only" },
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)
      expectOnlyGroupOnlyHint(fetchSpy)
    }
  )

  // 群組裡的貼圖、白名單內的人私訊貼圖：沒有對應流程，維持原本什麼都不做。
  it.each([
    ["a stranger group", { type: "group", groupId: "G-stranger", userId: "U-not-allowed" }],
    ["an allowed 1:1 user", { type: "user", userId: "U-allowed-only" }]
  ])("stays silent to stickers from %s", async (_label, source) => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source,
          message: { type: "sticker", id: "m1" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_USER_IDS: "U-allowed-only" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  // 貼圖加文字一起送來時，同一個人還是只收到一份提示。
  it("dedupes the hint across supported and unsupported message types in one request", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U-not-allowed" },
          message: { type: "sticker", id: "m1" }
        },
        {
          type: "message",
          replyToken: "reply-token-2",
          source: { type: "user", userId: "U-not-allowed" },
          message: { type: "text", id: "m2", text: "halo" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, ALLOWED_USER_IDS: "U-allowed-only" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expectOnlyGroupOnlyHint(fetchSpy)
  })

  describe("正式環境形狀（只設 ALLOWED_USER_IDS）：放行的訊息不能被誤發提示", () => {
    const PROMO_ENV = { ...TEST_ENV, ALLOWED_USER_IDS: "U-allowed-only" }

    const translatingFetch = () =>
      vi.fn().mockImplementation((url: string) => {
        if (url.includes("generativelanguage.googleapis.com")) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ candidates: [{ content: { parts: [{ text: "halo" }] } }] })
          })
        }
        return Promise.resolve({ ok: true, json: async () => ({}) })
      })

    const sendText = async (source: Record<string, string>) => {
      const fetchSpy = translatingFetch()
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()
      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-token-1",
            source,
            message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
          }
        ]
      })
      const response = await app.request(
        "/webhook",
        {
          method: "POST",
          headers: {
            "x-line-signature": await signBody(rawBody),
            "Content-Type": "application/json"
          },
          body: rawBody
        },
        PROMO_ENV,
        ctx
      )
      await waitForBackgroundTasks()
      expect(response.status).toBe(200)
      return fetchSpy
    }

    const expectTranslatedWithoutHint = (fetchSpy: ReturnType<typeof vi.fn>) => {
      const urls = fetchSpy.mock.calls.map((call) => call[0] as string)
      expect(urls.some((url) => url.includes("generativelanguage.googleapis.com"))).toBe(true)
      const replyBodies = fetchSpy.mock.calls
        .filter((call) => (call[0] as string).includes("message/reply"))
        .map((call) => String((call[1] as RequestInit).body))
      expect(replyBodies.length).toBeGreaterThan(0)
      for (const body of replyBodies) {
        expect(JSON.parse(body).messages[0].text).not.toBe(GROUP_ONLY_HINT_MESSAGE)
      }
    }

    it("陌生家庭群組的訊息照常翻譯，不收到提示", async () => {
      expectTranslatedWithoutHint(
        await sendText({ type: "group", groupId: "G-stranger", userId: "U-stranger" })
      )
    })

    it("白名單內的人一對一私訊照常翻譯，不收到提示", async () => {
      expectTranslatedWithoutHint(await sendText({ type: "user", userId: "U-allowed-only" }))
    })
  })

  it("returns 400 and logs webhook_invalid_json for malformed JSON after valid signature", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const rawBody = "{broken-json"
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      TEST_ENV
    )

    expect(response.status).toBe(400)
    expect(await response.text()).toBe("invalid json")
    const logged = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n")
    expect(logged).toContain("webhook_invalid_json")
    consoleSpy.mockRestore()
  })

  it("returns 400 and logs webhook_invalid_body when JSON lacks events array", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const rawBody = JSON.stringify({ destination: "x" })
    const signature = await signBody(rawBody)

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      TEST_ENV
    )

    expect(response.status).toBe(400)
    expect(await response.text()).toBe("invalid body")
    const logged = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n")
    expect(logged).toContain("webhook_invalid_body")
    consoleSpy.mockRestore()
  })

  it("processes a redelivered webhookEventId only once when BOT_KV is configured", async () => {
    const store = new Map<string, string>()
    const kv = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      put: vi.fn(async (k: string, v: string) => {
        store.set(k, v)
      })
    } as unknown as KVNamespace

    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ candidates: [{ content: { parts: [{ text: "halo" }] } }] })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)

    const sendEvent = async (isRedelivery: boolean) => {
      const { ctx, waitForBackgroundTasks } = createExecutionContext()
      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: isRedelivery ? "reply-2" : "reply-1",
            webhookEventId: "evt-redelivery-1",
            deliveryContext: { isRedelivery },
            source: { type: "user", userId: "U1" },
            message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
          }
        ]
      })
      const response = await app.request(
        "/webhook",
        {
          method: "POST",
          headers: {
            "x-line-signature": await signBody(rawBody),
            "Content-Type": "application/json"
          },
          body: rawBody
        },
        { ...TEST_ENV, BOT_KV: kv },
        ctx
      )
      expect(response.status).toBe(200)
      await waitForBackgroundTasks()
    }

    await sendEvent(false)
    await sendEvent(true)

    const geminiCalls = fetchSpy.mock.calls.filter((call) =>
      (call[0] as string).includes("generativelanguage.googleapis.com")
    )
    expect(geminiCalls).toHaveLength(1)
  })

  it("sends bilingual onboarding Flex card on group join event in open-group mode without calling Gemini or D1", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const prepareSpy = vi.fn()
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "join",
          replyToken: "reply-join-open",
          webhookEventId: "evt-join-open-1",
          source: { type: "group", groupId: "G-new-family" }
        }
      ]
    })

    const response = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "x-line-signature": await signBody(rawBody),
          "Content-Type": "application/json"
        },
        body: rawBody
      },
      { ...TEST_ENV, DB: { prepare: prepareSpy } as unknown as D1Database },
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expect(prepareSpy).not.toHaveBeenCalled()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toContain("message/reply")
    const body = JSON.parse(String(init.body))
    expect(body.messages[0].type).toBe("flex")
    expect(body.messages[0].contents.type).toBe("bubble")
  })

  it("respects ALLOWED_GROUP_IDS for join events", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const env = { ...TEST_ENV, ALLOWED_GROUP_IDS: "G-allowed" }

    const sendJoin = async (groupId: string, replyToken: string) => {
      const { ctx, waitForBackgroundTasks } = createExecutionContext()
      const rawBody = JSON.stringify({
        destination: "x",
        events: [{ type: "join", replyToken, source: { type: "group", groupId } }]
      })
      const response = await app.request(
        "/webhook",
        {
          method: "POST",
          headers: {
            "x-line-signature": await signBody(rawBody),
            "Content-Type": "application/json"
          },
          body: rawBody
        },
        env,
        ctx
      )
      expect(response.status).toBe(200)
      await waitForBackgroundTasks()
    }

    await sendJoin("G-blocked", "r-blocked")
    expect(fetchSpy).not.toHaveBeenCalled()

    await sendJoin("G-allowed", "r-allowed")
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0]![0] as string).toContain("message/reply")
  })

  it("processes a redelivered join webhookEventId only once when BOT_KV is configured", async () => {
    const store = new Map<string, string>()
    const kv = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      put: vi.fn(async (k: string, v: string) => {
        store.set(k, v)
      })
    } as unknown as KVNamespace
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)

    const sendJoin = async (isRedelivery: boolean) => {
      const { ctx, waitForBackgroundTasks } = createExecutionContext()
      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "join",
            replyToken: isRedelivery ? "r-join-2" : "r-join-1",
            webhookEventId: "evt-join-redelivery-1",
            deliveryContext: { isRedelivery },
            source: { type: "group", groupId: "G-1" }
          }
        ]
      })
      const response = await app.request(
        "/webhook",
        {
          method: "POST",
          headers: {
            "x-line-signature": await signBody(rawBody),
            "Content-Type": "application/json"
          },
          body: rawBody
        },
        { ...TEST_ENV, BOT_KV: kv },
        ctx
      )
      expect(response.status).toBe(200)
      await waitForBackgroundTasks()
    }

    await sendJoin(false)
    await sendJoin(true)

    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})
