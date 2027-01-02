// 檔案用途：驗證系統指令攔截（/用量、/常用語、/加值、/訂閱、/說明）會直接回覆卡片且不呼叫翻譯模型。
// 所在層：test/webhook，保護 src/webhook/textCommands.ts 的攔截順序與回覆內容。
// 主要關聯：以模擬 LINE 與 Gemini 走完整個 webhook 入口；共用輔助函式在 test/helpers/webhook.ts。

import { describe, it, expect, vi, afterEach } from "vitest"
import app from "../../src/index"
import { TEST_ENV, signBody, createExecutionContext } from "../helpers/webhook"
import { verifyCheckoutLink } from "../../src/payment/checkoutLink"

describe("POST /webhook 系統指令", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe("System Command Flex Messages", () => {
    it("當輸入 /用量 時應回傳 Flex Message 且不呼叫 Gemini API", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-usage-token",
            source: { type: "user", userId: "U-usage-user" },
            message: { type: "text", text: "/用量" }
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
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      expect(lineCallArgs).toBeDefined()
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].type).toBe("flex")
      expect(lineBody.messages[0].altText).toContain("本月已使用")
    })

    it("當輸入 /訂閱 時應回傳訂閱比較 Flex Message 且不呼叫 Gemini API", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-sub-token",
            source: { type: "user", userId: "U-sub-user" },
            message: { type: "text", text: "/訂閱" }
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
        // 這則驗的是付費入口開啟時的原有行為，旗標必須明確打開（Issue #89 的 fail-closed 預設是關）。
        { ...TEST_ENV, PAYMENTS_ENABLED: "true" },
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      expect(lineCallArgs).toBeDefined()
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].type).toBe("flex")
      expect(lineBody.messages[0].altText).toContain("訂閱方案比較")
    })

    it("當輸入 /加值 時應回傳列出用量包目錄的 Flex Message 且不呼叫 Gemini API", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const productsRows = [
        { id: "pack_100", name: "小包 Paket Kecil", amount: 10, units: 100 },
        { id: "pack_500", name: "標準包 Paket Standar", amount: 30, units: 500 },
        { id: "pack_1000", name: "大包 Paket Besar", amount: 50, units: 1000 }
      ]
      const mockDb = {
        prepare: vi.fn(() => ({
          all: vi.fn().mockResolvedValue({ results: productsRows })
        }))
      } as unknown as D1Database

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-topup-token",
            source: { type: "user", userId: "U-topup-user" },
            message: { type: "text", text: "/加值" }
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
          DB: mockDb,
          PAYMENTS_ENABLED: "true",
          PUBLIC_APP_ORIGIN: "https://care-translate.example.workers.dev",
          CHECKOUT_LINK_SECRET: "test-checkout-link-secret-32-bytes!!"
        },
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      expect(lineCallArgs).toBeDefined()
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].type).toBe("flex")
      const flexJson = JSON.stringify(lineBody.messages[0].contents)
      expect(flexJson).toContain("NT$10 ・ 100 units")
      expect(flexJson).toContain("tenantId=U-topup-user")
      const urlMatch = flexJson.match(/https:\/\/[^"]+\/payment\/checkout\?[^"]+/)
      expect(urlMatch).not.toBeNull()
      const parsed = new URL(urlMatch![0])
      expect(
        await verifyCheckoutLink(
          {
            tenantId: parsed.searchParams.get("tenantId"),
            exp: parsed.searchParams.get("exp"),
            sig: parsed.searchParams.get("sig")
          },
          "test-checkout-link-secret-32-bytes!!"
        )
      ).toBe("valid")
    })

    // Issue #50：/線上付款、/pay、bayar 曾經硬編「NT$ 50 / 月」訂閱制文案，跟 PAYG 預付包方向衝突，
    // 且完全沒有測試覆蓋。現在它們沿用 /加值 同一段邏輯，金額與商品敘述只有伺服器端目錄一個真相來源。
    it.each(["/線上付款", "/pay", "bayar"])(
      "當輸入 %s 時應回傳與 /加值 相同的用量包目錄 Flex Message，不再宣稱訂閱制",
      async (command) => {
        const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
        vi.stubGlobal("fetch", fetchSpy)
        const { ctx, waitForBackgroundTasks } = createExecutionContext()

        const productsRows = [{ id: "pack_100", name: "小包 Paket Kecil", amount: 10, units: 100 }]
        const mockDb = {
          prepare: vi.fn(() => ({
            all: vi.fn().mockResolvedValue({ results: productsRows })
          }))
        } as unknown as D1Database

        const rawBody = JSON.stringify({
          destination: "x",
          events: [
            {
              type: "message",
              replyToken: "reply-pay-token",
              source: { type: "user", userId: "U-pay-user" },
              message: { type: "text", text: command }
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
            DB: mockDb,
            PAYMENTS_ENABLED: "true",
            PUBLIC_APP_ORIGIN: "https://care-translate.example.workers.dev",
            CHECKOUT_LINK_SECRET: "test-checkout-link-secret-32-bytes!!"
          },
          ctx
        )
        await waitForBackgroundTasks()

        expect(response.status).toBe(200)

        const lineCallArgs = fetchSpy.mock.calls.find((call) =>
          (call[0] as string).includes("message/reply")
        )
        expect(lineCallArgs).toBeDefined()
        const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
        expect(lineBody.messages[0].type).toBe("flex")
        const flexJson = JSON.stringify(lineBody.messages[0].contents)
        expect(flexJson).toContain("NT$10 ・ 100 units")
        expect(flexJson).toContain("tenantId=U-pay-user")
        expect(flexJson).not.toContain("NT$ 50")
        expect(flexJson).not.toContain("專業版")
        // Codex review：altText 是唯一保證中印雙語並存的欄位（Flex bubble 內文的雙語與否交給 flexMessage 測試）。
        expect(lineBody.messages[0].altText).toContain("加值用量")
        expect(lineBody.messages[0].altText).toContain("Isi ulang kuota")
      }
    )

    // Issue #50：checkout base URL 必須由環境設定提供，staging 與 production 才不會共用同一個付款頁。
    it("PUBLIC_APP_ORIGIN 設定時，加值連結要用該網域而不是正式站的退回值", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const mockDb = {
        prepare: vi.fn(() => ({
          all: vi.fn().mockResolvedValue({ results: [] })
        }))
      } as unknown as D1Database

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-staging-token",
            source: { type: "user", userId: "U-staging-user" },
            message: { type: "text", text: "/加值" }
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
          DB: mockDb,
          PAYMENTS_ENABLED: "true",
          CHECKOUT_LINK_SECRET: "test-checkout-link-secret-32-bytes!!",
          PUBLIC_APP_ORIGIN: "https://indo-tw-translate-bot-staging.example.workers.dev"
        },
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      const flexJson = JSON.stringify(lineBody.messages[0].contents)
      expect(flexJson).toContain(
        "https://indo-tw-translate-bot-staging.example.workers.dev/payment/checkout"
      )
      expect(flexJson).not.toContain("https://indo-tw-translate-bot.example.workers.dev")
    })

    it("PAYMENTS_ENABLED 開啟但缺少 CHECKOUT_LINK_SECRET 時，回雙語暫停訊息並告警管理者（fail-closed）", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-missing-secret",
            source: { type: "user", userId: "U-user" },
            message: { type: "text", text: "/加值" }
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
        { ...TEST_ENV, PAYMENTS_ENABLED: "true", ALERT_LINE_USER_ID: "U-admin" },
        ctx
      )
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)
      const replyCall = fetchSpy.mock.calls.find((c) => String(c[0]).includes("message/reply"))
      const replyBody = JSON.parse(String((replyCall![1] as RequestInit).body))
      expect(replyBody.messages[0].type).toBe("text")
      expect(replyBody.messages[0].text).toContain("加值功能目前暫時無法使用")
      expect(replyBody.messages[0].text).not.toContain("/payment/checkout")

      const pushCall = fetchSpy.mock.calls.find((c) => String(c[0]).includes("message/push"))
      expect(pushCall).toBeDefined()
      expect(String((pushCall![1] as RequestInit).body)).toContain("CHECKOUT_LINK_SECRET")
    })

    it("當輸入 /說明 時應回傳說明提示 Flex Message", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const rawBody = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-help-token",
            source: { type: "user", userId: "U-help-user" },
            message: { type: "text", text: "/說明" }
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
      await waitForBackgroundTasks()

      expect(response.status).toBe(200)

      const lineCallArgs = fetchSpy.mock.calls.find((call) =>
        (call[0] as string).includes("message/reply")
      )
      expect(lineCallArgs).toBeDefined()
      const lineBody = JSON.parse((lineCallArgs![1] as RequestInit).body as string)
      expect(lineBody.messages[0].type).toBe("flex")
      expect(lineBody.messages[0].altText).toContain("系統指令說明")
    })

    it.each(["/常用語", "/kalimat", "kalimat"])(
      "當輸入 %s 時應回傳 4 頁 Carousel 常用短句選單且不呼叫模型或查詢 D1",
      async (commandText) => {
        const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
        vi.stubGlobal("fetch", fetchSpy)
        const prepareSpy = vi.fn()
        const mockDb = { prepare: prepareSpy } as unknown as D1Database
        const { ctx, waitForBackgroundTasks } = createExecutionContext()

        const rawBody = JSON.stringify({
          destination: "x",
          events: [
            {
              type: "message",
              replyToken: "reply-phrases-token",
              source: { type: "user", userId: "U-phrases-user" },
              message: { type: "text", text: commandText }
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
          { ...TEST_ENV, DB: mockDb },
          ctx
        )
        await waitForBackgroundTasks()

        expect(response.status).toBe(200)
        expect(prepareSpy).not.toHaveBeenCalled()
        expect(fetchSpy).toHaveBeenCalledTimes(1)

        const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
        expect(url).toContain("message/reply")
        const lineBody = JSON.parse(String(init.body))
        expect(lineBody.messages[0].type).toBe("flex")
        expect(lineBody.messages[0].contents.type).toBe("carousel")
        expect(lineBody.messages[0].contents.contents).toHaveLength(4)
      }
    )

    it("點擊 /常用語 卡片按鈕送出的短句應命中本地翻譯而不呼叫 Gemini／OpenAI", async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchSpy)
      const { ctx, waitForBackgroundTasks } = createExecutionContext()

      const menuRaw = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-menu",
            source: { type: "user", userId: "U-phrases-user" },
            message: { type: "text", text: "/常用語" }
          }
        ]
      })
      await app.request(
        "/webhook",
        {
          method: "POST",
          headers: {
            "x-line-signature": await signBody(menuRaw),
            "Content-Type": "application/json"
          },
          body: menuRaw
        },
        TEST_ENV,
        ctx
      )
      await waitForBackgroundTasks()

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const menuBody = JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body))
      const firstButtonText = menuBody.messages[0].contents.contents[0].body.contents.find(
        (node: { type: string }) => node.type === "button"
      ).action.text as string

      fetchSpy.mockClear()

      const tapRaw = JSON.stringify({
        destination: "x",
        events: [
          {
            type: "message",
            replyToken: "reply-tap",
            source: { type: "user", userId: "U-phrases-user" },
            message: { type: "text", id: "m-tap", text: firstButtonText }
          }
        ]
      })
      const tapResponse = await app.request(
        "/webhook",
        {
          method: "POST",
          headers: {
            "x-line-signature": await signBody(tapRaw),
            "Content-Type": "application/json"
          },
          body: tapRaw
        },
        TEST_ENV,
        ctx
      )
      await waitForBackgroundTasks()

      expect(tapResponse.status).toBe(200)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const [tapUrl, tapInit] = fetchSpy.mock.calls[0] as [string, RequestInit]
      expect(tapUrl).toContain("message/reply")
      const tapReply = JSON.parse(String(tapInit.body)).messages[0].text as string
      expect(tapReply).toMatch(/ \((Lokal|本地)\)$/)
    })
  })
})
