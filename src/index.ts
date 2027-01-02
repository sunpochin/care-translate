// 檔案用途：Worker 進入點，組裝 HTTP 路由，並掛上 cron 觸發的金絲雀監控。
// 所在層：repository 的 main（見 wrangler.jsonc），是 fetch 與 scheduled 兩種觸發方式的唯一入口。
// 主要關聯：路由在 src/routes/；排程工作在 src/ops/canary.ts，cron 時間設定在 wrangler.jsonc 的 triggers。

import { Hono } from "hono"
import type { Env } from "./config/env"
import { webhookRoute } from "./routes/webhook"
import { healthRoute } from "./routes/health"
import { paymentRoute } from "./routes/payment"
import { securityHeadersMiddleware } from "./routes/securityHeaders"
import { runTranslationCanary } from "./ops/canary"

const app = new Hono<{ Bindings: Env }>()

// 在掛載路由前套用全站安全回應標頭，涵蓋健康檢查、Webhook 與付款 HTML 頁面。
app.use("*", securityHeadersMiddleware)
app.route("/", webhookRoute)
app.route("/", healthRoute)
app.route("/", paymentRoute)

// 排程只做金絲雀，而且刻意不經過 LINE webhook：看護端不會看到任何金絲雀訊息，
// 也不會有人被扣量（不帶 tenantId，不呼叫 meterUsage）。
// 用 waitUntil 包住是沿用 POSTMORTEM 那次的教訓：不要讓外部 API 的耗時卡住觸發本身。
const scheduled = (_event: ScheduledController, env: Env, ctx: ExecutionContext): void => {
  ctx.waitUntil(runTranslationCanary(env))
}

// 刻意用 Object.assign 把 scheduled 掛回 Hono app，而不是改匯出 { fetch, scheduled } 物件：
// Cloudflare 只要求 default export 上有 fetch／scheduled，而 app 本身就帶著 fetch；
// 這樣 8 個測試檔沿用的 `app.request()` 完全不受影響，不必為了加排程去動既有測試。
export default Object.assign(app, { scheduled })
