// 檔案用途：簽發與驗證 bot 發出的加值（checkout）連結簽章，並統一決定對外連結要用哪個網域。
// 所在層：src/payment，是付款入口的安全邊界小工具；只用 Web Crypto（crypto.subtle），可在 Worker runtime 與測試環境執行。
// 主要關聯：src/webhook/textCommands.ts 在 /加值 回覆時簽發連結，src/routes/payment.ts 的 /payment/checkout GET／POST
// 在碰 D1 之前驗章；密鑰來自 Worker secret CHECKOUT_LINK_SECRET（型別見 src/config/env.ts）。設計見 TECHNICAL.md
//「加值連結簽章與對外網域（checkout signed link）」。

import type { Env } from "../config/env"

// 連結有效 60 分鐘：LINE 卡片常常被看護晚一點才點開，太短會讓正常使用者一直拿到「已過期」；
// 但不能長期有效，否則連結被轉傳或外流後，別人可以長時間替這戶建 pending 單、佔住月加值上限。
export const CHECKOUT_LINK_TTL_SECONDS = 60 * 60

// 容許簽發端與驗證端時鐘的小誤差；只用在「exp 不得比 TTL 還遠」的上界檢查。
const CLOCK_SKEW_SECONDS = 60

// 簽章內容加上用途與版本前綴：就算日後同一把密鑰被拿去簽別的東西，也無法把那份簽章挪來當加值連結用；
// 版本號讓之後換格式時舊連結自然失效，而不是被誤判成新格式。
const SIGNATURE_CONTEXT = "care-translate/checkout-link/v1"

export type CheckoutLinkVerdict = "valid" | "missing" | "invalid" | "expired"

export interface CheckoutLinkParams {
  tenantId: string
  exp: string
  sig: string
}

const encoder = new TextEncoder()

const toBase64Url = (bytes: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")

// 解不開就回 null，而不是丟例外：竄改過的 sig 是預期中的輸入，應該走「無效連結」頁，不是 500。
// HMAC-SHA256 摘要固定 32 bytes，無 padding 的 base64url 長度必為 43 字元；先檢查長度可避免超長輸入耗費 CPU。
const fromBase64Url = (value: string): Uint8Array | null => {
  if (value.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "="
    const bytes = Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0))
    // 確保第 43 個字元的最後 2 個未使用 bit 為 0（規範編碼），避免同一個簽章有 4 種等價字串表示。
    return bytes.length === 32 && toBase64Url(bytes.buffer) === value ? bytes : null
  } catch {
    return null
  }
}

// 至少 32 bytes（對應 docs/payment/newebpay-prepaid.md 建議的 openssl rand -base64 32），
// 防止誤設 "dev"/"1234" 等短密鑰而被單一外流連結離線暴力破解。
export const MIN_CHECKOUT_LINK_SECRET_BYTES = 32

const importKey = (secret: string): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify"
  ])

// tenantId 與 exp 都要進簽章：只簽 tenantId 的話連結會永久有效；只簽 exp 的話可以把別戶的 id 換進來。
const signedMessage = (tenantId: string, exp: string): Uint8Array =>
  encoder.encode(`${SIGNATURE_CONTEXT}\n${tenantId}\n${exp}`)

// 密鑰沒設定、只有空白或長度不足 32 bytes 一律視為未設定：寧可整個加值入口暫停，
// 也不要用空字串或弱短密鑰當 HMAC 密鑰，否則任何人都能離線猜出合法簽章。
export const getCheckoutLinkSecret = (env: Env): string | null => {
  const secret = env.CHECKOUT_LINK_SECRET?.trim()
  return secret && encoder.encode(secret).byteLength >= MIN_CHECKOUT_LINK_SECRET_BYTES
    ? secret
    : null
}

// 對外連結（LINE 卡片、藍新 NotifyURL／ReturnURL）必須是合法且無路徑／查詢／帳密的 https origin。
// 回傳 null 讓呼叫端 fail-closed（避免誤填 http://、placeholder 或帶路徑網址時產生錯誤回調 URL）。
export const getPublicAppOrigin = (env: Env): string | null => {
  // 先去掉結尾斜線，避免 "https://host///" 因 pathname === "///" 被誤判失敗；子路徑仍會被 pathname !== "/" 擋下。
  const raw = env.PUBLIC_APP_ORIGIN?.trim().replace(/\/+$/, "")
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== "https:") return null
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null
    return url.origin
  } catch {
    return null
  }
}

export const signCheckoutLink = async (
  tenantId: string,
  secret: string,
  nowMs: number = Date.now()
): Promise<CheckoutLinkParams> => {
  const exp = String(Math.floor(nowMs / 1000) + CHECKOUT_LINK_TTL_SECONDS)
  const signature = await crypto.subtle.sign(
    "HMAC",
    await importKey(secret),
    signedMessage(tenantId, exp)
  )
  return { tenantId, exp, sig: toBase64Url(signature) }
}

export const buildSignedCheckoutUrl = async (
  origin: string,
  tenantId: string,
  secret: string,
  nowMs: number = Date.now()
): Promise<string> => {
  const params = await signCheckoutLink(tenantId, secret, nowMs)
  return `${origin}/payment/checkout?${new URLSearchParams({ ...params }).toString()}`
}

export const verifyCheckoutLink = async (
  params: { tenantId: string | null; exp: string | null; sig: string | null },
  secret: string,
  nowMs: number = Date.now()
): Promise<CheckoutLinkVerdict> => {
  const { tenantId, exp, sig } = params
  if (!tenantId || !exp || !sig) return "missing"
  // exp 只接受純數字秒數：擋掉 "1e10"、"  123" 這類 Number() 會接受、但簽章端絕不會產生的寫法。
  if (!/^\d{1,12}$/.test(exp)) return "invalid"
  const signature = fromBase64Url(sig)
  // HMAC-SHA256 固定 32 bytes；長度不對不必進 verify。長度本身不是秘密，提早回傳不會洩漏簽章內容。
  if (!signature || signature.length !== 32) return "invalid"

  // 用 crypto.subtle.verify 而不是自己算出簽章後用 === 比字串：verify 在 Workers／Node 都是常數時間比對，
  // 一般字串比對遇到第一個不同字元就提早結束，理論上可以靠回應時間一位一位猜出正確簽章。
  const ok = await crypto.subtle.verify(
    "HMAC",
    await importKey(secret),
    signature,
    signedMessage(tenantId, exp)
  )
  if (!ok) return "invalid"

  // 簽章驗過才看時間：未經驗證的 exp 不值得信任，先驗章可確保「已過期」只會回給真的由 bot 簽出的連結。
  if (!Number.isFinite(nowMs)) return "invalid"
  const nowSec = Math.floor(nowMs / 1000)
  const expSec = Number(exp)
  if (expSec < nowSec) return "expired"
  // 上界檢查是縱深防禦：正常簽出的 exp 不可能超過「現在 + TTL」，超過代表密鑰外流或 TTL 被調短前簽出的舊連結。
  if (expSec > nowSec + CHECKOUT_LINK_TTL_SECONDS + CLOCK_SKEW_SECONDS) return "invalid"
  return "valid"
}
