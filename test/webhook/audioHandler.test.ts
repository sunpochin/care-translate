// 檔案用途：驗證語音訊息流程的長度上限、逐字稿、二段翻譯、fallback 與扣量條件。
// 所在層：test/webhook，保護 src/webhook/audioHandler.ts 的實際處理順序。
// 主要關聯：以模擬 LINE Content API 與 Gemini 走完整個 webhook 入口；共用輔助函式在 test/helpers/webhook.ts。

import { describe, it, expect, vi, afterEach } from "vitest"
import app from "../../src/index"
import { TEST_ENV, signBody, createExecutionContext, createMockD1 } from "../helpers/webhook"

describe("POST /webhook 語音訊息", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // 語音測試不使用真實音檔也不打真實 Gemini API：音檔內容是無意義的假位元組，
  // Gemini 的兩次呼叫（含音檔的轉錄呼叫、純文字的翻譯呼叫）都在這裡 mock 掉，
  // 靠「請求 body 是否含 inline_data」區分是哪一次呼叫。真實音檔對真實 API 的
  // 行為驗證屬於手動流程，音檔與說明見 scripts/fixtures/audio/README.md。
  const mockAudioTwoStepFlow = (transcript: string, translation: string) => {
    const audioBytes = new Uint8Array([1, 2, 3])
    return vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "audio/x-m4a"]]),
          arrayBuffer: async () => audioBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        const body = JSON.parse((init?.body as string) ?? "{}")
        const hasAudio = body.contents?.[0]?.parts?.some((part: unknown) =>
          Boolean((part as { inline_data?: unknown }).inline_data)
        )
        const text = hasAudio ? transcript : translation
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text }] } }]
          })
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })
  }

  it("transcribes an audio message to Traditional Chinese text and translates it to Indonesian", async () => {
    const transcript = "阿嬤今天吃藥了嗎"
    const translation = "Apakah nenek sudah minum obat hari ini?"
    const fetchSpy = mockAudioTwoStepFlow(transcript, translation)
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U1" },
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    const contentCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("api-data.line.me/v2/bot/message/audio-msg-1/content")
    )
    expect(contentCallArgs).toBeDefined()

    const geminiCallArgs = fetchSpy.mock.calls.filter((call) =>
      (call[0] as string).includes("generativelanguage.googleapis.com")
    )
    expect(geminiCallArgs).toHaveLength(2)
    const transcriptionCallBody = JSON.parse((geminiCallArgs[0]![1] as RequestInit).body as string)
    expect(transcriptionCallBody.contents[0].parts[1].inline_data.mime_type).toBe("audio/aac")
    // 2048 推理保留區 + 1536 逐字稿空間；見 src/translate/provider.ts 的截斷事故註解。
    expect(transcriptionCallBody.generationConfig.maxOutputTokens).toBe(3584)

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toBe(
      `中文逐字稿：\n${transcript}\n\n印尼文翻譯：\n${translation}`
    )
  })

  it("rejects audio longer than 60 seconds before fetching content or calling Gemini", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-long-audio",
          source: { type: "user", userId: "U1" },
          message: { type: "audio", id: "audio-msg-1", duration: 61000 }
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

    expect(
      fetchSpy.mock.calls.find((call) => (call[0] as string).includes("api-data.line.me"))
    ).toBeUndefined()
    expect(
      fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("generativelanguage.googleapis.com")
      )
    ).toBeUndefined()

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toContain("60 秒以內")
  })

  it("transcribes an Indonesian audio message and translates it to Traditional Chinese", async () => {
    const transcript = "Apakah nenek sudah minum obat hari ini?"
    const translation = "阿嬤今天吃藥了嗎"
    const fetchSpy = mockAudioTwoStepFlow(transcript, translation)
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U1" },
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toBe(
      `印尼文逐字稿：\n${transcript}\n\n中文翻譯：\n${translation}`
    )
  })

  it("uses local common phrases for the audio translation step when the transcript is a short fixed phrase", async () => {
    const transcript = "Terimakasih!"
    const fetchSpy = mockAudioTwoStepFlow(transcript, "should not call translation Gemini")
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-audio-common",
          source: { type: "user", userId: "U1" },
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)
    await waitForBackgroundTasks()

    const geminiCallArgs = fetchSpy.mock.calls.filter((call) =>
      (call[0] as string).includes("generativelanguage.googleapis.com")
    )
    expect(geminiCallArgs).toHaveLength(1)

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toBe(
      `印尼文逐字稿：\n${transcript}\n\n中文翻譯：\n謝謝你。 (本地)`
    )
  })

  it("replies with a not-recognizable fallback when Gemini's transcript is empty or unusable garbage (regression: MAX_TOKENS repeat loop with no real language content)", async () => {
    const fetchSpy = mockAudioTwoStepFlow("00:01 00:01 00:01 00:02 00:02", "should not be called")
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U1" },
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    const geminiCallArgs = fetchSpy.mock.calls.filter((call) =>
      (call[0] as string).includes("generativelanguage.googleapis.com")
    )
    expect(geminiCallArgs).toHaveLength(1)

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    // 系統錯誤/提示訊息已改為中印雙語以利看護理解，故斷言需要匹配雙語版本的訊息。
    expect(lineBody.messages[0].text).toBe(
      "Maaf, tidak dapat mengenali isi pesan suara ini. Silakan coba lagi, atau kirim pesan teks.\n抱歉，無法辨識這段語音內容，請再說一次，或改用文字傳送。"
    )
  })

  it("appends the danger warning for audio messages whose transcript contains a danger keyword", async () => {
    const fetchSpy = mockAudioTwoStepFlow("阿公剛剛暈倒了", "Kakek baru saja pingsan")
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-1",
          source: { type: "user", userId: "U1" },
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

  it("replies with a fallback message when audio content cannot be fetched", async () => {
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
    expect(lineBody.messages[0].text).toContain("無法處理語音訊息")
  })

  it("falls back gracefully when Gemini fails to transcribe an audio message", async () => {
    const audioBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "audio/x-m4a"]]),
          arrayBuffer: async () => audioBytes.buffer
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await waitForBackgroundTasks()

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toContain("抱歉")
  })

  it("does not charge usage when the transcript succeeds but the translation call fails", async () => {
    const audioBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "audio/x-m4a"]]),
          arrayBuffer: async () => audioBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        const body = JSON.parse((init?.body as string) ?? "{}")
        const hasAudio = body.contents?.[0]?.parts?.some((part: unknown) =>
          Boolean((part as { inline_data?: unknown }).inline_data)
        )
        if (hasAudio) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              candidates: [{ content: { parts: [{ text: "阿嬤今天吃藥了嗎" }] } }]
            })
          })
        }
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
          replyToken: "reply-token-audio-translate-fail",
          source: { type: "user", userId: "U1" },
          message: { type: "audio", id: "audio-msg-translate-fail" }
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

    const lineCallArgs = fetchSpy.mock.calls.find((call) =>
      (call[0] as string).includes("message/reply")
    )
    const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
    expect(lineBody.messages[0].text).toContain("無法翻譯")
    expect(prepareCalls.some((sql) => sql.includes("usage_events"))).toBe(false)
  })

  it("does not leave an unhandled rejection when the audio reply call throws a network error", async () => {
    const audioBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "audio/x-m4a"]]),
          arrayBuffer: async () => audioBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "你好" }] } }]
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
      TEST_ENV,
      ctx
    )

    expect(response.status).toBe(200)

    await expect(waitForBackgroundTasks()).resolves.toBeDefined()
  })

  it("sends a LINE Push alert when audio event processing throws an unhandled exception", async () => {
    const audioBytes = new Uint8Array([1, 2, 3])
    const fetchSpy = vi.fn().mockImplementation((url: string) => {
      if (url.includes("api-data.line.me")) {
        return Promise.resolve({
          ok: true,
          headers: new Map([["content-type", "audio/x-m4a"]]),
          arrayBuffer: async () => audioBytes.buffer
        })
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "你好" }] } }]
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
          message: { type: "audio", id: "audio-msg-1" }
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
    expect(pushBody.messages[0].text).toContain("語音訊息處理失敗")
  })

  it("passes through numeric-only transcripts (such as 500 or 2 x 1) without calling translation or charging quota", async () => {
    for (const numericTranscript of ["500", "2 x 1"]) {
      const fetchSpy = mockAudioTwoStepFlow(numericTranscript, "SHOULD_NOT_TRANSLATE")
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()
      const { db, prepareCalls } = createMockD1()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-token-numeric",
            source: { type: "user", userId: "U1" },
            message: { type: "audio", id: "audio-msg-numeric" }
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

      const geminiCalls = fetchSpy.mock.calls.filter((call) =>
        (call[0] as string).includes("generativelanguage.googleapis.com")
      )
      // 只打一次逐字稿呼叫，不應再打第二次文字翻譯
      expect(geminiCalls).toHaveLength(1)

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].text).toContain("語音內容只有數字")
      expect(lineBody.messages[0].text).toContain(numericTranscript)
      expect(prepareCalls.some((sql) => sql.includes("usage_events"))).toBe(false)

      vi.unstubAllGlobals()
    }
  })

  it("still treats timestamp loops like 00:01 00:01 as unrecognizable audio", async () => {
    const fetchSpy = mockAudioTwoStepFlow("00:01 00:01", "SHOULD_NOT_TRANSLATE")
    vi.stubGlobal("fetch", fetchSpy)
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "reply-token-loop",
          source: { type: "user", userId: "U1" },
          message: { type: "audio", id: "audio-msg-loop" }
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
    expect(lineBody.messages[0].text).toContain("無法辨識這段語音內容")
  })
})
