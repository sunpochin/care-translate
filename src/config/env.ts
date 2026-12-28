// 檔案用途：集中定義 Cloudflare Worker 的 secrets、模型選項與服務 bindings。
// 所在層：src/config，供 webhook、配額與外部 API adapter 讀取執行環境設定。
// 主要關聯：wrangler.jsonc 提供非敏感 vars，API keys 則由 Worker secrets 注入。

export interface Env {
  LINE_CHANNEL_SECRET: string
  LINE_CHANNEL_ACCESS_TOKEN: string
  GEMINI_API_KEY: string
  GEMINI_MODEL?: string
  GEMINI_TEXT_MODEL?: string
  GEMINI_AUDIO_MODEL?: string
  GEMINI_PHOTO_MODEL?: string
  OPENAI_API_KEY?: string
  OPENAI_TEXT_MODEL?: string
  ALLOWED_USER_IDS?: string
  ALLOWED_GROUP_IDS?: string
  EMERGENCY_CONTACT?: string
  ALERT_LINE_USER_ID?: string
  // 無限使用額度的租戶 ID 名單 (逗號分隔 groupId 或 userId)
  UNLIMITED_TENANT_IDS?: string
  // 用於儲存最近影像的 KV 命名空間
  BOT_KV?: KVNamespace

  // 藍新金流 (NewebPay) 金鑰與閘網址設定
  NEWEBPAY_MERCHANT_ID?: string
  NEWEBPAY_HASH_KEY?: string
  NEWEBPAY_HASH_IV?: string
  NEWEBPAY_PAY_GATEWAY_URL?: string

  // 用於多租戶方案與翻譯額度控管的 D1 資料庫綁定
  DB?: D1Database

  // 對外可見的 Worker 網域，用於組裝 LINE 訊息裡的加值／付款連結；正式與 staging 都已在
  // wrangler.jsonc 明確設定（Issue #50），這裡的 optional 只是為了本機 `wrangler dev`／測試沒有
  // 對應設定檔時仍可運作；那種情況才會退回正式站網域，Cloudflare 上的兩個環境不會用到這個退回值。
  PUBLIC_APP_ORIGIN?: string

  // 付費入口總開關（Issue #89）。藍新特店審核未過前一律關閉，過審後把同一個變數打開即可恢復原本的付款流程。
  // 型別是 string 而不是 boolean：wrangler vars 與 Worker secrets 傳進來的都是字串。
  PAYMENTS_ENABLED?: string

  // 翻譯金絲雀總開關（src/ops/canary.ts；誤報抑制修法見 TECHNICAL.md「翻譯金絲雀」）。
  // 預設視為開啟（沒設定、拼錯都當作開啟），要暫停金絲雀才需要明確寫 "false"／"0"，
  // 跟 PAYMENTS_ENABLED 的 fail-closed 方向相反：這裡關掉是暫時止吵，不是安全防線。
  CANARY_ENABLED?: string

  // 暫時性失敗（429／5xx／逾時／網路錯誤）連續幾次排程失敗才告警，預設 2 次（兩小時連續異常）。
  // 型別為 string 是因為 wrangler vars 與 Worker secrets 傳進來的都是字串。
  CANARY_FAILURE_THRESHOLD?: string
}

export const DEFAULT_CANARY_FAILURE_THRESHOLD = 2

// fail-closed：只有明確寫 "true"／"1" 才算開啟，變數沒設定、拼錯或寫成 "false" 都當作關閉。
// 這裡刻意不做「有值就是開」的寬鬆解讀——寫成 fail-open 會在特店審核未過時把付款頁曝光出去，屬於合規風險。
export const isPaymentsEnabled = (env: Env): boolean => {
  const raw = env.PAYMENTS_ENABLED?.trim().toLowerCase()
  return raw === "true" || raw === "1"
}

// fail-open：沒設定就當作開啟，只有明確寫 "false"／"0" 才關閉。金絲雀只是監控，關掉不會曝露風險，
// 誤報吵人時要能立刻靜音，不該因為漏設變數就意外關掉監控。
export const isCanaryEnabled = (env: Env): boolean => {
  const raw = env.CANARY_ENABLED?.trim().toLowerCase()
  return raw !== "false" && raw !== "0"
}

// 只接受正整數；漏設、拼錯或寫成 0 時退回預設 2，避免誤設把抑制關掉或讓條件永遠不成立。
export const getCanaryFailureThreshold = (env: Env): number => {
  const raw = env.CANARY_FAILURE_THRESHOLD?.trim()
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_CANARY_FAILURE_THRESHOLD
  const parsed = Number(raw)
  return parsed >= 1 ? parsed : DEFAULT_CANARY_FAILURE_THRESHOLD
}
