// 檔案用途：驗證推廣期（PAYMENTS_ENABLED 未設定）時，/加值、/訂閱、/線上付款 只開價目（或退回推廣期文案），且不產生任何付款連結。
// 所在層：test/webhook，與 test/webhook/textCommands.test.ts 互補：那一檔把旗標打開驗原有的卡片行為。
// 主要關聯：src/webhook/textCommands.ts 的旗標分支與 src/webhook/messages.ts 的 PROMO_PAYMENTS_DISABLED_MESSAGE。

import { describe, it, expect, vi, afterEach } from "vitest"
import app from "../../src/index"
import { TEST_ENV, signBody, createExecutionContext } from "../helpers/webhook"
import type { Env } from "../../src/config/env"

afterEach(() => {
  vi.unstubAllGlobals()
})

// 送一則文字訊息進 webhook，回傳 LINE reply API 收到的第一則訊息。
const replyFor = async (text: string, env: Env = TEST_ENV) => {
  const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
  vi.stubGlobal("fetch", fetchSpy)
  const { ctx, waitForBackgroundTasks } = createExecutionContext()

  const rawBody = JSON.stringify({
    destination: "x",
    events: [
      {
        type: "message",
        replyToken: `reply-${text}-token`,
        source: { type: "user", userId: "U-promo-user" },
        message: { type: "text", text }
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
  expect(response.status).toBe(200)

  const call = fetchSpy.mock.calls.find((c) => (c[0] as string).includes("message/reply"))
  expect(call).toBeDefined()
  return {
    message: JSON.parse((call![1] as RequestInit).body as string).messages[0],
    fetchSpy
  }
}

// TEST_ENV 沒有 PAYMENTS_ENABLED，正好就是推廣期的真實設定狀態（fail-closed）。
describe("推廣期系統指令（PAYMENTS_ENABLED 未設定）", () => {
  const PROMO_COMMANDS = [
    "/加值",
    "/topup",
    "isi ulang",
    "/訂閱",
    "/subscribe",
    "langganan",
    "/線上付款",
    "/pay",
    "bayar"
  ]

  for (const command of PROMO_COMMANDS) {
    it(`${command} 沒有商品目錄（沒有 D1）時退回推廣期純文字說明，不組任何付款連結`, async () => {
      const { message } = await replyFor(command)

      // 沒有任何價格可列時，一張空的價目卡沒有資訊量，改回純文字說明。
      expect(message.type).toBe("text")
      expect(message.text).toContain("推廣期")
      expect(message.text).toContain("Masa promosi")
      // 中印雙語齊全，且明確說明結束後會調回 100 units——限時講在前面，之後降額才不是收回承諾。
      expect(message.text).toContain("300 units")
      expect(message.text).toContain("300 unit per bulan")
      expect(message.text).toContain("100 units")
      // 任何指向付款頁的連結都不得出現。
      expect(message.text).not.toContain("/payment/checkout")
      expect(message.text).not.toContain("http")
    })
  }

  // 只開價目：藍新審核通過前，使用者可以先看到之後的價格，但卡片上不能有任何付款入口。
  const PRODUCT_ROWS = [
    { id: "pack_100", name: "小包 Paket Kecil", amount: 10, units: 100 },
    { id: "pack_500", name: "標準包 Paket Standar", amount: 30, units: 500 },
    { id: "pack_1000", name: "大包 Paket Besar", amount: 50, units: 1000 }
  ]
  const productDb = () => {
    const sqls: string[] = []
    const prepare = vi.fn((sql: string) => {
      sqls.push(sql)
      return {
        bind: () => ({ all: async () => ({ results: PRODUCT_ROWS }) }),
        all: async () => ({ results: PRODUCT_ROWS })
      }
    })
    return { db: { prepare } as unknown as D1Database, sqls }
  }

  for (const command of PROMO_COMMANDS) {
    it(`${command} 有商品目錄時回價目卡，沒有付款按鈕也沒有 checkout 連結`, async () => {
      const { db, sqls } = productDb()
      const { message } = await replyFor(command, { ...TEST_ENV, DB: db })

      expect(message.type).toBe("flex")
      const json = JSON.stringify(message)
      expect(json).toContain("NT$10 ・ 100 units")
      expect(json).toContain("NT$50 ・ 1000 units")
      // 雙語說明推廣期免費、付款即將開放。
      expect(json).toContain("推廣期免費使用中")
      expect(json).toContain("Masa promosi gratis")
      expect(json).toContain("付款功能即將開放")
      expect(json).toContain("Pembayaran akan segera dibuka")
      // 任何付款入口都不得出現：沒有 uri 按鈕、沒有 checkout 網址。
      expect(json).not.toContain("/payment/checkout")
      expect(json).not.toContain('"uri"')
      expect(json).not.toContain("http")
      // 只讀目錄，不建立任何訂單或租戶資料。
      expect(sqls.every((sql) => /^\s*SELECT/i.test(sql))).toBe(true)
    })
  }

  it("商品目錄讀取失敗時退回推廣期純文字，不讓指令沒有回應", async () => {
    const prepare = vi.fn(() => ({
      all: async () => {
        throw new Error("D1 unavailable")
      }
    }))
    const { message } = await replyFor("/加值", {
      ...TEST_ENV,
      DB: { prepare } as unknown as D1Database
    })

    expect(message.type).toBe("text")
    expect(message.text).toContain("推廣期")
    expect(message.text).not.toContain("http")
  })

  // docs/product/payg-pricing-mvp.md 明文要求 /用量、/說明 等系統指令不被鎖死；
  // 關閉付費入口不得把這兩個查詢一起關掉。
  it("/用量 與 /說明 在推廣期仍正常回覆卡片", async () => {
    const usage = await replyFor("/用量")
    expect(usage.message.type).toBe("flex")
    expect(usage.message.altText).toContain("本月已使用")

    const help = await replyFor("/說明")
    expect(help.message.type).toBe("flex")
    expect(help.message.altText).toContain("系統指令說明")
  })
})
