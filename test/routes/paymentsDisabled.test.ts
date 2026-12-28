// 檔案用途：驗證推廣期（PAYMENTS_ENABLED 關閉）時，結帳端點不建立訂單、不產生付款表單，而 callback 仍能消化既有 pending 單。
// 所在層：test/routes，與 test/routes/payment.test.ts 互補：那一檔固定把旗標打開，驗「開啟時行為不變」。
// 主要關聯：src/routes/payment.ts 的旗標分支與 src/config/env.ts 的 isPaymentsEnabled；用 miniflare 的真 D1 確認訂單真的沒被寫進去。

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import app from "../../src/index"
import type { Env } from "../../src/config/env"
import { computeTradeSha, encryptAES256CBC } from "../../src/payment/newebpay"
import { signCheckoutLink } from "../../src/payment/checkoutLink"
import { pushMessage } from "../../src/line/pushClient"
import { createTestD1, fakeLineUserId, type TestD1 } from "../helpers/d1"
import { FREE_MONTHLY_LIMIT_UNITS } from "../../src/auth/quota"

vi.mock("../../src/line/pushClient", () => ({
  pushMessage: vi.fn().mockResolvedValue(true)
}))

const testKey = "12345678901234567890123456789012"
const testIv = "1234567890123456"

let d1: TestD1
// 刻意不設定 PAYMENTS_ENABLED：推廣期的正常狀態就是「這個變數根本沒有出現在設定裡」。
let disabledEnv: Env
let enabledEnv: Env

beforeAll(async () => {
  d1 = await createTestD1()
  disabledEnv = {
    LINE_CHANNEL_SECRET: "sec",
    LINE_CHANNEL_ACCESS_TOKEN: "tok",
    GEMINI_API_KEY: "key",
    NEWEBPAY_MERCHANT_ID: "TEST_M123",
    NEWEBPAY_HASH_KEY: testKey,
    NEWEBPAY_HASH_IV: testIv,
    DB: d1.db
  }
  enabledEnv = {
    ...disabledEnv,
    PAYMENTS_ENABLED: "true",
    CHECKOUT_LINK_SECRET: "test-checkout-link-secret-32-bytes!!"
  }
}, 30_000)

afterAll(async () => {
  await d1?.dispose()
})

afterEach(() => {
  vi.mocked(pushMessage).mockClear()
})

const formRequest = (path: string, fields: Record<string, string>, requestEnv: Env) =>
  app.request(
    `http://localhost${path}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString()
    },
    requestEnv
  )

const orderCount = async (): Promise<number> =>
  (await d1.db.prepare("SELECT COUNT(*) AS n FROM prepaid_orders").first<{ n: number }>())?.n ?? 0

describe("推廣期關閉付費入口（PAYMENTS_ENABLED 未設定）", () => {
  it("GET /payment/checkout 不列出任何用量包，改顯示推廣期中印雙語說明", async () => {
    const tenantId = fakeLineUserId()
    const res = await app.request(
      `http://localhost/payment/checkout?tenantId=${tenantId}`,
      {},
      disabledEnv
    )

    expect(res.status).toBe(503)
    const html = await res.text()
    expect(html).toContain("推廣期")
    expect(html).toContain("Masa Promosi")
    // 價格、用量包與可送出的表單都不得出現，否則等於在特店審核未過時曝光付款入口。
    expect(html).not.toContain("pack_100")
    expect(html).not.toContain("productId")
    expect(html).not.toContain("<form")
  })

  it("POST /payment/checkout 不建立訂單也不產生藍新付款表單", async () => {
    const tenantId = fakeLineUserId()
    const before = await orderCount()

    const res = await formRequest(
      "/payment/checkout",
      { tenantId, productId: "pack_100" },
      disabledEnv
    )

    expect(res.status).toBe(503)
    const html = await res.text()
    expect(html).toContain("推廣期")
    expect(html).not.toContain("TradeInfo")
    // 最關鍵的一條：D1 裡一列訂單都不能多出來。
    expect(await orderCount()).toBe(before)
  })

  it("旗標關閉時連 tenantId 格式都不必回答，一律回同一張推廣期頁", async () => {
    // 旗標檢查排在 tenantId 驗證之前，關閉狀態下不應該因為 id 格式不同而洩漏不同的錯誤頁。
    const res = await app.request(
      "http://localhost/payment/checkout?tenantId=not-a-line-id",
      {},
      disabledEnv
    )
    expect(res.status).toBe(503)
    expect(await res.text()).toContain("推廣期")
  })

  // 旗標關閉後不可能再有新訂單，但旗標關閉「之前」建立的 pending 單必須還能入帳，
  // 否則使用者付了錢卻永遠不會拿到 units，而且藍新收不到 1|OK 會一直重送。
  it("callback 不跟著關閉：旗標關閉前建立的 pending 單仍能入帳", async () => {
    const tenantId = fakeLineUserId()

    // 先在旗標開啟的狀態建立一張真的訂單，模擬「關閉付費入口之前就已經在付款中」的使用者。
    const signed = await signCheckoutLink(tenantId, enabledEnv.CHECKOUT_LINK_SECRET!)
    const checkoutRes = await formRequest(
      "/payment/checkout",
      { ...signed, productId: "pack_100" },
      enabledEnv
    )
    expect(checkoutRes.status).toBe(200)
    const orderId = (
      await d1.db
        .prepare("SELECT id FROM prepaid_orders WHERE tenant_id = ?")
        .bind(tenantId)
        .first<{ id: string }>()
    )?.id
    expect(orderId).toBeTruthy()

    const payload = JSON.stringify({
      Status: "SUCCESS",
      Message: "授權成功",
      Result: {
        MerchantID: "TEST_M123",
        Amt: 10,
        TradeNo: `TRADE_${orderId}`,
        MerchantOrderNo: orderId,
        PaymentType: "CREDIT",
        PayTime: "2026-09-18 12:00:00"
      }
    })
    const tradeInfo = await encryptAES256CBC(payload, testKey, testIv)
    const tradeSha = await computeTradeSha(tradeInfo, testKey, testIv)

    // 這次用關閉旗標的 env 送 callback：付款當下入口還開著，通知卻在關閉之後才到。
    const res = await formRequest(
      "/payment/callback",
      { MerchantID: "TEST_M123", TradeInfo: tradeInfo, TradeSha: tradeSha, Version: "2.0" },
      disabledEnv
    )

    expect(res.status).toBe(200)
    expect(await res.text()).toBe("1|OK")
    expect(
      (
        await d1.db
          .prepare("SELECT status FROM prepaid_orders WHERE id = ?")
          .bind(orderId)
          .first<{ status: string }>()
      )?.status
    ).toBe("paid")
    expect(
      (
        await d1.db
          .prepare("SELECT available_units FROM wallets WHERE tenant_id = ?")
          .bind(tenantId)
          .first<{ available_units: number }>()
      )?.available_units
      // 建單時錢包以免費額度初始化，入帳後要多出小包的 100 units。
    ).toBe(FREE_MONTHLY_LIMIT_UNITS + 100)
  })
})
