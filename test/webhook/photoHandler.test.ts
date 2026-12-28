// 檔案用途：驗證照片訊息流程的 KV 暫存、快速回覆按鈕、辨識回覆與失敗 fallback。
// 所在層：test/webhook，保護 src/webhook/photoHandler.ts 的實際處理順序。
// 主要關聯：以模擬 LINE Content API、Gemini 與 KV 走完整個 webhook 入口；共用輔助函式在 test/helpers/webhook.ts。

import { describe, it, expect, vi, afterEach } from "vitest"
import app from "../../src/index"
import { URGENT_WARNING } from "../../src/translate/safetyGuard"
import { TEST_ENV, signBody, createExecutionContext, createMockD1 } from "../helpers/webhook"

const isReplyUrl = (call: unknown[]): boolean =>
  typeof call[0] === "string" && call[0].includes("message/reply")

const isPushUrl = (call: unknown[]): boolean =>
  typeof call[0] === "string" && call[0].includes("message/push")

const parseCallJsonBody = (call: unknown[] | undefined): Record<string, unknown> => {
  const init = call?.[1]
  if (typeof init !== "object" || init === null || !("body" in init)) return {}
  if (typeof init.body !== "string") return {}
  const parsed: unknown = JSON.parse(init.body)
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? Object.fromEntries(Object.entries(parsed))
    : {}
}

const getFirstMessage = (body: Record<string, unknown>): Record<string, unknown> => {
  const messages = body.messages
  if (!Array.isArray(messages) || messages.length === 0) return {}
  const first: unknown = messages[0]
  return typeof first === "object" && first !== null && !Array.isArray(first)
    ? Object.fromEntries(Object.entries(first))
    : {}
}

describe("POST /webhook 照片訊息", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("translates a photo message and replies with the structured format", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "辨識原文：\n每日三次，一次一顆\n\n印尼文翻譯：\n3 kali sehari, 1 tablet setiap kali\n\n中文摘要：\n一天吃三次藥，一次一顆\n\n需要確認的地方：\n無"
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

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U1" },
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    const contentCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("api-data.line.me/v2/bot/message/photo-msg-1/content")
    )
    expect(contentCallArgs).toBeDefined()

    const geminiCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("generativelanguage.googleapis.com")
    )
    const geminiBody = JSON.parse((geminiCallArgs![1] as RequestInit).body as string)
    expect(geminiBody.contents[0].parts[1].inline_data.mime_type).toBe("image/jpeg")

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].type).toBe("flex")
    expect(lineBody.messages[0].altText).toContain("藥袋／文件辨識結果")
    const cardJson = JSON.stringify(lineBody.messages[0].contents)
    expect(cardJson).toContain("每日三次，一次一顆")
    expect(cardJson).toContain("3 kali sehari, 1 tablet setiap kali")
    expect(cardJson).toContain("一天吃三次藥，一次一顆")
    expect(cardJson).toContain("需要確認的地方：無")
    expect(cardJson).toContain("服藥劑量／時間重點")
  })

  it("renders a top urgent warning block inside the Flex Card when structured photo output contains a danger signal", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "辨識原文：\n血壓 210/120，阿公胸悶\n\n印尼文翻譯：\nTekanan darah 210/120, kakek sesak dada\n\n中文摘要：\n血壓 210/120 胸悶\n\n需要確認的地方：\n請立即確認"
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

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-danger-flex",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-danger-flex" }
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
      { ...TEST_ENV, EMERGENCY_CONTACT: "0912-345-678" },
      ctx
    )

    expect(response.status).toBe(200)
    await waitForBackgroundTasks()

    const lineCallArgs = fetchSpy.mock.calls.find(isReplyUrl)
    const firstMessage = getFirstMessage(parseCallJsonBody(lineCallArgs))
    expect(firstMessage.type).toBe("flex")
    expect(firstMessage.altText).toContain("🚨 緊急提醒｜")
    const cardJson = JSON.stringify(firstMessage.contents)
    expect(cardJson).toContain("這可能需要立即聯絡家人或醫療人員。")
    expect(cardJson).toContain("0912-345-678")
  })

  it("falls back to plain text when a structured photo output asks the user to retake a blurry photo", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "辨識原文：\n無法辨識\n\n印尼文翻譯：\nTidak dapat membaca teks karena foto buram.\n\n中文摘要：\n照片模糊無法辨識\n\n需要確認的地方：\n照片不清楚，請重新拍攝更清楚、對焦正確的照片再傳一次"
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

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-blurry-text",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-blurry-text" }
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
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    const lineCallArgs = fetchSpy.mock.calls.find(isReplyUrl)
    const firstMessage = getFirstMessage(parseCallJsonBody(lineCallArgs))
    expect(firstMessage.type).toBe("text")
    expect(firstMessage.text).toContain("請重新拍攝更清楚、對焦正確的照片再傳一次")
  })

  it("falls back to plain text when photo content exceeds Flex safety limits and still keeps full content", async () => {
    const longRaw = "藥袋明細".repeat(420)
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: `辨識原文：\n${longRaw}\n\n印尼文翻譯：\nDaftar obat panjang\n\n中文摘要：\n長藥袋內容\n\n需要確認的地方：\n無`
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

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-oversize-text",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-oversize-text" }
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
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    const lineCallArgs = fetchSpy.mock.calls.find(isReplyUrl)
    const firstMessage = getFirstMessage(parseCallJsonBody(lineCallArgs))
    expect(firstMessage.type).toBe("text")
    expect(firstMessage.text).toContain(longRaw)
  })

  it("retries with plain text and still charges once when LINE rejects the Flex Card payload", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    let replyAttempt = 0
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "辨識原文：\n500mg，飯後服用\n\n印尼文翻譯：\n500mg, sesudah makan\n\n中文摘要：\n500mg 飯後\n\n需要確認的地方：\n無"
                    }
                  ]
                }
              }
            ]
          })
        })
      }
      if (url.includes("message/reply")) {
        replyAttempt += 1
        return Promise.resolve(replyAttempt === 1 ? { ok: false, status: 400 } : { ok: true })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const { db, prepareCalls, bindCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-flex-400",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-flex-400" }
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
      { ...TEST_ENV, DB: db, ALERT_LINE_USER_ID: "U-dev" },
      ctx
    )
    await waitForBackgroundTasks()

    const replyCalls = fetchSpy.mock.calls.filter(isReplyUrl)
    expect(replyCalls).toHaveLength(2)
    expect(getFirstMessage(parseCallJsonBody(replyCalls[0])).type).toBe("flex")
    const fallbackMessage = getFirstMessage(parseCallJsonBody(replyCalls[1]))
    expect(fallbackMessage.type).toBe("text")
    expect(fallbackMessage.text).toContain("500mg，飯後服用")

    // Fallback 成功送達就不該發失敗推播告警，並照常扣量一次。
    const pushCalls = fetchSpy.mock.calls.filter(isPushUrl)
    expect(pushCalls).toHaveLength(0)

    const insertIndex = prepareCalls.findIndex((sql) =>
      sql.includes("INSERT OR IGNORE INTO usage_events")
    )
    expect(insertIndex).toBeGreaterThanOrEqual(0)
    expect(bindCalls[insertIndex]).toEqual([
      "U1:photo:photo-msg-flex-400",
      "U1",
      5,
      "photo",
      "gemini"
    ])
  })

  it("shows mismatch warning in the Flex Card and still charges when summary numbers mismatch raw text", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "辨識原文：\n每次 500mg，飯後服用\n\n印尼文翻譯：\n500mg sesudah makan\n\n中文摘要：\n每次 50mg\n\n需要確認的地方：\n無"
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
    const { db, prepareCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-mismatch-flex",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-mismatch-flex" }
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

    const lineCallArgs = fetchSpy.mock.calls.find(isReplyUrl)
    const firstMessage = getFirstMessage(parseCallJsonBody(lineCallArgs))
    expect(firstMessage.type).toBe("flex")
    expect(firstMessage.altText).toContain("⚠️ 數字需確認｜")
    const cardJson = JSON.stringify(firstMessage.contents)
    expect(cardJson).toContain("摘要中的數字與辨識原文不一致")
    expect(cardJson).not.toContain("每次 50mg")
    expect(prepareCalls.some((sql) => sql.includes("INSERT OR IGNORE INTO usage_events"))).toBe(
      true
    )
  })

  it("falls back to plain text and does not charge when required photo sections are missing", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "辨識原文：\n500mg" }] } }]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const { db, prepareCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-missing-flex",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-missing-flex" }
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

    const lineCallArgs = fetchSpy.mock.calls.find(isReplyUrl)
    const firstMessage = getFirstMessage(parseCallJsonBody(lineCallArgs))
    expect(firstMessage.type).toBe("text")
    expect(firstMessage.text).toContain("無法辨識這張照片")
    expect(prepareCalls.some((sql) => sql.includes("usage_events"))).toBe(false)
  })

  it("falls back to plain text <= 5000 chars and preserves URGENT_WARNING when photo output is oversized with a danger signal", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const longBody = `阿公突然暈倒且意識不清 ${"藥".repeat(5200)}`
    const modelText = [
      `辨識原文：\n${longBody}`,
      "印尼文翻譯：\nKakek pingsan tiba-tiba",
      "中文摘要：\n長篇病歷摘要",
      "需要確認的地方：\n無"
    ].join("\n\n")
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: modelText }] } }]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const { db } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-oversize-danger",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-oversize-danger" }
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

    const lineCallArgs = fetchSpy.mock.calls.find(isReplyUrl)
    const firstMessage = getFirstMessage(parseCallJsonBody(lineCallArgs))
    expect(firstMessage.type).toBe("text")
    const replyText = String(firstMessage.text ?? "")
    expect(replyText.length).toBeLessThanOrEqual(5000)
    expect(replyText).toContain(URGENT_WARNING)
  })

  it("falls back to plain text preserving preamble text before 辨識原文：", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const modelText = [
      "前置提醒：此藥袋字跡略淡，請與藥師確認",
      "辨識原文：\n血壓藥 5mg",
      "印尼文翻譯：\nObat tekanan darah 5mg",
      "中文摘要：\n血壓藥 5mg",
      "需要確認的地方：\n無"
    ].join("\n\n")
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: modelText }] } }]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const { db, prepareCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-preamble-flex",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-preamble-flex" }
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

    const lineCallArgs = fetchSpy.mock.calls.find(isReplyUrl)
    const firstMessage = getFirstMessage(parseCallJsonBody(lineCallArgs))
    expect(firstMessage.type).toBe("text")
    expect(firstMessage.text).toContain("前置提醒：此藥袋字跡略淡，請與藥師確認")
    expect(prepareCalls.some((sql) => sql.includes("INSERT OR IGNORE INTO usage_events"))).toBe(
      true
    )
  })

  it("appends the danger warning for photo messages whose recognized content contains a danger keyword", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "辨識原文：\n阿公在診間暈倒了" }] } }]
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
      { ...TEST_ENV, EMERGENCY_CONTACT: "0912-345-678" },
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toContain("這可能需要立即聯絡家人或醫療人員")
    expect(lineBody.messages[0].text).toContain("0912-345-678")
  })

  it("replies with a fallback message when photo content cannot be fetched", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({ ok: false, status: 404 })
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    const geminiCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("generativelanguage.googleapis.com")
    )
    expect(geminiCallArgs).toBeUndefined()

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toContain("無法處理這張照片")
  })

  it("falls back gracefully when Gemini fails to process a photo message", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 500 })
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toContain("無法辨識這張照片")
  })

  it("does not charge usage when Gemini fails to recognize a photo message", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 500 })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const { db, prepareCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-photo-no-charge",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-no-charge" }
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
      { ...TEST_ENV, DB: db },
      ctx
    )

    expect(response.status).toBe(200)
    await waitForBackgroundTasks()

    expect(prepareCalls.some((sql) => sql.includes("usage_events"))).toBe(false)
  })

  // Issue #37：文字／音訊都已有「成功後正確扣量」的正向斷言，照片路徑之前只驗過失敗不扣量，
  // 沒驗過成功時到底扣了多少、扣給誰——這裡補上對稱的正向斷言。
  it("bills a successful photo recognition at the photo unit rate for the resolved provider", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "辨識原文：\n每日三次，一次一顆\n\n印尼文翻譯：\n3 kali sehari, 1 tablet setiap kali\n\n中文摘要：\n一天吃三次藥，一次一顆\n\n需要確認的地方：\n無"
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
    const { db, prepareCalls, bindCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-photo-bill",
          source: { type: "user", userId: "U1" },
          message: { type: "image", id: "photo-msg-bill" }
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
      { ...TEST_ENV, DB: db },
      ctx
    )

    expect(response.status).toBe(200)
    await waitForBackgroundTasks()

    const insertIndex = prepareCalls.findIndex((sql) =>
      sql.includes("INSERT OR IGNORE INTO usage_events")
    )
    expect(insertIndex).toBeGreaterThanOrEqual(0)
    // bind 順序：idempotencyKey, tenantId, units, messageType, provider（見 src/db/ledger.ts）
    expect(bindCalls[insertIndex]).toEqual(["U1:photo:photo-msg-bill", "U1", 5, "photo", "gemini"])
  })

  it("does not leave an unhandled rejection when the photo reply call throws a network error", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "辨識原文：\n你好" }] } }]
          })
        })
      }
      return Promise.reject(new Error("network down"))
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await expect(waitForBackgroundTasks()).resolves.toBeDefined()
  })

  it("sends a LINE Push alert when photo event processing throws an unhandled exception", async () => {
    const photoBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "image/jpeg"]]),
          arrayBuffer: async () => photoBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "辨識原文：\n你好" }] } }]
          })
        })
      }
      if (url.includes("message/reply")) {
        return Promise.reject(new Error("network down"))
      }
      return Promise.resolve({ ok: true })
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
          message: { type: "image", id: "photo-msg-1" }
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
      { ...TEST_ENV, ALERT_LINE_USER_ID: "U-dev" },
      ctx
    )

    await waitForBackgroundTasks()

    const pushCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/push")
    )
    expect(pushCallArgs).toBeDefined()
    const pushBody = JSON.parse((pushCallArgs![1] as RequestInit).body as string)
    expect(pushBody.messages[0].text).toContain("照片訊息處理失敗")
  })

  describe("On-demand photo translation via BOT_KV", () => {
    it("stores the photo message ID and replies with a quick reply when BOT_KV is present", async () => {
      // 建立模擬的 KV 儲存庫
      const mockKVStore = new Map<string, string>()
      const mockKV = {
        get: async (key: string) => mockKVStore.get(key) ?? null,
        put: async (key: string, val: string) => {
          mockKVStore.set(key, val)
        },
        delete: async (key: string) => {
          mockKVStore.delete(key)
        }
      }

      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-token-photo-kv",
            source: { type: "user", userId: "U-kv-user" },
            message: { type: "image", id: "photo-msg-kv-1" }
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
        { ...TEST_ENV, BOT_KV: mockKV as any },
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)
      // 驗證是否已將照片訊息 ID 寫入 KV
      expect(mockKVStore.get("recent_image:U-kv-user")).toBe("photo-msg-kv-1")

      // 驗證是否回覆了 Quick Reply 按鈕訊息
      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      expect(lineCallArgs).toBeDefined()
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].text).toBe("。")
      expect(lineBody.messages[0].quickReply).toBeDefined()
      expect(lineBody.messages[0].quickReply.items[0].action.label).toBe("Baca Teks / 讀取文字")
      expect(lineBody.messages[0].quickReply.items[0].action.text).toBe("讀取最新圖片")
    })

    it("processes the stored photo when receiving the command '讀取最新圖片'", async () => {
      // 建立並預填資料的模擬 KV
      const mockKVStore = new Map<string, string>()
      mockKVStore.set("recent_image:U-kv-user", "photo-msg-kv-1")
      const mockKV = {
        get: async (key: string) => mockKVStore.get(key) ?? null,
        put: async (key: string, val: string) => {
          mockKVStore.set(key, val)
        },
        delete: async (key: string) => {
          mockKVStore.delete(key)
        }
      }

      const photoBytes = new Uint8Array([1, 2, 3])
      const fetchSpy = vi.fn().mockImplementation((url: string) => {
        if (url.includes("api-data.line.me")) {
          return Promise.resolve({
            ok: true,
            headers: new Map([["content-type", "image/jpeg"]]),
            arrayBuffer: async () => photoBytes.buffer
          })
        }
        if (url.includes("generativelanguage.googleapis.com")) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: "辨識原文：\n每日三次，一次一顆\n\n印尼文翻譯：\n3 kali sehari\n\n中文摘要：\n一天吃三次藥\n\n需要確認的地方：\n無"
                      }
                    ]
                  }
                }
              ]
            })
          })
        }
        return Promise.resolve({ ok: true })
      })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-token-cmd",
            source: { type: "user", userId: "U-kv-user" },
            message: { type: "text", text: "讀取最新圖片" }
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
        { ...TEST_ENV, BOT_KV: mockKV as any },
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)

      // 驗證是否正確抓取了該照片內容並呼叫 Gemini
      const contentCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("api-data.line.me/v2/bot/message/photo-msg-kv-1/content")
      )
      expect(contentCallArgs).toBeDefined()

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].type).toBe("flex")
      const cardJson = JSON.stringify(lineBody.messages[0].contents)
      expect(cardJson).toContain("每日三次，一次一顆")
      expect(cardJson).toContain("3 kali sehari")
    })

    it("processes the stored photo when receiving the Indonesian command 'baca gambar terbaru'", async () => {
      // 建立並預填資料的模擬 KV
      const mockKVStore = new Map<string, string>()
      mockKVStore.set("recent_image:U-kv-user", "photo-msg-kv-1")
      const mockKV = {
        get: async (key: string) => mockKVStore.get(key) ?? null,
        put: async (key: string, val: string) => {
          mockKVStore.set(key, val)
        },
        delete: async (key: string) => {
          mockKVStore.delete(key)
        }
      }

      const photoBytes = new Uint8Array([1, 2, 3])
      const fetchSpy = vi.fn().mockImplementation((url: string) => {
        if (url.includes("api-data.line.me")) {
          return Promise.resolve({
            ok: true,
            headers: new Map([["content-type", "image/jpeg"]]),
            arrayBuffer: async () => photoBytes.buffer
          })
        }
        if (url.includes("generativelanguage.googleapis.com")) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: "辨識原文：\n每日三次，一次一顆\n\n印尼文翻譯：\n3 kali sehari\n\n中文摘要：\n一天吃三次藥\n\n需要確認的地方：\n無"
                      }
                    ]
                  }
                }
              ]
            })
          })
        }
        return Promise.resolve({ ok: true })
      })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-token-cmd",
            source: { type: "user", userId: "U-kv-user" },
            message: { type: "text", text: "baca gambar terbaru" }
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
        { ...TEST_ENV, BOT_KV: mockKV as any },
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)

      // 驗證是否正確抓取了該照片內容並呼叫 Gemini
      const contentCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("api-data.line.me/v2/bot/message/photo-msg-kv-1/content")
      )
      expect(contentCallArgs).toBeDefined()

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].type).toBe("flex")
      const cardJson = JSON.stringify(lineBody.messages[0].contents)
      expect(cardJson).toContain("每日三次，一次一顆")
      expect(cardJson).toContain("3 kali sehari")
    })

    it("replies with a fallback message if command is sent but no image is stored", async () => {
      const mockKVStore = new Map<string, string>()
      const mockKV = {
        get: async (key: string) => mockKVStore.get(key) ?? null,
        put: async (key: string, val: string) => {
          mockKVStore.set(key, val)
        },
        delete: async (key: string) => {
          mockKVStore.delete(key)
        }
      }

      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-token-no-photo",
            source: { type: "user", userId: "U-kv-user" },
            message: { type: "text", text: "讀取最新圖片" }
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
        { ...TEST_ENV, BOT_KV: mockKV as any },
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].text).toBe(
        "Tidak dapat menemukan foto yang baru saja dikirim, silakan kirim foto kembali.\n找不到最近傳送的照片，請重新傳送照片。"
      )
    })

    it("replies with a fallback message if command is sent but BOT_KV is missing", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-token-no-kv",
            source: { type: "user", userId: "U-kv-user" },
            message: { type: "text", text: "讀取最新圖片" }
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
        TEST_ENV, // 無 BOT_KV 屬性
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].text).toBe(
        "Fungsi penyimpanan sementara sistem tidak diatur, tidak dapat membaca foto riwayat.\n系統未設定暫存功能，無法讀取歷史照片。"
      )
    })
  })
})
