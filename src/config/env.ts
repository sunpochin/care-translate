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
  // Optional: 專用翻譯 API（Google Cloud Translation v2）基準對照用；caregiverTone 為 false，目前不會進正式流量。
  GOOGLE_TRANSLATE_API_KEY?: string
  ALLOWED_USER_IDS?: string
  ALLOWED_GROUP_IDS?: string
  EMERGENCY_CONTACT?: string
  ALERT_LINE_USER_ID?: string
  // 可選的非 LINE 備援告警通道（Slack／Discord 相容的 incoming webhook URL）。LINE 推播失敗或未設定時才送，
  // 因為告警與機器人共用 LINE token／月額度，LINE 壞掉時告警也會一起壞。URL 內含寫入權杖，必須用
  // `wrangler secret put` 設定，不可寫進 wrangler vars，也絕不可出現在 log。
  ALERT_WEBHOOK_URL?: string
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

  // 對外可見的 Worker origin（必須為純 HTTPS origin，無路徑或 query），用於組裝加值連結與藍新回呼網址；
  // 正式與 staging 都已在 wrangler.jsonc 明確設定（Issue #50）。付費開啟卻缺失或無效時 fail-closed
  // （/加值 不發連結、非本機 loopback 的 /payment/checkout 回 503），絕不退回假網域。
  PUBLIC_APP_ORIGIN?: string

  // 加值連結的 HMAC 簽章密鑰（Worker secret，見 src/payment/checkoutLink.ts）。刻意另立一把而不沿用
  // LINE_CHANNEL_SECRET：兩者用途、輪替時機都不同，共用會讓換 LINE 密鑰時順便讓所有加值連結失效，反之亦然。
  // optional 是因為推廣期 PAYMENTS_ENABLED 關閉時用不到；付費入口打開但沒設定時，/加值 不發連結、
  // /payment/checkout 回暫時無法使用（fail-closed），絕不退回成不驗章。
  CHECKOUT_LINK_SECRET?: string

  // 付費入口總開關（Issue #89）。藍新特店審核未過前一律關閉，過審後把同一個變數打開即可恢復原本的付款流程。
  // 型別是 string 而不是 boolean：wrangler vars 與 Worker secrets 傳進來的都是字串。
  PAYMENTS_ENABLED?: string

  // 翻譯金絲雀總開關（src/ops/canary.ts；誤報抑制修法見 TECHNICAL.md「翻譯金絲雀」）。
  // 預設視為開啟（沒設定、拼錯都當作開啟），要暫停金絲雀才需要明確寫 "false"／"0"，
  // 跟 PAYMENTS_ENABLED 的 fail-closed 方向相反：這裡關掉是暫時止吵，不是安全防線。
  CANARY_ENABLED?: string

  // 暫時性失敗（408／429／5xx／逾時／網路錯誤／熔斷開啟）連續幾次排程失敗才告警，預設 2 次（兩小時連續異常）。
  // 型別為 string 是因為 wrangler vars 與 Worker secrets 傳進來的都是字串。
  CANARY_FAILURE_THRESHOLD?: string

  // 極短窗對話上下文開關（僅存 Cloudflare KV、180 秒 TTL）。
  // 預設關閉（fail-closed），避免未經確認就改變正式環境翻譯 prompt 或額外讀寫 KV。
  SHORT_CONTEXT_ENABLED?: string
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

// fail-closed：只有明確寫 "true"／"1" 才啟用極短窗對話上下文，避免漏設或拼錯時意外把歷史短句送進外部模型。
export const isShortContextEnabled = (env: Env): boolean => {
  const raw = env.SHORT_CONTEXT_ENABLED?.trim().toLowerCase()
  return raw === "true" || raw === "1"
}
