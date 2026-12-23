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
