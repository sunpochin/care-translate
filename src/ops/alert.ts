// 檔案用途：把維運告警統一成一則 LINE 推播給開發者，並回報這則告警是否真的送達。
// 所在層：src/ops，是全專案唯一的告警出口；與 src/ops/canary.ts（主動偵測）並列。
// 主要關聯：包裝 src/line/pushClient.ts，收件人由 Env 的 ALERT_LINE_USER_ID 指定（未設定即不送）；
// 呼叫端包含三條 webhook handler 的 catch、src/webhook/replyWithAlert.ts、
// src/translate/providerRouter.ts、src/routes/payment.ts 與 src/ops/canary.ts。

import type { Env } from "../config/env"
import { pushMessage } from "../line/pushClient"
import { safeLog } from "../privacy/logGuard"

// 回傳「這則告警是否真的送到」。多數呼叫端（webhook 的 catch）不在意結果，忽略即可；
// 但會依告警結果做決策的呼叫端（src/ops/canary.ts 的去重）必須拿得到，
// 否則會把「送不出去」誤當成「已通知」而靜音——見 Codex review on #84。
export const sendAlert = async (summary: string, env: Env): Promise<boolean> => {
  if (!env.ALERT_LINE_USER_ID) return false

  try {
    const sent = await pushMessage(
      env.ALERT_LINE_USER_ID,
      `⚠️ indo-tw-translate-bot 告警\n${summary}`,
      env.LINE_CHANNEL_ACCESS_TOKEN
    )
    safeLog({ type: "alert_sent", status: sent ? 200 : 500 })
    return sent
  } catch {
    safeLog({ type: "alert_send_failed" })
    return false
  }
}

export const ALERT_THROTTLE_SECONDS = 15 * 60
const ALERT_THROTTLE_KEY_PREFIX = "alert-throttle:"

// 給「每則訊息都可能觸發」的告警用（例如 D1 缺表時每一則翻譯都會失敗）：
// 不節流的話，一次故障就會用 Push API 把 LINE 官方帳號的月訊息額度燒光，之後真正要人工處理的告警反而發不出去。
// 同一個 throttleKey 在視窗內只送一則。只有「真的送達」才寫節流鍵，理由同 canary.ts：
// 送不出去卻記成已告警，會把接下來整個視窗的告警都靜音。
// 讀不到 KV 時寧可多送也不要靜音；金流這類每一筆都要人工處理的告警不要走這支。
export const sendThrottledAlert = async (
  throttleKey: string,
  summary: string,
  env: Env
): Promise<boolean> => {
  const key = `${ALERT_THROTTLE_KEY_PREFIX}${throttleKey}`
  if (env.BOT_KV) {
    try {
      if ((await env.BOT_KV.get(key)) === "1") {
        safeLog({ type: "alert_throttled", detail: throttleKey })
        return false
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
  return delivered
}
