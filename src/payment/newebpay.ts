// 檔案用途：藍新金流 MPG v2.0 的加解密、驗章與通知解析 adapter，只處理協定格式，不決定價格也不碰資料庫。
// 所在層：src/payment，被 src/routes/payment.ts 的結帳、callback 與回傳頁使用。
// 主要關聯：金鑰來自 src/config/env.ts 的 NEWEBPAY_* secrets；全部使用 Web Crypto，可在 Cloudflare Workers 執行。

import type { Env } from "../config/env"

export interface NewebPayOrderPayload {
  orderId: string
  tenantId: string
  amount: number
  itemDesc: string
  returnUrl?: string
  notifyUrl?: string
  // 藍新付款頁「返回商店」按鈕的 GET 網址；帶上 orderId 讓回傳頁能查訂單狀態，而不是猜。
  clientBackUrl?: string
}

export interface NewebPayTradeParams {
  MerchantID: string
  TradeInfo: string
  TradeSha: string
  Version: string
}

// 輔助函式：將 Hex 字串轉為 Uint8Array
const hexToBytes = (hex: string): Uint8Array => {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

// 輔助函式：將 Uint8Array 轉為大寫 Hex 字串
const bytesToHex = (bytes: Uint8Array): string => {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()
}

// 使用 Web Crypto API 進行 AES-256-CBC 加密（相容 Cloudflare Workers 邊緣執行環境）
export const encryptAES256CBC = async (
  plainText: string,
  keyStr: string,
  ivStr: string
): Promise<string> => {
  const encoder = new TextEncoder()
  const keyData = encoder.encode(keyStr)
  const ivData = encoder.encode(ivStr)

  const cryptoKey = await crypto.subtle.importKey("raw", keyData, { name: "AES-CBC" }, false, [
    "encrypt"
  ])

  const encryptedBuffer = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: ivData },
    cryptoKey,
    encoder.encode(plainText)
  )

  return bytesToHex(new Uint8Array(encryptedBuffer))
}

// 使用 Web Crypto API 進行 AES-256-CBC 解密
export const decryptAES256CBC = async (
  cipherHex: string,
  keyStr: string,
  ivStr: string
): Promise<string> => {
  const encoder = new TextEncoder()
  const keyData = encoder.encode(keyStr)
  const ivData = encoder.encode(ivStr)
  const cipherBytes = hexToBytes(cipherHex)

  const cryptoKey = await crypto.subtle.importKey("raw", keyData, { name: "AES-CBC" }, false, [
    "decrypt"
  ])

  const decryptedBuffer = await crypto.subtle.decrypt(
    { name: "AES-CBC", iv: ivData },
    cryptoKey,
    cipherBytes
  )

  return new TextDecoder().decode(decryptedBuffer)
}

// 依據藍新金流規範計算 SHA-256 交易壓碼 (TradeSha)
export const computeTradeSha = async (
  tradeInfo: string,
  keyStr: string,
  ivStr: string
): Promise<string> => {
  const rawString = `HashKey=${keyStr}&${tradeInfo}&HashIV=${ivStr}`
  const encoder = new TextEncoder()
  const hashBuffer = await crypto.subtle.digest("SHA-256", encoder.encode(rawString))
  return bytesToHex(new Uint8Array(hashBuffer))
}

// 藍新付款頁的有效秒數（MPG 的 TradeLimit，藍新允許 60～900 秒）。每月加值上限（Issue #117）只讓
// 未付款訂單佔住額度 30 分鐘（src/billing/topUpCap.ts 的 PENDING_ORDER_HOLD_MINUTES）；付款頁若不會過期，
// 使用者可以把舊付款頁放著，等它掉出保留時間後再開新單，兩張一起付就繞過上限。取藍新上限 900 秒（15 分鐘），
// 讓信用卡付款頁一定在保留時間內失效。ATM／超商代碼取號後的繳費期限不受這個參數限制，見 TECHNICAL.md「已知缺口」。
export const NEWEBPAY_TRADE_LIMIT_SECONDS = 900

// 建立藍新金流交易加密資料 (TradeInfo & TradeSha)
export const createNewebPayTrade = async (
  payload: NewebPayOrderPayload,
  env: Env,
  baseUrl: string
): Promise<NewebPayTradeParams> => {
  const merchantId = env.NEWEBPAY_MERCHANT_ID
  const hashKey = env.NEWEBPAY_HASH_KEY
  const hashIv = env.NEWEBPAY_HASH_IV

  if (!merchantId || !hashKey || !hashIv) {
    throw new Error(
      "NEWEBPAY_MERCHANT_ID, NEWEBPAY_HASH_KEY, or NEWEBPAY_HASH_IV is not configured"
    )
  }

  const timeStamp = Math.floor(Date.now() / 1000)
  const returnUrl = payload.returnUrl ?? `${baseUrl}/payment/return`
  const notifyUrl = payload.notifyUrl ?? `${baseUrl}/payment/callback`

  // 組裝藍新標準 URL-encoded 參數字串
  const params = new URLSearchParams({
    MerchantID: merchantId,
    RespondType: "JSON",
    TimeStamp: String(timeStamp),
    Version: "2.0",
    MerchantOrderNo: payload.orderId,
    Amt: String(payload.amount),
    ItemDesc: payload.itemDesc,
    ReturnURL: returnUrl,
    NotifyURL: notifyUrl,
    ClientBackURL: payload.clientBackUrl ?? returnUrl,
    Email: "customer@example.com",
    LoginType: "0",
    TradeLimit: String(NEWEBPAY_TRADE_LIMIT_SECONDS)
  })

  const tradeInfo = await encryptAES256CBC(params.toString(), hashKey, hashIv)
  const tradeSha = await computeTradeSha(tradeInfo, hashKey, hashIv)

  return {
    MerchantID: merchantId,
    TradeInfo: tradeInfo,
    TradeSha: tradeSha,
    Version: "2.0"
  }
}

// 只保留入帳與對帳需要的欄位。藍新的 Result 還有 Card6No／Card4No、IP、授權碼等，
// 在這裡就丟掉，route 與資料庫從一開始就拿不到卡號，而不是靠「記得不要存」。
export interface NewebPayNotification {
  // "SUCCESS" 或藍新錯誤碼（例如 MPG03009）
  status: string
  merchantOrderNo: string | null
  tradeNo: string | null
  amount: number | null
  paymentType: string | null
}

export type NewebPayNotificationResult =
  | { ok: true; notification: NewebPayNotification }
  | { ok: false; reason: "missing_params" | "invalid_sha" | "undecodable" }

// 兩段壓碼長度相同時逐字比對到底，避免用 === 提早結束洩漏比對進度。
const constantTimeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

const readString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null

const readAmount = (value: unknown): number | null => {
  // 藍新 JSON 的 Amt 是數字，但保守接受數字字串；非整數或負數一律視為無效，交由 route 判定金額不符。
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null
}

// 驗證 TradeSha 後才解密；任何一步失敗都回 ok: false，route 不需要自己 try/catch 解析細節。
export const verifyNewebPayNotification = async (
  body: Record<string, unknown>,
  hashKey: string,
  hashIv: string
): Promise<NewebPayNotificationResult> => {
  const tradeInfo = readString(body.TradeInfo)
  const tradeSha = readString(body.TradeSha)
  if (!tradeInfo || !tradeSha) return { ok: false, reason: "missing_params" }

  const expectedSha = await computeTradeSha(tradeInfo, hashKey, hashIv)
  if (!constantTimeEqual(tradeSha.toUpperCase(), expectedSha)) {
    return { ok: false, reason: "invalid_sha" }
  }

  try {
    const decrypted = await decryptAES256CBC(tradeInfo, hashKey, hashIv)
    const parsed = JSON.parse(decrypted) as Record<string, unknown>
    // 正常回應把交易資料包在 Result；少數錯誤回應 Result 會是空陣列，這時只剩 Status 可用。
    const result =
      parsed.Result && typeof parsed.Result === "object" && !Array.isArray(parsed.Result)
        ? (parsed.Result as Record<string, unknown>)
        : {}
    const status = readString(parsed.Status)
    if (!status) return { ok: false, reason: "undecodable" }

    return {
      ok: true,
      notification: {
        status,
        merchantOrderNo: readString(result.MerchantOrderNo) ?? readString(parsed.MerchantOrderNo),
        tradeNo: readString(result.TradeNo),
        amount: readAmount(result.Amt),
        paymentType: readString(result.PaymentType)
      }
    }
  } catch {
    return { ok: false, reason: "undecodable" }
  }
}
