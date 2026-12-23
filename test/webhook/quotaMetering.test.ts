// 檔案用途：驗證額度預檢、擁有者群組記憶、冪等鍵與扣量帳本在三條流程中的共同保證。
// 所在層：test/webhook，跨 text／audio／photo handler 保護 src/auth/quota.ts 與 src/billing/metering.ts 的接線。
// 主要關聯：以模擬 D1 與 KV 走完整個 webhook 入口；共用輔助函式在 test/helpers/webhook.ts。

import { describe, it, expect, vi, afterEach } from "vitest"
import app from "../../src/index"
import { getCurrentPeriodStart } from "../../src/auth/quota"
import { TEST_ENV, signBody, createExecutionContext, createMockD1 } from "../helpers/webhook"

describe("POST /webhook 額度與扣量", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("remembers the owner's group and lets later caregiver messages bypass quota", async () => {
    const mockKVStore = new Map<string, string>()
    const mockKV = {
      get: async (key: string, type?: string) => {
        const value = mockKVStore.get(key) ?? null
        return type === "json" && value ? JSON.parse(value) : value
      },
      put: async (key: string, value: string) => {
        mockKVStore.set(key, value)
      }
    }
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

    const ownerBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-owner",
          source: { type: "group", groupId: "G-family", userId: "U-owner" },
          message: { type: "text", id: "m-owner", text: "阿嬤今天吃藥了嗎" }
        }
      ]
    })
    const ownerSignature = await signBody(ownerBody)
    const ownerContext = createExecutionContext()
    const env = {
      ...TEST_ENV,
      ALERT_LINE_USER_ID: "U-owner",
      ALLOWED_GROUP_IDS: "G-family",
      BOT_KV: mockKV as any
    }

    const ownerResponse = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": ownerSignature, "Content-Type": "application/json" },
        body: ownerBody
      },
      env,
      ownerContext.ctx
    )
    await ownerContext.waitForBackgroundTasks()

    expect(ownerResponse.status).toBe(200)
    expect(mockKVStore.get("owner-group:G-family")).toBe("1")

    mockKVStore.set(
      "quota:G-family",
      JSON.stringify({
        usedCount: 100,
        limit: 100,
        periodStart: "2026-08-01",
        tier: "free"
      })
    )
    const caregiverBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-caregiver",
          source: { type: "group", groupId: "G-family", userId: "U-caregiver" },
          message: {
            type: "text",
            id: "m-caregiver",
            text: "Apakah nenek sudah minum obat hari ini?"
          }
        }
      ]
    })
    const caregiverSignature = await signBody(caregiverBody)
    const caregiverContext = createExecutionContext()

    const caregiverResponse = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "x-line-signature": caregiverSignature,
          "Content-Type": "application/json"
        },
        body: caregiverBody
      },
      env,
      caregiverContext.ctx
    )
    await caregiverContext.waitForBackgroundTasks()

    expect(caregiverResponse.status).toBe(200)
    expect(fetchSpy.mock.calls.some((call) => (call[0] as string).includes("message/reply"))).toBe(
      true
    )
  })

  it("keeps fixed common phrases at 0 unit and writes no usage event", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api.line.me")) return Promise.resolve({ ok: true, json: async () => ({}) })
      throw new Error(`unexpected external call: ${url}`)
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const { db, prepareCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          webhookEventId: "whe-common",
          replyToken: "reply-token-common",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m-common", text: "好的" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, DB: db },
      ctx
    )
    await waitForBackgroundTasks()

    // 固定短句不呼叫任何模型，也不該在帳本留下扣量事件
    expect(
      fetchSpy.mock.calls.some(([url]) =>
        (url as string).includes("generativelanguage.googleapis.com")
      )
    ).toBe(false)
    expect(prepareCalls.some((sql) => sql.includes("INSERT OR IGNORE INTO usage_events"))).toBe(
      false
    )
  })

  it("does not charge usage when the LINE reply itself fails", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Nenek sudah minum obat?" }] } }]
          })
        })
      }
      // LINE Reply API 失敗：使用者根本沒收到譯文，不能扣量
      if (url.includes("api.line.me")) {
        return Promise.resolve({ ok: false, status: 500, text: async () => "boom" })
      }
      throw new Error(`unexpected external call: ${url}`)
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const { db, prepareCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          webhookEventId: "whe-reply-fail",
          replyToken: "reply-token-fail",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m-reply-fail", text: "阿嬤今天吃藥了嗎" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, DB: db },
      ctx
    )
    await waitForBackgroundTasks()

    expect(prepareCalls.some((sql) => sql.includes("INSERT OR IGNORE INTO usage_events"))).toBe(
      false
    )
  })

  it("uses the LINE webhookEventId as the metering idempotency key so redeliveries repeat it", async () => {
    const runOnce = async (): Promise<unknown> => {
      const fetchSpy = vi.fn().mockImplementation((url: string) => {
        if (url.includes("generativelanguage.googleapis.com")) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              candidates: [{ content: { parts: [{ text: "Nenek sudah minum obat?" }] } }]
            })
          })
        }
        if (url.includes("api.line.me")) {
          return Promise.resolve({ ok: true, json: async () => ({}) })
        }
        throw new Error(`unexpected external call: ${url}`)
      })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()
      const { db, prepareCalls, bindCalls } = createMockD1()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            webhookEventId: "whe-stable",
            replyToken: "reply-token-redelivery",
            source: { type: "user", userId: "U1" },
            message: { type: "text", id: "m-redelivery", text: "阿嬤今天吃藥了嗎" }
          }
        ]
      })
      const signature = await signBody(rawBody)

      await app.request(
        "/webhook",
        {
          method: "POST",
          headers: { "x-line-signature": signature, "Content-Type": "application/json" },
          body: rawBody
        },
        { ...TEST_ENV, DB: db },
        ctx
      )
      await waitForBackgroundTasks()

      const insertIndex = prepareCalls.findIndex((sql) =>
        sql.includes("INSERT OR IGNORE INTO usage_events")
      )
      expect(insertIndex).toBeGreaterThanOrEqual(0)
      return bindCalls[insertIndex]?.[0]
    }

    // 重送帶同一個 webhookEventId，因此送進帳本的冪等鍵一致，由 UNIQUE 約束擋掉第二次扣量
    expect(await runOnce()).toBe("U1:text:whe-stable")
    expect(await runOnce()).toBe("U1:text:whe-stable")
  })

  it("replies bilingually and skips the model call when the balance cannot cover an audio message", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api.line.me")) return Promise.resolve({ ok: true, json: async () => ({}) })
      throw new Error(`unexpected external call: ${url}`)
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    // 免費額度已用完、錢包只剩 3 units，但 60 秒語音要 10 units
    const { db } = createMockD1({
      tier: "free",
      monthly_limit: 100,
      used_count: 100,
      period_start: getCurrentPeriodStart(),
      available_units: 3,
      free_units: 0
    })

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          webhookEventId: "whe-low-balance",
          replyToken: "reply-token-low-balance",
          source: { type: "user", userId: "U-low" },
          message: { type: "audio", id: "m-low-balance", duration: 60000 }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, DB: db },
      ctx
    )
    await waitForBackgroundTasks()

    // 餘額不足時不該再花錢呼叫 Gemini
    expect(
      fetchSpy.mock.calls.some(([url]) =>
        (url as string).includes("generativelanguage.googleapis.com")
      )
    ).toBe(false)

    const replyCall = fetchSpy.mock.calls.find(([url]) =>
      (url as string).includes("api.line.me")
    ) as [string, { body: string }]
    const replyText = JSON.parse(replyCall[1].body).messages[0].text
    expect(replyText).toContain("剩餘額度不足")
    // 推廣期文案不再導向加值（Issue #89）；TEST_ENV 沒設 PAYMENTS_ENABLED，走的就是 fail-closed 預設。
    expect(replyText).toContain("Kuota gratis masa promosi")
    expect(replyText).not.toContain("請先加值")
  })

  it("keeps whitelisted tenants unlimited by never writing a debit for them", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Nenek sudah minum obat?" }] } }]
          })
        })
      }
      if (url.includes("api.line.me")) return Promise.resolve({ ok: true, json: async () => ({}) })
      throw new Error(`unexpected external call: ${url}`)
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const { db, prepareCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          webhookEventId: "whe-unlimited",
          replyToken: "reply-token-unlimited",
          source: { type: "group", groupId: "family_group_123", userId: "U1" },
          message: { type: "text", id: "m-unlimited", text: "阿嬤今天吃藥了嗎" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await app.request(
      "/webhook",
      {
        method: "POST",
        headers: { "x-line-signature": signature, "Content-Type": "application/json" },
        body: rawBody
      },
      { ...TEST_ENV, DB: db, ALLOWED_GROUP_IDS: "family_group_123" },
      ctx
    )
    await waitForBackgroundTasks()

    expect(prepareCalls.some((sql) => sql.includes("INSERT OR IGNORE INTO usage_events"))).toBe(
      false
    )
  })
})
