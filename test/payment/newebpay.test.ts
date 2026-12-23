// 檔案用途：驗證藍新 adapter 的加解密、壓碼、建單參數與通知驗章／欄位過濾。
// 所在層：test/payment，保護 src/payment/newebpay.ts；金鑰全是測試假值。
// 主要關聯：test/routes/payment.test.ts 也用同一組假金鑰模擬藍新通知。

import { describe, expect, it } from "vitest"
import {
  encryptAES256CBC,
  decryptAES256CBC,
  computeTradeSha,
  createNewebPayTrade,
  verifyNewebPayNotification
} from "../../src/payment/newebpay"
import type { Env } from "../../src/config/env"

describe("NewebPay Payment Service Module", () => {
  const testKey = "12345678901234567890123456789012" // 32 bytes key
  const testIv = "1234567890123456" // 16 bytes iv

  it("應正確進行 AES-256-CBC 加密與解密", async () => {
    const plainText = "MerchantID=TEST123456&Amt=50&ItemDesc=CareBot"
    const encryptedHex = await encryptAES256CBC(plainText, testKey, testIv)
    expect(encryptedHex).toBeDefined()
    expect(typeof encryptedHex).toBe("string")

    const decryptedText = await decryptAES256CBC(encryptedHex, testKey, testIv)
    expect(decryptedText).toBe(plainText)
  })

  it("應正確計算 SHA-256 交易壓碼 (TradeSha)", async () => {
    const tradeInfo = "AE1234567890"
    const sha = await computeTradeSha(tradeInfo, testKey, testIv)
    expect(sha).toBeDefined()
    expect(sha.length).toBe(64) // SHA-256 hex string is 64 chars
  })

  it("建立藍新交易物件應填入預設規格與正確 Version 2.0", async () => {
    const mockEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      NEWEBPAY_MERCHANT_ID: "TEST_M123",
      NEWEBPAY_HASH_KEY: testKey,
      NEWEBPAY_HASH_IV: testIv
    }

    const trade = await createNewebPayTrade(
      {
        orderId: "ORD_123456",
        tenantId: "group_abc",
        amount: 50,
        itemDesc: "Pro Subscription"
      },
      mockEnv,
      "https://example.com"
    )

    expect(trade.MerchantID).toBe("TEST_M123")
    expect(trade.Version).toBe("2.0")
    expect(trade.TradeInfo).toBeDefined()
    expect(trade.TradeSha).toBeDefined()
  })

  it("未設定 NEWEBPAY_HASH_KEY 或 HASH_IV 時應直接拋出 Error", async () => {
    const unconfiguredEnv: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key"
    }

    await expect(
      createNewebPayTrade(
        {
          orderId: "ORD_123456",
          tenantId: "group_abc",
          amount: 50,
          itemDesc: "Pro Subscription"
        },
        unconfiguredEnv,
        "https://example.com"
      )
    ).rejects.toThrow(
      "NEWEBPAY_MERCHANT_ID, NEWEBPAY_HASH_KEY, or NEWEBPAY_HASH_IV is not configured"
    )
  })
})

describe("verifyNewebPayNotification", () => {
  const testKey = "12345678901234567890123456789012"
  const testIv = "1234567890123456"

  const sign = async (payload: unknown) => {
    const tradeInfo = await encryptAES256CBC(JSON.stringify(payload), testKey, testIv)
    return { TradeInfo: tradeInfo, TradeSha: await computeTradeSha(tradeInfo, testKey, testIv) }
  }

  it("驗章通過後只取出入帳需要的欄位，卡號、IP 與授權碼在這一層就被丟掉", async () => {
    const body = await sign({
      Status: "SUCCESS",
      Message: "授權成功",
      Result: {
        MerchantID: "TEST_M123",
        Amt: 30,
        TradeNo: "TRADE_1",
        MerchantOrderNo: "ORD_1",
        PaymentType: "CREDIT",
        Card6No: "400022",
        Card4No: "1111",
        IP: "203.0.113.1",
        Auth: "123456"
      }
    })

    const result = await verifyNewebPayNotification(body, testKey, testIv)
    expect(result).toEqual({
      ok: true,
      notification: {
        status: "SUCCESS",
        merchantOrderNo: "ORD_1",
        tradeNo: "TRADE_1",
        amount: 30,
        paymentType: "CREDIT"
      }
    })
    expect(JSON.stringify(result)).not.toContain("400022")
  })

  it("TradeSha 不符時回 invalid_sha，且大小寫不影響正確的壓碼", async () => {
    const body = await sign({ Status: "SUCCESS", Result: { Amt: 10, MerchantOrderNo: "ORD_2" } })
    expect(
      await verifyNewebPayNotification({ ...body, TradeSha: "0".repeat(64) }, testKey, testIv)
    ).toEqual({
      ok: false,
      reason: "invalid_sha"
    })
    expect(
      (
        await verifyNewebPayNotification(
          { ...body, TradeSha: body.TradeSha.toLowerCase() },
          testKey,
          testIv
        )
      ).ok
    ).toBe(true)
  })

  it("缺少參數或壓碼正確但內容無法解密／解析時，分別回 missing_params 與 undecodable", async () => {
    expect(await verifyNewebPayNotification({}, testKey, testIv)).toEqual({
      ok: false,
      reason: "missing_params"
    })

    const garbage = "DEADBEEF"
    const garbageSha = await computeTradeSha(garbage, testKey, testIv)
    expect(
      await verifyNewebPayNotification(
        { TradeInfo: garbage, TradeSha: garbageSha },
        testKey,
        testIv
      )
    ).toEqual({ ok: false, reason: "undecodable" })

    const notJson = await encryptAES256CBC("not json", testKey, testIv)
    const notJsonSha = await computeTradeSha(notJson, testKey, testIv)
    expect(
      await verifyNewebPayNotification(
        { TradeInfo: notJson, TradeSha: notJsonSha },
        testKey,
        testIv
      )
    ).toEqual({ ok: false, reason: "undecodable" })
  })

  it("失敗回應的 Result 可能是空陣列，仍能讀出 Status 與頂層單號；非整數金額視為無效", async () => {
    const empty = await sign({ Status: "MPG03009", Message: "fail", Result: [] })
    const emptyResult = await verifyNewebPayNotification(empty, testKey, testIv)
    expect(emptyResult).toMatchObject({
      ok: true,
      notification: { status: "MPG03009", amount: null }
    })

    const weird = await sign({
      Status: "SUCCESS",
      Result: { Amt: "10.5", MerchantOrderNo: "ORD_3" }
    })
    const weirdResult = await verifyNewebPayNotification(weird, testKey, testIv)
    expect(weirdResult).toMatchObject({
      ok: true,
      notification: { amount: null, merchantOrderNo: "ORD_3" }
    })
  })

  it("建立交易時可指定 ClientBackURL，未指定則與 ReturnURL 相同", async () => {
    const env: Env = {
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "tok",
      GEMINI_API_KEY: "key",
      NEWEBPAY_MERCHANT_ID: "TEST_M123",
      NEWEBPAY_HASH_KEY: testKey,
      NEWEBPAY_HASH_IV: testIv
    }
    const withBack = await createNewebPayTrade(
      {
        orderId: "ORD_4",
        tenantId: "t",
        amount: 10,
        itemDesc: "pack",
        clientBackUrl: "https://example.com/back"
      },
      env,
      "https://example.com"
    )
    const withBackParams = new URLSearchParams(
      await decryptAES256CBC(withBack.TradeInfo, testKey, testIv)
    )
    expect(withBackParams.get("ClientBackURL")).toBe("https://example.com/back")
    expect(withBackParams.get("Amt")).toBe("10")

    const plain = await createNewebPayTrade(
      { orderId: "ORD_5", tenantId: "t", amount: 10, itemDesc: "pack" },
      env,
      "https://example.com"
    )
    const plainParams = new URLSearchParams(
      await decryptAES256CBC(plain.TradeInfo, testKey, testIv)
    )
    expect(plainParams.get("ClientBackURL")).toBe("https://example.com/payment/return")
  })
})
