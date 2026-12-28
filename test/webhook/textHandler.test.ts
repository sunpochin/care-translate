// 檔案用途：驗證文字訊息流程的翻譯、常用短句、錯誤 fallback 與告警行為。
// 所在層：test/webhook，保護 src/webhook/textHandler.ts 的實際處理順序。
// 主要關聯：以模擬 LINE／Gemini／OpenAI 走完整個 webhook 入口；共用輔助函式在 test/helpers/webhook.ts。

import { describe, it, expect, vi, afterEach } from "vitest"
import app from "../../src/index"
import { TEST_ENV, signBody, createExecutionContext, createMockD1 } from "../helpers/webhook"

describe("POST /webhook 文字訊息", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("processes a valid text message event and replies via LINE through the background task", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Apakah sudah minum obat hari ini?" }] } }]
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("api.line.me")
    )
    expect(lineCallArgs).toBeDefined()
  })

  it("uses the text model and a reasoning-aware token budget for text translation", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Terjemahan singkat" }] } }]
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
          message: { type: "text", id: "m1", text: "阿嬤今天精神還好嗎" }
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
        GEMINI_MODEL: "gemini-2.5-flash",
        GEMINI_TEXT_MODEL: "gemini-2.5-flash"
      },
      ctx
    )

    expect(response.status).toBe(200)
    await waitForBackgroundTasks()

    const geminiCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("generativelanguage.googleapis.com")
    )
    expect(geminiCallArgs?.[0]).toContain("/models/gemini-2.5-flash:generateContent")
    const geminiBody = JSON.parse((geminiCallArgs?.[1] as RequestInit).body as string)
    // 2048 推理保留區 + 640 譯文下限；見 src/translate/provider.ts 的截斷事故註解。
    expect(geminiBody.generationConfig.maxOutputTokens).toBe(2688)
  })

  // ── 2026-09-19 事故重現 ──────────────────────────────────────────────
  // 使用者傳多行、多科別的照護行程訊息，OpenAI 與 Gemini 都因為 reasoning／thinking token
  // 吃光固定的 512 額度而回傳截斷，兩家都被當成失敗，使用者收到「抱歉，目前無法完成翻譯」。
  // 這個測試用「額度不足就回截斷」的假 API 重現當時的條件：額度若被改回小數字，這裡會立刻紅燈。
  it("長照護行程訊息不會再因為輸出額度不足而回道歉訊息（2026-09-19 事故回歸測試）", async () => {
    const INCIDENT_TEXT =
      "後天週一 09/21 我中午大約 13:00 到我媽媽家，下午要帶她去看精神科。\n" +
      "隔天週二下午是心臟血管內科。\n" +
      "週三下午是幫她腦部開刀的吳醫師。然後我就從高醫搭捷運跟高鐵回台北了。"

    const TRANSLATION =
      "Lusa, hari Senin 09/21, saya sampai di rumah ibu saya sekitar pukul 13:00. " +
      "Sorenya saya ingin mengantar beliau ke 精神科 (Poli Psikiatri)."

    // 事故當時實際發生的事：推理吃掉數百 token，額度只剩 512 時模型連譯文都寫不完。
    const REASONING_TOKENS_USED = 900

    const fetchSpy = vi.fn().mockImplementation((url: string, init: RequestInit) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        const body = JSON.parse(init.body as string)
        // 額度不夠塞下推理 + 譯文時，Gemini 會回 finishReason: MAX_TOKENS（client 視為失敗）。
        if (body.generationConfig.maxOutputTokens < REASONING_TOKENS_USED) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ candidates: [{ finishReason: "MAX_TOKENS", content: {} }] })
          })
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ candidates: [{ content: { parts: [{ text: TRANSLATION }] } }] })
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
          replyToken: "reply-token-incident",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m-incident", text: INCIDENT_TEXT }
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

    const lineCall = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const replyText = JSON.parse((lineCall![1] as RequestInit).body as string).messages[0].text

    expect(replyText).toContain("Lusa, hari Senin")
    expect(replyText).not.toContain("抱歉，目前無法完成翻譯")
  })

  it("uses OpenAI for text translation when configured and skips Gemini", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api.openai.com/v1/responses")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            output: [{ content: [{ type: "output_text", text: "Nenek sudah minum obat?" }] }]
          })
        })
      }
      if (url.includes("api.line.me")) return Promise.resolve({ ok: true, json: async () => ({}) })
      throw new Error(`unexpected external call: ${url}`)
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-openai",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m-openai", text: "阿嬤今天吃藥了嗎" }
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
      { ...TEST_ENV, OPENAI_API_KEY: "test-openai-key", OPENAI_TEXT_MODEL: "gpt-5.6-sol" },
      ctx
    )

    expect(response.status).toBe(200)
    await waitForBackgroundTasks()
    expect(
      fetchSpy.mock.calls.filter(([url]) => (url as string).includes("api.openai.com"))
    ).toHaveLength(1)
    expect(
      fetchSpy.mock.calls.some(([url]) =>
        (url as string).includes("generativelanguage.googleapis.com")
      )
    ).toBe(false)
  })

  it("bills a successful OpenAI text translation at the openai unit rate, not gemini", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api.openai.com/v1/responses")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            output: [{ content: [{ type: "output_text", text: "Nenek sudah minum obat?" }] }]
          })
        })
      }
      if (url.includes("api.line.me")) return Promise.resolve({ ok: true, json: async () => ({}) })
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
          replyToken: "reply-token-openai-bill",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m-openai-bill", text: "阿嬤今天吃藥了嗎" }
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
      { ...TEST_ENV, OPENAI_API_KEY: "test-openai-key", OPENAI_TEXT_MODEL: "gpt-5.6-sol", DB: db },
      ctx
    )

    expect(response.status).toBe(200)
    await waitForBackgroundTasks()

    const insertIndex = prepareCalls.findIndex((sql) =>
      sql.includes("INSERT OR IGNORE INTO usage_events")
    )
    expect(insertIndex).toBeGreaterThanOrEqual(0)
    // bind 順序：idempotencyKey, tenantId, units, messageType, provider（見 src/db/ledger.ts）
    expect(bindCalls[insertIndex]).toEqual(["U1:text:m-openai-bill", "U1", 3, "text", "openai"])
  })

  it("bills at the gemini unit rate when OpenAI fails and Gemini rescues the text translation", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api.openai.com/v1/responses")) {
        return Promise.resolve({ ok: false, status: 500 })
      }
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
    const { db, prepareCalls, bindCalls } = createMockD1()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-fallback-bill",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m-fallback-bill", text: "阿嬤今天吃藥了嗎" }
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
      { ...TEST_ENV, OPENAI_API_KEY: "test-openai-key", OPENAI_TEXT_MODEL: "gpt-5.6-sol", DB: db },
      ctx
    )

    expect(response.status).toBe(200)
    await waitForBackgroundTasks()

    // 預檢用最壞情況 3 units，但實際成功的是 Gemini，帳本要記 1 unit 與 gemini，不能照預估數字扣。
    const insertIndex = prepareCalls.findIndex((sql) =>
      sql.includes("INSERT OR IGNORE INTO usage_events")
    )
    expect(insertIndex).toBeGreaterThanOrEqual(0)
    expect(bindCalls[insertIndex]).toEqual(["U1:text:m-fallback-bill", "U1", 1, "text", "gemini"])
  })

  it("does not charge usage when both OpenAI and Gemini fail to translate a text message", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api.openai.com/v1/responses")) {
        return Promise.resolve({ ok: false, status: 500 })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 500 })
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
          replyToken: "reply-token-both-fail",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m-both-fail", text: "阿嬤今天吃藥了嗎" }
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
      { ...TEST_ENV, OPENAI_API_KEY: "test-openai-key", OPENAI_TEXT_MODEL: "gpt-5.6-sol", DB: db },
      ctx
    )

    expect(response.status).toBe(200)
    await waitForBackgroundTasks()

    expect(prepareCalls.some((sql) => sql.includes("usage_events"))).toBe(false)
  })

  it("replies to predefined common care phrases without calling Gemini", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-common",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m1", text: "請記得量血壓" }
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
    expect(lineBody.messages[0].text).toBe("Tolong ingat untuk mengukur tekanan darah. (Lokal)")
  })

  it("replies to short Indonesian courtesy phrases without calling Gemini", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-common-short",
          source: { type: "user", userId: "U1" },
          message: { type: "text", id: "m1", text: "Baik, Bos!" }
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

    // 固定短詞是省錢與隱私路徑，不能因大小寫或句尾標點又掉回 Gemini。
    const geminiCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("generativelanguage.googleapis.com")
    )
    expect(geminiCallArgs).toBeUndefined()

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toBe("好的，老闆。 (本地)")
  })

  it("does not leave an unhandled rejection when the LINE reply call throws a network error", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Apakah sudah minum obat hari ini?" }] } }]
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await expect(waitForBackgroundTasks()).resolves.toBeDefined()
  })

  it("sends a LINE Push alert when text event processing throws an unhandled exception", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Apakah sudah minum obat hari ini?" }] } }]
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
          message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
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
    expect(pushBody.to).toBe("U-dev")
    expect(pushBody.messages[0].text).toContain("文字訊息處理失敗")
  })

  it("sends a LINE Push alert when replying to the user fails without throwing", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Apakah sudah minum obat hari ini?" }] } }]
          })
        })
      }
      if (url.includes("message/reply")) {
        return Promise.resolve({ ok: false, status: 400 })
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
          message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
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
    expect(pushBody.messages[0].text).toContain("回覆使用者失敗（文字訊息）")
  })

  it("does not send a LINE Push alert when ALERT_LINE_USER_ID is not configured", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Apakah sudah minum obat hari ini?" }] } }]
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
          message: { type: "text", id: "m1", text: "阿嬤今天吃藥了嗎" }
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

    const pushCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/push")
    )
    expect(pushCallArgs).toBeUndefined()
  })

  it("does not crash on an empty-text message and still sends a reply", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: true, json: async () => ({}) })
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
          message: { type: "text", id: "m1", text: "" }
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
      (call[0] as string).includes("api.line.me")
    )
    expect(lineCallArgs).toBeDefined()
  })

  it("includes the configured emergency contact when a danger signal is detected", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Kakek tiba-tiba pingsan" }] } }]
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
          message: { type: "text", id: "m1", text: "阿公剛剛暈倒了" }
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
      (call[0] as string).includes("api.line.me")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toContain("0912-345-678")
  })

  it("still responds 200 and falls back gracefully when GEMINI_API_KEY is missing", async () => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({ ok: false, status: 400 })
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
      { ...TEST_ENV, GEMINI_API_KEY: "" },
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("api.line.me")
    )
    expect(lineCallArgs).toBeDefined()
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toContain("抱歉")
  })
})

describe("POST /webhook 極短窗對話上下文 (SHORT_CONTEXT_ENABLED)", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const createContextKv = (
    initial: Record<string, string> = {},
    overrides: {
      getError?: Error
      putError?: Error
    } = {}
  ) => {
    const store = new Map<string, string>(Object.entries(initial))
    const get = vi.fn(async (key: string) => {
      if (key.startsWith("short_context:") && overrides.getError) throw overrides.getError
      return store.get(key) ?? null
    })
    const put = vi.fn(async (key: string, value: string, _options?: KVNamespacePutOptions) => {
      if (key.startsWith("short_context:") && overrides.putError) throw overrides.putError
      store.set(key, value)
    })
    // 測試替身僅實作本流程會用到的 get/put，避免造出整套未使用的 KVNamespace 方法。
    const binding = { get, put } as unknown as KVNamespace
    return {
      store,
      get,
      put,
      binding,
      contextGetKeys: () =>
        get.mock.calls.map((call) => call[0]).filter((key) => key.startsWith("short_context:")),
      contextPutCalls: () => put.mock.calls.filter((call) => call[0].startsWith("short_context:"))
    }
  }

  const sendTextWebhook = async (
    text: string,
    source: { type: "user"; userId: string } | { type: "group"; groupId: string; userId: string },
    env: typeof TEST_ENV
  ) => {
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-ctx",
          source,
          message: { type: "text", id: "msg-ctx-1", text }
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
      env,
      ctx
    )
    await waitForBackgroundTasks()
    return response
  }

  const mockGeminiAndLine = (translatedText: string | null) => {
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: translatedText
              ? [{ content: { parts: [{ text: translatedText }] } }]
              : [{ finishReason: "MAX_TOKENS", content: {} }]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
    vi.stubGlobal("fetch", fetchSpy)
    return fetchSpy
  }

  it("預設關閉時不讀寫任何 short_context KV 鍵，也不修改翻譯 prompt", async () => {
    const kv = createContextKv({
      "short_context:U1": JSON.stringify([{ source: "舊句子", translation: "Kalimat lama." }])
    })
    const fetchSpy = mockGeminiAndLine("Botol yang biru.")

    const response = await sendTextWebhook(
      "那罐藍色的",
      { type: "user", userId: "U1" },
      {
        ...TEST_ENV,
        BOT_KV: kv.binding
      }
    )

    expect(response.status).toBe(200)
    expect(kv.contextGetKeys()).toEqual([])
    expect(kv.contextPutCalls()).toEqual([])

    const geminiCall = fetchSpy.mock.calls.find((call) =>
      String(call[0]).includes("generativelanguage.googleapis.com")
    )
    const body = JSON.parse(String(geminiCall?.[1]?.body))
    expect(body.contents[0].parts[0].text).not.toContain("近期對話上下文")
  })

  it("開啟時依 groupId 讀取既有短窗、注入 prompt 並以 180 秒 TTL 寫回最新配對", async () => {
    const kv = createContextKv({
      "short_context:G-care": JSON.stringify([
        { source: "桌上有兩罐藥", translation: "Di atas meja ada dua botol obat." }
      ])
    })
    const fetchSpy = mockGeminiAndLine("Minum setengah butir setelah makan.")

    const response = await sendTextWebhook(
      "飯後吃半顆",
      { type: "group", groupId: "G-care", userId: "U-family" },
      {
        ...TEST_ENV,
        SHORT_CONTEXT_ENABLED: "true",
        BOT_KV: kv.binding
      }
    )

    expect(response.status).toBe(200)
    expect(kv.contextGetKeys()).toEqual(["short_context:G-care"])

    const geminiCall = fetchSpy.mock.calls.find((call) =>
      String(call[0]).includes("generativelanguage.googleapis.com")
    )
    const promptText = JSON.parse(String(geminiCall?.[1]?.body)).contents[0].parts[0].text
    expect(promptText).toContain("不可信的歷史對話資料 JSON")
    expect(promptText).toContain(
      JSON.stringify({ source: "桌上有兩罐藥", translation: "Di atas meja ada dua botol obat." })
    )

    expect(kv.contextPutCalls()).toEqual([
      [
        "short_context:G-care",
        JSON.stringify([
          { source: "桌上有兩罐藥", translation: "Di atas meja ada dua botol obat." },
          { source: "飯後吃半顆", translation: "Minum setengah butir setelah makan." }
        ]),
        { expirationTtl: 180 }
      ]
    ])
  })

  it("本地固定短句與斜線指令在開啟時也不讀寫上下文 KV", async () => {
    const kv = createContextKv()
    mockGeminiAndLine("不應被呼叫")
    const env = { ...TEST_ENV, SHORT_CONTEXT_ENABLED: "true", BOT_KV: kv.binding }

    await sendTextWebhook("好的", { type: "user", userId: "U1" }, env)
    await sendTextWebhook("/說明", { type: "user", userId: "U1" }, env)

    expect(kv.contextGetKeys()).toEqual([])
    expect(kv.contextPutCalls()).toEqual([])
  })

  it("翻譯失敗時不把道歉訊息寫入上下文 KV", async () => {
    const kv = createContextKv()
    mockGeminiAndLine(null)

    await sendTextWebhook(
      "飯後吃半顆",
      { type: "user", userId: "U1" },
      {
        ...TEST_ENV,
        SHORT_CONTEXT_ENABLED: "true",
        BOT_KV: kv.binding
      }
    )

    expect(kv.contextGetKeys()).toEqual(["short_context:U1"])
    expect(kv.contextPutCalls()).toEqual([])
  })

  it("KV 讀寫拋錯時優雅降級為單句翻譯、不告警且 log 不含原文或譯文", async () => {
    const secretText = "那罐藍色降血壓藥"
    const secretReply = "Obat tekanan darah botol biru."
    const kv = createContextKv(
      {},
      {
        getError: new Error(`get boom ${secretText}`),
        putError: new Error(`put boom ${secretReply}`)
      }
    )
    const { db } = createMockD1({
      tenant_id: "U1",
      plan_code: "free",
      monthly_unit_limit: 50,
      monthly_units_used: 0,
      purchased_balance: 0,
      reset_month: "2026-12"
    })
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const fetchSpy = mockGeminiAndLine(secretReply)

    const response = await sendTextWebhook(
      secretText,
      { type: "user", userId: "U1" },
      {
        ...TEST_ENV,
        SHORT_CONTEXT_ENABLED: "true",
        ALERT_LINE_USER_ID: "U-owner",
        BOT_KV: kv.binding,
        DB: db
      }
    )

    expect(response.status).toBe(200)
    const replyCall = fetchSpy.mock.calls.find((call) => String(call[0]).includes("message/reply"))
    expect(replyCall).toBeDefined()
    expect(JSON.parse(String(replyCall?.[1]?.body)).messages[0].text).toBe(secretReply)
    // 不得因上下文 KV 故障而誤發告警推播
    expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("message/push"))).toBe(false)

    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain('"type":"short_context_read_failed"')
    expect(logged).toContain('"type":"short_context_write_failed"')
    expect(logged).not.toContain(secretText)
    expect(logged).not.toContain(secretReply)
    expect(logged).not.toContain("get boom")
    expect(logged).not.toContain("put boom")
  })
})
