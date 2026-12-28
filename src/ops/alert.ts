// 檔案用途：把維運告警統一送給開發者（LINE 推播為主、可選的非 LINE webhook 為備援），並回報這則告警是否真的送達。
// 所在層：src/ops，是全專案唯一的告警出口；與 src/ops/canary.ts（主動偵測）並列。
// 主要關聯：包裝 src/line/pushClient.ts，收件人由 Env 的 ALERT_LINE_USER_ID 指定；備援通道由 ALERT_WEBHOOK_URL 指定
// （兩者都未設定即不送）。呼叫端包含三條 webhook handler 的 catch、src/webhook/replyWithAlert.ts、
// src/translate/providerRouter.ts、src/auth/quota.ts（以上走 sendThrottledAlert）、
// src/routes/payment.ts 與 src/ops/canary.ts（以上刻意直接走 sendAlert）。

import type { Env } from "../config/env"
import { pushMessage } from "../line/pushClient"
import { safeLog } from "../privacy/logGuard"

const ALERT_PREFIX = "⚠️ indo-tw-translate-bot 告警"

// 維持與 pushClient 相同的 3 秒上限，但不從 pushClient 匯入常數，以免只 mock pushMessage 的既有路由測試缺具名匯出。
export const ALERT_DELIVERY_TIMEOUT_MS = 3_000

// 備援 webhook 的逾時：告警是在 webhook 背景工作或 cron 裡送的，對方卡住時不能把整個 Worker 執行拖到上限；
// 3 秒對 Discord／Slack 這類 webhook 綽綽有餘，送不到就當失敗，交給節流／金絲雀的「未送達會重試」語意處理。
export const ALERT_WEBHOOK_TIMEOUT_MS = 3_000
// Discord content 上限 2000 字元；告警摘要本來就短，截斷只是避免超長時整則被對方拒收。
const ALERT_WEBHOOK_MAX_CHARS = 1_900

// 統一驗證並解析備援 webhook URL（拒絕非 HTTPS、帳密與畸形網址），讓 hasAlertChannel 與 postWebhookAlert 行為一致。
const parseWebhookUrl = (raw?: string): URL | null => {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null
    return parsed
  } catch {
    return null
  }
}

// 只要任一有效通道有設定就算「有告警通道」；金絲雀用它判斷是否該記 channel_unconfigured。
export const hasAlertChannel = (env: Env): boolean =>
  Boolean(env.ALERT_LINE_USER_ID?.trim() || parseWebhookUrl(env.ALERT_WEBHOOK_URL))

// 外層再加一道硬性期限保護：就算底層被測試替換成未理會 AbortSignal 的實作，LINE 推播卡死也不會無限期拖住額度降級或備援切換。
const pushLineAlert = async (text: string, env: Env): Promise<boolean> => {
  if (!env.ALERT_LINE_USER_ID) return false

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeoutResult = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), ALERT_DELIVERY_TIMEOUT_MS)
    })
    const outcome = await Promise.race([
      pushMessage(
        env.ALERT_LINE_USER_ID,
        text,
        env.LINE_CHANNEL_ACCESS_TOKEN,
        ALERT_DELIVERY_TIMEOUT_MS
      ),
      timeoutResult
    ])
    if (outcome === "timeout") {
      safeLog({ type: "alert_send_timed_out" })
      return false
    }
    safeLog({ type: "alert_sent", status: outcome ? 200 : 500 })
    return outcome
  } catch {
    safeLog({ type: "alert_send_failed" })
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// 為什麼需要非 LINE 的備援：告警與機器人共用同一把 LINE channel token 與同一份月推播額度，
// 而最需要告警的時刻（token 過期／被撤、月額度用完）正好也是 LINE 推播必然失敗的時刻。
// 送出 { text, content } 兩個欄位：Slack 相容 webhook 讀 text、Discord 讀 content，未知欄位兩邊都會忽略，
// 這樣不需要再多一個「webhook 類型」設定。
// URL 本身含有寫入權杖，所以任何 log 都只記狀態碼，絕不記 URL。
const postWebhookAlert = async (text: string, env: Env): Promise<boolean> => {
  const rawUrl = env.ALERT_WEBHOOK_URL?.trim()
  if (!rawUrl) return false
  // 透過 new URL 驗證僅接受無帳密的 https 網址，並禁用 redirect 以避免 3xx 降級成 http 或跳轉至內部位址。
  const parsedUrl = parseWebhookUrl(rawUrl)
  if (!parsedUrl) {
    safeLog({ type: "alert_webhook_invalid_url" })
    return false
  }

  const body =
    text.length > ALERT_WEBHOOK_MAX_CHARS ? `${text.slice(0, ALERT_WEBHOOK_MAX_CHARS)}…` : text
  // 用 AbortController + setTimeout 而不是 AbortSignal.timeout：兩者在 Workers 都可用，
  // 但前者能被測試的假計時器控制，逾時行為才有辦法被測到。
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ALERT_WEBHOOK_TIMEOUT_MS)
  try {
    const response = await fetch(parsedUrl.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: body, content: body }),
      redirect: "error",
      signal: controller.signal
    })
    safeLog({
      type: response.ok ? "alert_webhook_sent" : "alert_webhook_failed",
      status: response.status
    })
    return response.ok
  } catch {
    safeLog({ type: "alert_webhook_failed" })
    return false
  } finally {
    clearTimeout(timer)
  }
}

// 回傳「這則告警是否真的送到（任一通道）」。多數呼叫端（webhook 的 catch）不在意結果，忽略即可；
// 但會依告警結果做決策的呼叫端（src/ops/canary.ts 的去重、sendThrottledAlert 的節流鍵）必須拿得到，
// 否則會把「送不出去」誤當成「已通知」而靜音——見 Codex review on #84。
// 備援是「LINE 沒送到才送」而不是每則都雙發：平常只收一則，避免同一事件在兩個地方各響一次；
// LINE 沒設定時 webhook 就成為唯一通道。
export const sendAlert = async (summary: string, env: Env): Promise<boolean> => {
  const text = `${ALERT_PREFIX}\n${summary}`
  if (await pushLineAlert(text, env)) return true
  return postWebhookAlert(text, env)
}
export const ALERT_THROTTLE_SECONDS = 15 * 60
const ALERT_THROTTLE_KEY_PREFIX = "alert-throttle:"

interface ThrottleAttemptOutcome {
  delivered: boolean
  alreadyThrottled: boolean
}

// 記錄同一個 isolate 內正在傳送中的節流告警：避免同一包 webhook 透過 waitUntil 併發進來時，
// 多筆事件都在第一筆推播寫入 KV 前讀到「尚未節流」，一口氣打出多則相同告警。
const inFlightThrottledAlerts = new Map<string, Promise<ThrottleAttemptOutcome>>()

// 給「每則訊息都可能觸發」的告警用（例如 D1 缺表時每一則翻譯都會失敗）：
// 不節流的話，一次故障就會用 Push API 把 LINE 官方帳號的月訊息額度燒光，之後真正要人工處理的告警反而發不出去。
// 同一個 throttleKey 在視窗內只送一則。只有「真的送達」才寫節流鍵，理由同 canary.ts：
// 送不出去卻記成已告警，會把接下來整個視窗的告警都靜音。
// 讀不到 KV 時寧可多送也不要靜音；金流這類每一筆都要人工處理的告警不要走這支。
// throttleKey 必須是有限集合（類別＋固定標籤），不可帶使用者內容或 ID，否則既會讓 KV 鍵無限成長、也會失去節流效果。
export const sendThrottledAlert = async (
  throttleKey: string,
  summary: string,
  env: Env
): Promise<boolean> => {
  if (!env.BOT_KV) return sendAlert(summary, env)

  const key = `${ALERT_THROTTLE_KEY_PREFIX}${throttleKey}`
  const existing = inFlightThrottledAlerts.get(key)
  if (existing) {
    const outcome = await existing
    if (outcome.alreadyThrottled || outcome.delivered) {
      safeLog({ type: "alert_throttled", detail: throttleKey })
    }
    return false
  }

  const attempt = (async (): Promise<ThrottleAttemptOutcome> => {
    if (env.BOT_KV) {
      try {
        if ((await env.BOT_KV.get(key)) === "1") {
          safeLog({ type: "alert_throttled", detail: throttleKey })
          return { delivered: false, alreadyThrottled: true }
        }
      } catch {
        safeLog({ type: "alert_throttle_read_failed" })
      }
    }

    const delivered = await sendAlert(summary, env)
    if (delivered && env.BOT_KV) {
      try {
        await env.BOT_KV.put(key, "1", { expirationTtl: ALERT_THROTTLE_SECONDS })
      } catch {
        safeLog({ type: "alert_throttle_write_failed" })
      }
    }
    return { delivered, alreadyThrottled: false }
  })()

  inFlightThrottledAlerts.set(key, attempt)
  try {
    const outcome = await attempt
    return outcome.delivered
  } finally {
    if (inFlightThrottledAlerts.get(key) === attempt) {
      inFlightThrottledAlerts.delete(key)
    }
  }
}
