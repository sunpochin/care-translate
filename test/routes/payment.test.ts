// 檔案用途：以 HTTP 層驗證預付用量包的結帳、藍新 callback 冪等入帳與回傳頁顯示。
// 所在層：test/routes，保護 src/routes/payment.ts；正常路徑用 miniflare 的真 D1，失敗注入才用假 DB。
// 主要關聯：金鑰為測試假值，LINE push 以 vi.mock 取代，避免測試打到真的 LINE API。

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import app from "../../src/index"
import type { Env } from "../../src/config/env"
import {
  NEWEBPAY_TRADE_LIMIT_SECONDS,
  computeTradeSha,
  decryptAES256CBC,
  encryptAES256CBC
} from "../../src/payment/newebpay"
import { pushMessage } from "../../src/line/pushClient"
import { createTestD1, fakeLineUserId, type TestD1 } from "../helpers/d1"
import { buildOrderCreditKey, generateOrderId as generateOrderIdForTest } from "../../src/db/orders"
import { signCheckoutLink } from "../../src/payment/checkoutLink"
import { FREE_MONTHLY_LIMIT_UNITS } from "../../src/auth/quota"
import { PENDING_ORDER_HOLD_MINUTES, getNextTopUpResetLabel } from "../../src/billing/topUpCap"

// 新租戶建單時 wallets 會以「免費額度 - 已用量」初始化，所以每個測試租戶的錢包都從這個數字起跳。
// 用常數而不是寫死：推廣期加碼（Issue #89）與推廣結束調回 100 時，這裡不必逐條改數字。
const FREE_BASE = FREE_MONTHLY_LIMIT_UNITS

vi.mock("../../src/line/pushClient", () => ({
  pushMessage: vi.fn().mockResolvedValue(true)
}))

const testKey = "12345678901234567890123456789012"
const testIv = "1234567890123456"
const testCheckoutSecret = "test-checkout-link-secret-for-routes"

const baseEnv: Env = {
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "key",
  NEWEBPAY_MERCHANT_ID: "TEST_M123",
  NEWEBPAY_HASH_KEY: testKey,
  NEWEBPAY_HASH_IV: testIv,
  CHECKOUT_LINK_SECRET: testCheckoutSecret,
  // 本檔驗的是「付費入口開啟時，付款流程與推廣期前完全一致」，所以固定把旗標打開。
  // 關閉時的行為由 test/routes/paymentsDisabled.test.ts 另外釘住（Issue #89）。
  PAYMENTS_ENABLED: "true"
}

let d1: TestD1
let env: Env

beforeAll(async () => {
  d1 = await createTestD1()
  env = { ...baseEnv, DB: d1.db }
}, 30_000)

afterAll(async () => {
  await d1?.dispose()
})

afterEach(() => {
  vi.mocked(pushMessage).mockClear()
})

const formRequest = (path: string, fields: Record<string, string>, requestEnv: Env = env) =>
  app.request(
    `http://localhost${path}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString()
    },
    requestEnv
  )

// 從自動提交表單頁抓出 TradeInfo 並解密，還原我們送給藍新的參數。
const decodeTradeInfoFromHtml = async (html: string): Promise<URLSearchParams> => {
  const match = html.match(/name="TradeInfo" value="([0-9A-F]+)"/)
  if (!match?.[1]) throw new Error("TradeInfo missing from checkout form")
  return new URLSearchParams(await decryptAES256CBC(match[1], testKey, testIv))
}

// 模擬藍新以正確金鑰產生的通知（含它真實會夾帶的卡號欄位，用來確認我們不會存起來）。
const signedNotification = async (payload: Record<string, unknown>) => {
  const tradeInfo = await encryptAES256CBC(JSON.stringify(payload), testKey, testIv)
  const tradeSha = await computeTradeSha(tradeInfo, testKey, testIv)
  return { MerchantID: "TEST_M123", TradeInfo: tradeInfo, TradeSha: tradeSha, Version: "2.0" }
}

const successNotification = (orderId: string, amount: number, tradeNo = `TRADE_${orderId}`) =>
  signedNotification({
    Status: "SUCCESS",
    Message: "授權成功",
    Result: {
      MerchantID: "TEST_M123",
      Amt: amount,
      TradeNo: tradeNo,
      MerchantOrderNo: orderId,
      PaymentType: "CREDIT",
      PayTime: "2026-09-18 12:00:00",
      Card6No: "400022",
      Card4No: "1111",
      Auth: "123456"
    }
  })

const signedCheckoutQuery = async (tenantId: string, nowMs?: number): Promise<string> => {
  const params = await signCheckoutLink(tenantId, testCheckoutSecret, nowMs)
  return new URLSearchParams({ ...params }).toString()
}

const getSignedCheckoutPage = async (tenantId: string, requestEnv: Env = env) =>
  app.request(
    `http://localhost/payment/checkout?${await signedCheckoutQuery(tenantId)}`,
    {},
    requestEnv
  )

const checkout = async (
  tenantId: string,
  productId: string,
  extra: Record<string, string> = {},
  requestEnv: Env = env
) => {
  const signed = await signCheckoutLink(tenantId, testCheckoutSecret)
  const res = await formRequest(
    "/payment/checkout",
    { tenantId, exp: signed.exp, sig: signed.sig, productId, ...extra },
    requestEnv
  )
  const html = await res.text()
  const orderId = (await decodeTradeInfoFromHtml(html)).get("MerchantOrderNo")
  if (!orderId) throw new Error("order id missing")
  return { res, html, orderId }
}

const walletUnits = async (tenantId: string): Promise<number | null> => {
  const row = await d1.db
    .prepare("SELECT available_units FROM wallets WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ available_units: number }>()
  return row?.available_units ?? null
}

const orderRow = (orderId: string) =>
  d1.db
    .prepare("SELECT * FROM prepaid_orders WHERE id = ?")
    .bind(orderId)
    .first<Record<string, unknown>>()

const orderCount = async (): Promise<number> =>
  (await d1.db.prepare("SELECT COUNT(*) AS n FROM prepaid_orders").first<{ n: number }>())?.n ?? 0

describe("GET /payment/checkout（用量包選擇頁）", () => {
  it("列出目錄裡的三個用量包，表單只帶 productId 與已簽章連結欄位", async () => {
    const tenantId = fakeLineUserId()
    const res = await getSignedCheckoutPage(tenantId)
    expect(res.status).toBe(200)
    const html = await res.text()
    for (const [id, amount, units] of [
      ["pack_100", 10, 100],
      ["pack_500", 30, 500],
      ["pack_1000", 50, 1000]
    ]) {
      expect(html).toContain(`name="productId" value="${id}"`)
      expect(html).toContain(`NT$${amount} ・ ${units} units`)
    }
    expect(html).toContain(`name="tenantId" value="${tenantId}"`)
    expect(html).toContain('name="exp"')
    expect(html).toContain('name="sig"')
    expect(html).not.toContain('name="amount"')
    expect(html).toContain("沒有自動續訂")
    expect(html).toContain("tanpa perpanjangan otomatis")
  })

  it("未簽章或帶入任意字串（含 XSS  payload）時回 403 且絕不塞進頁面", async () => {
    const res = await app.request(
      `http://localhost/payment/checkout?tenantId=${encodeURIComponent("<script>alert(1)</script>")}`,
      {},
      env
    )
    expect(res.status).toBe(403)
    const html = await res.text()
    expect(html).not.toContain("<script>alert")
    expect(html).toContain("加值連結無法使用")
  })

  it("即使簽章有效，若 tenantId 不是合法 LINE ID 格式仍回 400", async () => {
    const res = await getSignedCheckoutPage("<script>alert(1)</script>")
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain("<script>alert")
  })

  it("沒有 D1、金流設定或 CHECKOUT_LINK_SECRET 時回 503 雙語提示（fail-closed）", async () => {
    const tenantId = fakeLineUserId()
    const noDb = await getSignedCheckoutPage(tenantId, baseEnv)
    expect(noDb.status).toBe(503)
    const noKeys = await getSignedCheckoutPage(tenantId, { ...env, NEWEBPAY_HASH_KEY: undefined })
    expect(noKeys.status).toBe(503)
    const noSecret = await getSignedCheckoutPage(tenantId, {
      ...env,
      CHECKOUT_LINK_SECRET: undefined
    })
    expect(noSecret.status).toBe(503)
    expect(await noSecret.text()).toContain("Isi Ulang Sementara Tidak Tersedia")
  })
})

describe("POST /payment/checkout（建單並跳轉藍新）", () => {
  it("金額與 units 只由伺服器目錄決定：前端竄改 amount／units 會被忽略", async () => {
    const tenantId = fakeLineUserId()
    const { res, html, orderId } = await checkout(tenantId, "pack_100", {
      amount: "1",
      units: "999999"
    })

    expect(res.status).toBe(200)
    expect(html).toContain("newebpay-form")
    expect(html).toContain('action="https://ccore.newebpay.com/MPG/mpg_gateway"')

    const params = await decodeTradeInfoFromHtml(html)
    expect(params.get("Amt")).toBe("10")
    expect(params.get("MerchantID")).toBe("TEST_M123")
    expect(params.get("NotifyURL")).toBe("http://localhost/payment/callback")
    expect(params.get("ReturnURL")).toBe("http://localhost/payment/return")
    expect(params.get("ClientBackURL")).toBe(
      `http://localhost/payment/return?orderId=${encodeURIComponent(orderId)}`
    )

    expect(await orderRow(orderId)).toMatchObject({
      tenant_id: tenantId,
      product_id: "pack_100",
      amount: 10,
      units: 100,
      status: "pending"
    })
  })

  it("三個用量包都能建單，訂單金額分別是 NT$10／30／50", async () => {
    for (const [productId, amount, units] of [
      ["pack_100", 10, 100],
      ["pack_500", 30, 500],
      ["pack_1000", 50, 1000]
    ] as const) {
      // 每個包用不同租戶：同一個租戶 30 分鐘內連開三張單共 NT$90，會被每月加值上限擋下（Issue #117）。
      const { orderId } = await checkout(fakeLineUserId(), productId)
      expect(await orderRow(orderId)).toMatchObject({ amount, units })
    }
  })

  it("不存在或停售的商品回 400，且不會建立訂單", async () => {
    const before = await orderCount()
    const tenantId = fakeLineUserId()
    const signed = await signCheckoutLink(tenantId, testCheckoutSecret)
    const res = await formRequest("/payment/checkout", {
      tenantId,
      exp: signed.exp,
      sig: signed.sig,
      productId: "pack_free_lunch"
    })
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain("newebpay-form")
    expect(await orderCount()).toBe(before)
  })

  it("沒有資料庫時回 503，絕不產生可付款的表單", async () => {
    const tenantId = fakeLineUserId()
    const signed = await signCheckoutLink(tenantId, testCheckoutSecret)
    const res = await formRequest(
      "/payment/checkout",
      { tenantId, exp: signed.exp, sig: signed.sig, productId: "pack_100" },
      baseEnv
    )
    expect(res.status).toBe(503)
    expect(await res.text()).not.toContain("newebpay-form")
  })

  it("金流金鑰或 CHECKOUT_LINK_SECRET 未設定時回 503，且不會先建立訂單", async () => {
    const before = await orderCount()
    const tenantId = fakeLineUserId()
    const signed = await signCheckoutLink(tenantId, testCheckoutSecret)
    const res = await formRequest(
      "/payment/checkout",
      { tenantId, exp: signed.exp, sig: signed.sig, productId: "pack_100" },
      { ...env, NEWEBPAY_MERCHANT_ID: undefined }
    )
    expect(res.status).toBe(503)
    const resNoSecret = await formRequest(
      "/payment/checkout",
      { tenantId, exp: signed.exp, sig: signed.sig, productId: "pack_100" },
      { ...env, CHECKOUT_LINK_SECRET: undefined }
    )
    expect(resNoSecret.status).toBe(503)
    expect(await orderCount()).toBe(before)
  })

  it("設定 PUBLIC_APP_ORIGIN 時，送給藍新的 NotifyURL／ReturnURL／ClientBackURL 應採用設定值而非請求主機", async () => {
    const tenantId = fakeLineUserId()
    const { html, orderId } = await checkout(
      tenantId,
      "pack_100",
      {},
      { ...env, PUBLIC_APP_ORIGIN: "https://bot.example.workers.dev" }
    )
    const params = await decodeTradeInfoFromHtml(html)
    expect(params.get("NotifyURL")).toBe("https://bot.example.workers.dev/payment/callback")
    expect(params.get("ReturnURL")).toBe("https://bot.example.workers.dev/payment/return")
    expect(params.get("ClientBackURL")).toBe(
      `https://bot.example.workers.dev/payment/return?orderId=${encodeURIComponent(orderId)}`
    )
  })

  it("建單寫入失敗時回 500 且不產生付款表單，避免付了錢卻無單可對帳", async () => {
    // 商品查得到、但寫入交易失敗的假 DB：模擬 D1 在建單那一步壞掉。
    const failingDb = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi
            .fn()
            .mockResolvedValue({ id: "pack_100", name: "小包", amount: 10, units: 100 }),
          run: vi.fn()
        }))
      })),
      batch: vi.fn().mockRejectedValue(new Error("D1 write failed"))
    } as unknown as D1Database

    const tenantId = fakeLineUserId()
    const signed = await signCheckoutLink(tenantId, testCheckoutSecret)
    const res = await formRequest(
      "/payment/checkout",
      { tenantId, exp: signed.exp, sig: signed.sig, productId: "pack_100" },
      { ...baseEnv, DB: failingDb }
    )
    expect(res.status).toBe(500)
    const html = await res.text()
    expect(html).not.toContain("newebpay-form")
    expect(html).toContain("這次沒有進入付款")
  })
})

describe("POST /payment/callback（藍新 server-to-server 通知）", () => {
  it("簽章無效時回 400，不碰資料庫", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")
    const forged = await successNotification(orderId, 10)

    const res = await formRequest("/payment/callback", { ...forged, TradeSha: "0".repeat(64) })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("invalid sha signature")
    expect((await orderRow(orderId))?.status).toBe("pending")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE)
  })

  it("TradeInfo 無法解密時回 400", async () => {
    const tradeInfo = "DEADBEEF"
    const tradeSha = await computeTradeSha(tradeInfo, testKey, testIv)
    const res = await formRequest("/payment/callback", { TradeInfo: tradeInfo, TradeSha: tradeSha })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("invalid notification")
  })

  it("未設定 NEWEBPAY 金鑰時回 500", async () => {
    const res = await formRequest(
      "/payment/callback",
      { MerchantID: "M123", TradeInfo: "abc", TradeSha: "xyz" },
      { ...baseEnv, NEWEBPAY_HASH_KEY: undefined, NEWEBPAY_HASH_IV: undefined }
    )
    expect(res.status).toBe(500)
    expect(await res.text()).toContain("payment gateway unconfigured")
  })

  it("付款成功只加值一次：重複 callback 回 1|OK 但餘額、帳本與推播都不再增加", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_500")
    const kvDelete = vi.fn().mockResolvedValue(undefined)
    const kvEnv: Env = { ...env, BOT_KV: { delete: kvDelete } as unknown as KVNamespace }
    const notification = await successNotification(orderId, 30)

    const first = await formRequest("/payment/callback", notification, kvEnv)
    expect(first.status).toBe(200)
    expect(await first.text()).toBe("1|OK")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE + 500)
    expect(await orderRow(orderId)).toMatchObject({
      status: "paid",
      gateway_trade_no: `TRADE_${orderId}`,
      gateway_payment_type: "CREDIT"
    })
    expect(kvDelete).toHaveBeenCalledWith(`quota:${tenantId}`)
    expect(pushMessage).toHaveBeenCalledTimes(1)
    const [to, text] = vi.mocked(pushMessage).mock.calls[0] as [string, string, string]
    expect(to).toBe(tenantId)
    expect(text).toContain("加值成功！已為您加上 +500 units")
    expect(text).toContain("Pembayaran berhasil! Kuota Anda bertambah +500 unit")

    const second = await formRequest("/payment/callback", notification, kvEnv)
    expect(await second.text()).toBe("1|OK")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE + 500)
    expect(pushMessage).toHaveBeenCalledTimes(1)

    const { results } = await d1.db
      .prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE tenant_id = ? AND kind = 'credit'")
      .bind(tenantId)
      .all<{ n: number }>()
    expect(results[0]?.n).toBe(1)
  })

  it("不會把卡號存進資料庫：訂單列裡找不到藍新夾帶的 Card6No／Card4No", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")
    await formRequest("/payment/callback", await successNotification(orderId, 10))

    const stored = JSON.stringify(await orderRow(orderId))
    expect(stored).not.toContain("400022")
    expect(stored).not.toContain("1111")
    expect(stored).not.toContain("123456")
  })

  it("金額與訂單不符時不加值、標記 mismatch 並回 0|AMOUNT_MISMATCH", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")

    const res = await formRequest("/payment/callback", await successNotification(orderId, 9999))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("0|AMOUNT_MISMATCH")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE)
    expect(await orderRow(orderId)).toMatchObject({
      status: "mismatch",
      gateway_trade_no: `TRADE_${orderId}`
    })
    expect(pushMessage).not.toHaveBeenCalled()

    // 之後即使收到金額正確的通知，也不會自動入帳（交給人工對帳）
    await formRequest("/payment/callback", await successNotification(orderId, 10))
    expect(await walletUnits(tenantId)).toBe(FREE_BASE)
  })

  it("付款失敗／取消／逾時不加值，訂單標記 failed 且不推播", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")
    const failed = await signedNotification({
      Status: "MPG03009",
      Message: "付款失敗",
      Result: { MerchantID: "TEST_M123", Amt: 10, MerchantOrderNo: orderId }
    })

    const res = await formRequest("/payment/callback", failed)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("0|FAILED")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE)
    expect(await orderRow(orderId)).toMatchObject({ status: "failed", gateway_status: "MPG03009" })
    expect(pushMessage).not.toHaveBeenCalled()
  })

  it("晚到的失敗通知不會把已付清的訂單改回去", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")
    await formRequest("/payment/callback", await successNotification(orderId, 10))
    const failed = await signedNotification({
      Status: "MPG03009",
      Result: { Amt: 10, MerchantOrderNo: orderId }
    })

    await formRequest("/payment/callback", failed)
    expect((await orderRow(orderId))?.status).toBe("paid")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE + 100)
  })

  it("查無此訂單時回 0|UNKNOWN_ORDER，不寫入任何東西", async () => {
    const before = await orderCount()
    const res = await formRequest("/payment/callback", await successNotification("ORD_GHOST", 10))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("0|UNKNOWN_ORDER")
    expect(await orderCount()).toBe(before)
    expect(pushMessage).not.toHaveBeenCalled()
  })

  it("同一個藍新 TradeNo 已掛在別張訂單時回 0|TRADE_NO_CONFLICT 且不加值", async () => {
    const tenantId = fakeLineUserId()
    const first = await checkout(tenantId, "pack_100")
    const second = await checkout(tenantId, "pack_100")
    await formRequest(
      "/payment/callback",
      await successNotification(first.orderId, 10, "TRADE_DUP")
    )

    const res = await formRequest(
      "/payment/callback",
      await successNotification(second.orderId, 10, "TRADE_DUP")
    )
    expect(await res.text()).toBe("0|TRADE_NO_CONFLICT")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE + 100)
    expect((await orderRow(second.orderId))?.status).toBe("pending")
  })

  it("驗過章但沒有資料庫時回 500，不會假裝入帳", async () => {
    const res = await formRequest(
      "/payment/callback",
      await successNotification("ORD_NO_DB", 10),
      baseEnv
    )
    expect(res.status).toBe(500)
    expect(await res.text()).toContain("payment storage unconfigured")
  })

  it("通知缺少訂單編號時回 400 0|MISSING_ORDER，不碰任何訂單", async () => {
    const before = await orderCount()
    const notification = await signedNotification({
      Status: "SUCCESS",
      Result: { MerchantID: "TEST_M123", Amt: 10 }
    })

    const res = await formRequest("/payment/callback", notification)
    expect(res.status).toBe(400)
    expect(await res.text()).toBe("0|MISSING_ORDER")
    expect(await orderCount()).toBe(before)
    expect(pushMessage).not.toHaveBeenCalled()
  })

  it("金額正確但通知缺少藍新交易序號時回 400 0|MISSING_TRADE_NO，不加值", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")
    const notification = await signedNotification({
      Status: "SUCCESS",
      Result: { MerchantID: "TEST_M123", Amt: 10, MerchantOrderNo: orderId }
    })

    const res = await formRequest("/payment/callback", notification)
    expect(res.status).toBe(400)
    expect(await res.text()).toBe("0|MISSING_TRADE_NO")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE)
    expect((await orderRow(orderId))?.status).toBe("pending")
    expect(pushMessage).not.toHaveBeenCalled()
  })

  it("訂單更新成付清但帳本早已有同一筆 credit 時回 1|OK，不重複加值", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")
    // 模擬帳本已經有這筆訂單的 credit（例如人工補帳）：讓 settlePrepaidOrder 的
    // UPDATE prepaid_orders 成功、但 INSERT OR IGNORE credit_ledger 因 idempotency_key 撞到唯一鍵而略過。
    await d1.db
      .prepare(
        `INSERT INTO credit_ledger (tenant_id, kind, units, product_id, idempotency_key)
         VALUES (?, 'credit', ?, ?, ?)`
      )
      .bind(tenantId, 100, "pack_100", buildOrderCreditKey(orderId))
      .run()

    const res = await formRequest("/payment/callback", await successNotification(orderId, 10))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("1|OK")
    expect((await orderRow(orderId))?.status).toBe("paid")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE)
    expect(pushMessage).not.toHaveBeenCalled()
  })

  it("處理過程中意外拋出例外時仍回 500 而不是讓例外往外拋", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")
    const throwingDb = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockRejectedValue(new Error("D1 unavailable"))
        }))
      }))
    } as unknown as D1Database

    const res = await formRequest("/payment/callback", await successNotification(orderId, 10), {
      ...env,
      DB: throwingDb
    })
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("error")
  })
})

describe("/payment/return（付款回傳頁，只顯示狀態、不入帳）", () => {
  it("callback 已入帳後，瀏覽器 POST 回傳頁顯示加值成功與 units", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_500")
    const notification = await successNotification(orderId, 30)
    await formRequest("/payment/callback", notification)

    const res = await formRequest("/payment/return", notification)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain("加值成功！額度已經加到您的帳號")
    expect(html).toContain("Pembayaran berhasil! Kuota sudah masuk ke akun Anda")
    expect(html).toContain("+500 units")
  })

  it("callback 還沒到時顯示等待確認，且回傳頁本身不會加值", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")

    const res = await formRequest("/payment/return", await successNotification(orderId, 10))
    const html = await res.text()
    expect(html).toContain("您的付款正在確認中，通常幾分鐘內就會完成")
    expect(html).toContain("Pembayaran Anda sedang diproses")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE)
    expect((await orderRow(orderId))?.status).toBe("pending")
  })

  it("付款失敗時顯示未完成，且不斷言絕對沒有扣款（晚到的成功通知仍可能入帳）", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")
    const failed = await signedNotification({
      Status: "MPG03009",
      Result: { Amt: 10, MerchantOrderNo: orderId }
    })
    await formRequest("/payment/callback", failed)

    const html = await (await formRequest("/payment/return", failed)).text()
    expect(html).toContain("這筆付款目前顯示未完成")
    expect(html).not.toContain("沒有被扣款")
    expect(html).toContain("Pembayaran ini saat ini belum berhasil")
  })

  it("mismatch 訂單顯示需要人工確認並請截圖聯繫，不再要求輸入不存在的 /客服 指令", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_100")
    const mismatched = await successNotification(orderId, 9999)
    await formRequest("/payment/callback", mismatched)

    const html = await (await formRequest("/payment/return", mismatched)).text()
    expect(html).toContain("需要人工確認")
    expect(html).not.toContain("通常幾分鐘內就會完成")
    expect(html).not.toContain("/客服")
    expect(html).toContain("Perlu Diperiksa Petugas")
  })

  it("簽章無效時回 400 並顯示還在確認付款，不洩漏任何訂單資訊", async () => {
    const res = await formRequest("/payment/return", { TradeInfo: "abc", TradeSha: "bad" })
    expect(res.status).toBe(400)
    const html = await res.text()
    expect(html).toContain("我們暫時查不到這筆付款的結果")
    expect(html).toContain("belum bisa memastikan hasil pembayaran")
  })

  it("GET 帶 orderId（ClientBackURL）依資料庫狀態顯示；沒有 orderId 則顯示還在確認付款", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_1000")

    const pending = await app.request(`http://localhost/payment/return?orderId=${orderId}`, {}, env)
    expect(await pending.text()).toContain("您的付款正在確認中")

    await formRequest("/payment/callback", await successNotification(orderId, 50))
    const paid = await app.request(`http://localhost/payment/return?orderId=${orderId}`, {}, env)
    expect(await paid.text()).toContain("+1000 units")

    const unknown = await app.request("http://localhost/payment/return", {}, env)
    expect(unknown.status).toBe(200)
    expect(await unknown.text()).toContain("我們暫時查不到這筆付款的結果")
  })
})

describe("每月加值上限（Issue #117）", () => {
  // 走完整的結帳 + 驗過章的成功 callback，讓訂單真的變成 paid，跟使用者實際付款的路徑一樣。
  const pay = async (tenantId: string, productId: string, amount: number) => {
    const { orderId } = await checkout(tenantId, productId)
    const res = await formRequest("/payment/callback", await successNotification(orderId, amount))
    expect(await res.text()).toBe("1|OK")
  }

  const checkoutPage = async (tenantId: string) => {
    const res = await getSignedCheckoutPage(tenantId)
    expect(res.status).toBe(200)
    return res.text()
  }

  const lastPushText = (): string => {
    const calls = vi.mocked(pushMessage).mock.calls
    return (calls[calls.length - 1]?.[1] as string | undefined) ?? ""
  }

  it("新租戶的結帳頁以中印雙語說明上限，本月還可以加值 NT$50，三個包都列出", async () => {
    const html = await checkoutPage(fakeLineUserId())
    expect(html).toContain("每戶每月加值上限 NT$50（台北時間每月 1 日重新計算）")
    expect(html).toContain("Batas isi ulang NT$50 per bulan per akun")
    expect(html).toContain("本月還可以加值 <strong>NT$50</strong>")
    for (const id of ["pack_100", "pack_500", "pack_1000"]) {
      expect(html).toContain(`name="productId" value="${id}"`)
    }
  })

  it("本月已付 NT$30：結帳頁只列 NT$10 包；POST NT$30 回 409、不建單也不產生付款表單；NT$10 仍可買", async () => {
    const tenantId = fakeLineUserId()
    await pay(tenantId, "pack_500", 30)

    const html = await checkoutPage(tenantId)
    expect(html).toContain("本月還可以加值 <strong>NT$20</strong>")
    expect(html).toContain('name="productId" value="pack_100"')
    expect(html).not.toContain('name="productId" value="pack_500"')
    expect(html).not.toContain('name="productId" value="pack_1000"')

    const before = await orderCount()
    const blockedSigned = await signCheckoutLink(tenantId, testCheckoutSecret)
    const blocked = await formRequest("/payment/checkout", {
      tenantId,
      exp: blockedSigned.exp,
      sig: blockedSigned.sig,
      productId: "pack_500"
    })
    expect(blocked.status).toBe(409)
    const blockedHtml = await blocked.text()
    expect(blockedHtml).toContain("超過本月加值上限")
    expect(blockedHtml).toContain("Melebihi Batas Isi Ulang")
    expect(blockedHtml).toContain("本月還可以加值 NT$20")
    expect(blockedHtml).toContain("這次沒有建立訂單，也沒有扣款")
    expect(blockedHtml).not.toContain("TradeInfo")
    expect(await orderCount()).toBe(before)

    const { res } = await checkout(tenantId, "pack_100")
    expect(res.status).toBe(200)
  })

  it("還沒付完的 NT$50 先佔住額度：第二張單被擋，結帳頁說明保留會在 30 分鐘後釋出，而不是說整個月都不能買", async () => {
    const tenantId = fakeLineUserId()
    await checkout(tenantId, "pack_1000")

    const secondSigned = await signCheckoutLink(tenantId, testCheckoutSecret)
    const second = await formRequest("/payment/checkout", {
      tenantId,
      exp: secondSigned.exp,
      sig: secondSigned.sig,
      productId: "pack_100"
    })
    expect(second.status).toBe(409)
    const secondHtml = await second.text()
    expect(secondHtml).not.toContain("TradeInfo")
    // 剩餘額度是 0 時沒有任何包買得下，不能叫人「選擇其他用量包」白跑一趟。
    expect(secondHtml).not.toContain("選擇其他用量包")
    expect(secondHtml).toContain(`請在 ${getNextTopUpResetLabel(new Date()).zh}起再加值`)

    const html = await checkoutPage(tenantId)
    expect(html).toContain("先保留了額度")
    expect(html).toContain("30 分鐘後會自動釋出")
    expect(html).toContain("sekitar 30 menit lagi")
    expect(html).not.toContain('name="productId"')
    expect(html).not.toContain("本月加值已達上限")
  })

  it("本月已付滿 NT$50：結帳頁一個包都不列，並用中印雙語說明下次可以加值的日期", async () => {
    const tenantId = fakeLineUserId()
    await pay(tenantId, "pack_1000", 50)

    const html = await checkoutPage(tenantId)
    const reset = getNextTopUpResetLabel(new Date())
    expect(html).not.toContain('name="productId"')
    expect(html).toContain(`本月加值已達上限 NT$50，${reset.zh}起可以再加值`)
    expect(html).toContain(`Anda bisa isi ulang lagi mulai ${reset.id}`)
  })

  it("加值成功推播：未達 80% 不加提醒，達 80% 提醒還能加多少，達 100% 提醒已達上限", async () => {
    const tenantId = fakeLineUserId()
    await pay(tenantId, "pack_500", 30)
    expect(lastPushText()).toContain("加值成功")
    expect(lastPushText()).not.toContain("📌")

    // 先開一張還沒付的 NT$10 單佔住額度，再付另一張 NT$10：提醒只看已收款，
    // 不能因為那張 pending 而說成「已加值 NT$40、還可以再加值 NT$0」。
    await checkout(tenantId, "pack_100")
    await pay(tenantId, "pack_100", 10)
    expect(lastPushText()).toContain("本月已加值 NT$40，每月上限 NT$50，還可以再加值 NT$10")
    expect(lastPushText()).toContain("masih bisa isi ulang NT$10 lagi")

    const fullTenant = fakeLineUserId()
    await pay(fullTenant, "pack_1000", 50)
    const reset = getNextTopUpResetLabel(new Date())
    expect(lastPushText()).toContain(`本月加值已達上限 NT$50，${reset.zh}（台北時間）起可以再加值`)
    expect(lastPushText()).toContain("sudah tercapai")
  })

  // 只讓「本月加值加總」那一句查詢失敗，其餘 SQL（目錄、建單、結算）照常打到真 D1。
  // 用來證明加總讀不到時：結帳頁 fail-closed、callback 仍照常入帳與推播。
  const withFailingUsageQuery = (db: D1Database): D1Database =>
    new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) =>
            sql.includes("AS settled")
              ? {
                  bind: () => ({ first: () => Promise.reject(new Error("usage read failed")) })
                }
              : target.prepare(sql)
        }
        const value = Reflect.get(target, prop)
        return typeof value === "function" ? value.bind(target) : value
      }
    })

  it("本月加總讀不到時結帳頁回 503，不會退回成「當作 0 元」列出全部用量包", async () => {
    const failingEnv: Env = { ...env, DB: withFailingUsageQuery(d1.db) }
    const res = await getSignedCheckoutPage(fakeLineUserId(), failingEnv)
    expect(res.status).toBe(503)
    expect(await res.text()).not.toContain('name="productId"')
  })

  it("入帳後本月加總讀不到時，callback 仍回 1|OK、照常入帳並送出不帶提醒的加值成功推播", async () => {
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_1000")
    const failingEnv: Env = { ...env, DB: withFailingUsageQuery(d1.db) }

    const res = await formRequest(
      "/payment/callback",
      await successNotification(orderId, 50),
      failingEnv
    )
    expect(await res.text()).toBe("1|OK")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE + 1000)
    expect(lastPushText()).toContain("加值成功")
    expect(lastPushText()).not.toContain("📌")
  })

  it("入帳後發現本月已收款超過上限（例如超商代碼晚繳）：照常入帳，另外告警給管理者", async () => {
    const tenantId = fakeLineUserId()
    const ownerId = fakeLineUserId()
    const alertEnv: Env = { ...env, ALERT_LINE_USER_ID: ownerId }
    await pay(tenantId, "pack_1000", 50)
    // 模擬一張保留時間前就建立、之後才繳費的單：直接寫入，因為正常建單會被上限擋下。
    const lateOrderId = generateOrderIdForTest()
    await d1.db
      .prepare(
        `INSERT INTO prepaid_orders (id, tenant_id, product_id, amount, units, status)
         VALUES (?, ?, 'pack_100', 10, 100, 'pending')`
      )
      .bind(lateOrderId, tenantId)
      .run()
    vi.mocked(pushMessage).mockClear()

    const res = await formRequest(
      "/payment/callback",
      await successNotification(lateOrderId, 10),
      alertEnv
    )
    expect(await res.text()).toBe("1|OK")
    expect(await walletUnits(tenantId)).toBe(FREE_BASE + 1000 + 100)
    const recipients = vi.mocked(pushMessage).mock.calls.map((call) => call[0])
    expect(recipients).toContain(ownerId)
    expect(recipients).toContain(tenantId)
    const alertText = vi
      .mocked(pushMessage)
      .mock.calls.find((call) => call[0] === ownerId)?.[1] as string
    expect(alertText).toContain("本月加值 NT$60 已超過每戶上限 NT$50")
    expect(alertText).toContain(lateOrderId)
  })

  it("剛好付到上限（NT$50）不告警：告警只給真的超過的情況", async () => {
    const ownerId = fakeLineUserId()
    const tenantId = fakeLineUserId()
    const { orderId } = await checkout(tenantId, "pack_1000")
    vi.mocked(pushMessage).mockClear()
    await formRequest("/payment/callback", await successNotification(orderId, 50), {
      ...env,
      ALERT_LINE_USER_ID: ownerId
    })
    const recipients = vi.mocked(pushMessage).mock.calls.map((call) => call[0])
    expect(recipients).not.toContain(ownerId)
  })

  it("藍新付款頁有效時間（TradeLimit）短於未付款訂單的保留時間，舊付款頁不能拿來繞過上限", async () => {
    const { html } = await checkout(fakeLineUserId(), "pack_100")
    const params = await decodeTradeInfoFromHtml(html)
    expect(params.get("TradeLimit")).toBe(String(NEWEBPAY_TRADE_LIMIT_SECONDS))
    expect(NEWEBPAY_TRADE_LIMIT_SECONDS).toBeLessThanOrEqual(900)
    expect(NEWEBPAY_TRADE_LIMIT_SECONDS).toBeLessThan(PENDING_ORDER_HOLD_MINUTES * 60)
  })
})

describe("加值連結簽章防護（防止跨戶佔用額度與 tenants 污染）", () => {
  const countTenantsAndOrders = async (tenantId: string) => {
    const tenant = await d1.db
      .prepare("SELECT COUNT(*) AS n FROM tenants WHERE id = ?")
      .bind(tenantId)
      .first<{ n: number }>()
    const orders = await d1.db
      .prepare("SELECT COUNT(*) AS n FROM prepaid_orders WHERE tenant_id = ?")
      .bind(tenantId)
      .first<{ n: number }>()
    return { tenants: tenant?.n ?? 0, orders: orders?.n ?? 0 }
  }

  it("缺少簽章的 GET／POST 一律回 403，且完全不寫入 tenants 與 prepaid_orders", async () => {
    const victim = fakeLineUserId()
    const getRes = await app.request(
      `http://localhost/payment/checkout?tenantId=${victim}`,
      {},
      env
    )
    expect(getRes.status).toBe(403)
    expect(await getRes.text()).toContain("加值連結無法使用")

    const postRes = await formRequest("/payment/checkout", {
      tenantId: victim,
      productId: "pack_1000"
    })
    expect(postRes.status).toBe(403)
    expect(await postRes.text()).not.toContain("newebpay-form")
    expect(await countTenantsAndOrders(victim)).toEqual({ tenants: 0, orders: 0 })
  })

  it("拿 A 戶的合法簽章去竄改 tenantId 成 B 戶時，GET／POST 都回 403 且 B 戶無任何資料庫寫入", async () => {
    const tenantA = fakeLineUserId()
    const tenantB = fakeLineUserId()
    const signedA = await signCheckoutLink(tenantA, testCheckoutSecret)

    const getRes = await app.request(
      `http://localhost/payment/checkout?${new URLSearchParams({
        tenantId: tenantB,
        exp: signedA.exp,
        sig: signedA.sig
      }).toString()}`,
      {},
      env
    )
    expect(getRes.status).toBe(403)

    const postRes = await formRequest("/payment/checkout", {
      tenantId: tenantB,
      exp: signedA.exp,
      sig: signedA.sig,
      productId: "pack_1000"
    })
    expect(postRes.status).toBe(403)
    expect(await postRes.text()).not.toContain("newebpay-form")
    expect(await countTenantsAndOrders(tenantB)).toEqual({ tenants: 0, orders: 0 })
  })

  it("過期的加值連結回 403 已過期說明頁，不寫入資料庫", async () => {
    const tenantId = fakeLineUserId()
    const expiredSigned = await signCheckoutLink(
      tenantId,
      testCheckoutSecret,
      Date.now() - 2 * 60 * 60 * 1000
    )
    const getRes = await app.request(
      `http://localhost/payment/checkout?${new URLSearchParams({ ...expiredSigned }).toString()}`,
      {},
      env
    )
    expect(getRes.status).toBe(403)
    expect(await getRes.text()).toContain("加值連結已過期")

    const postRes = await formRequest("/payment/checkout", {
      ...expiredSigned,
      productId: "pack_100"
    })
    expect(postRes.status).toBe(403)
    expect(await postRes.text()).toContain("加值連結已過期")
    expect(await countTenantsAndOrders(tenantId)).toEqual({ tenants: 0, orders: 0 })
  })

  it("非 loopback 主機缺少或誤設 PUBLIC_APP_ORIGIN 時，POST /payment/checkout 在建單前 fail-closed 回 503 且不留孤兒訂單", async () => {
    const tenantId = fakeLineUserId()
    const signed = await signCheckoutLink(tenantId, testCheckoutSecret)
    const badOrigins: Array<string | undefined> = [
      undefined,
      "http://care.example.workers.dev",
      "https://care.example.workers.dev/subpath"
    ]
    for (const origin of badOrigins) {
      const res = await app.request(
        "https://worker.example.com/payment/checkout",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ ...signed, productId: "pack_100" }).toString()
        },
        { ...env, PUBLIC_APP_ORIGIN: origin }
      )
      expect(res.status, String(origin)).toBe(503)
      expect(await countTenantsAndOrders(tenantId)).toEqual({ tenants: 0, orders: 0 })
    }
  })

  it("CHECKOUT_LINK_SECRET 短於 32 bytes 時，GET／POST /payment/checkout 皆 fail-closed 回 503 且不寫入資料庫", async () => {
    const tenantId = fakeLineUserId()
    const signed = await signCheckoutLink(tenantId, testCheckoutSecret)
    const shortSecretEnv = { ...env, CHECKOUT_LINK_SECRET: "too-short-secret" }

    const getRes = await app.request(
      `http://localhost/payment/checkout?${new URLSearchParams({ ...signed }).toString()}`,
      {},
      shortSecretEnv
    )
    expect(getRes.status).toBe(503)

    const postRes = await app.request(
      "http://localhost/payment/checkout",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...signed, productId: "pack_100" }).toString()
      },
      shortSecretEnv
    )
    expect(postRes.status).toBe(503)
    expect(await countTenantsAndOrders(tenantId)).toEqual({ tenants: 0, orders: 0 })
  })
})
