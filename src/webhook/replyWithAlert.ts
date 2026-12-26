// 檔案用途：把「記錄回覆開始 → 呼叫 LINE Reply → 記錄回覆結果 → 失敗時告警」這組固定順序收斂成共用函式。
// 所在層：src/webhook，是三條 handler 與指令分派共用的回覆輔助層，不含任何業務判斷。
// 主要關聯：包裝 src/line/replyClient.ts，並使用 src/privacy/logGuard.ts 與 src/ops/alert.ts。

import type { Env } from "../config/env"
import { replyMessage, replyFlexMessage } from "../line/replyClient"
import { safeLog } from "../privacy/logGuard"
import { sendThrottledAlert } from "../ops/alert"

type QuickReplyItems = Parameters<typeof replyMessage>[3]

// 回覆失敗多半是 LINE token／服務層級的問題，會讓之後每一則回覆都失敗，所以必須節流，否則一次故障就洗版並燒光推播額度。
// 以 alertReason 分鍵：呼叫端傳入的都是程式內的固定字串（如「回覆使用者失敗（文字訊息）」），集合有限，
// 不同功能各自至少通知一次；呼叫端不可把使用者內容放進 alertReason。
const alertReplyFailed = (alertReason: string, env: Env): Promise<boolean> =>
  sendThrottledAlert(`reply-failed:${alertReason}`, alertReason, env)

// 回傳 sent 而不是直接吞掉：扣量必須只在「真的回覆成功」時才進行，呼叫端需要這個結果。
// 注意額度不足的婉拒訊息「不」走這裡：那條路徑刻意不寫 line_reply_start／webhook_reply_sent，也不告警。
export const replyTextWithAlert = async (
  replyToken: string,
  text: string,
  env: Env,
  alertReason: string,
  quickReplyItems?: QuickReplyItems
): Promise<boolean> => {
  safeLog({ type: "line_reply_start" })
  const sent = await replyMessage(replyToken, text, env.LINE_CHANNEL_ACCESS_TOKEN, quickReplyItems)
  safeLog({ type: "webhook_reply_sent", status: sent ? 200 : 500 })
  if (!sent) await alertReplyFailed(alertReason, env)
  return sent
}

export const replyFlexWithAlert = async (
  replyToken: string,
  altText: string,
  flexContents: Record<string, unknown>,
  env: Env,
  alertReason: string
): Promise<boolean> => {
  safeLog({ type: "line_reply_start" })
  const sent = await replyFlexMessage(
    replyToken,
    altText,
    flexContents,
    env.LINE_CHANNEL_ACCESS_TOKEN
  )
  safeLog({ type: "webhook_reply_sent", status: sent ? 200 : 500 })
  if (!sent) await alertReplyFailed(alertReason, env)
  return sent
}
