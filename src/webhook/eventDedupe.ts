// 檔案用途：以 LINE webhookEventId 做「同一事件只處理一次」的去重，避免 LINE 重送讓同一則訊息再叫一次模型。
// 所在層：src/webhook，由 src/routes/webhook.ts 在授權通過後、背景處理開始前呼叫；不含翻譯或扣量邏輯。
// 主要關聯：用 Env.BOT_KV 存短效標記；扣量本身的冪等仍由 src/billing/metering.ts 的帳本冪等鍵負責，本檔只省模型成本。

import type { Env } from "../config/env"
import { safeLog } from "../privacy/logGuard"

export const WEBHOOK_EVENT_KEY_PREFIX = "webhook-event:"
// 24 小時遠長於 LINE 重送視窗，又短到不會讓 KV 長期堆積；KV 的 TTL 下限是 60 秒，這個值安全落在範圍內。
export const WEBHOOK_EVENT_TTL_SECONDS = 24 * 60 * 60

export interface DedupeTarget {
  eventId?: string
  isRedelivery?: boolean
}

// 回傳 true 代表這個事件應該被處理。
// 執行順序刻意是「先寫標記、再處理」：
// - 路由先回 200 再背景處理，背景處理崩潰本來就不會觸發 LINE 重送，所以先標記不會讓原本會被重送救回的訊息遺失；
// - 反過來「處理完才標記」時，重送若在第一次處理還沒結束前抵達（正是回應逾時的情境），兩邊都查不到標記，模型會被叫兩次。
// 代價：KV 寫入後 isolate 在處理前就被終止的極少數情況，該則訊息不會被重送補救；相較重複付模型錢，這個取捨可接受。
// KV 是最終一致，跨據點同時抵達的兩次投遞仍可能都放行；LINE 重送間隔遠大於 KV 傳播時間，這裡不追求嚴格 exactly-once。
export const claimWebhookEvent = async (target: DedupeTarget, env: Env): Promise<boolean> => {
  // 沒有 webhookEventId（舊格式或測試 payload）就無從去重，照常處理，不能因此吞掉訊息。
  if (!target.eventId) return true

  // fail-open：KV 沒綁定或暫時故障時照常處理。去重只是省成本，不是安全邊界，
  // 因為 KV 出問題就讓看護收不到翻譯，代價遠大於偶爾多付一次模型費用。
  if (!env.BOT_KV) {
    safeLog({ type: "webhook_event_dedupe_unavailable", detail: "no_kv_binding" })
    return true
  }

  const key = `${WEBHOOK_EVENT_KEY_PREFIX}${target.eventId}`
  try {
    if ((await env.BOT_KV.get(key)) !== null) {
      // log 不帶 eventId 或任何使用者 ID：只需知道「擋下幾次、是否為 LINE 標記的重送」就足以觀察成效。
      safeLog({
        type: "webhook_event_duplicate_skipped",
        detail: target.isRedelivery ? "redelivery" : "unflagged"
      })
      return false
    }
    await env.BOT_KV.put(key, "1", { expirationTtl: WEBHOOK_EVENT_TTL_SECONDS })
    return true
  } catch {
    safeLog({ type: "webhook_event_dedupe_unavailable", detail: "kv_error" })
    return true
  }
}

// 把去重包在背景任務裡，而不是在回 200 之前 await：KV 往返會拖慢 webhook 回應，
// 回應變慢正是 LINE 判定逾時、觸發重送的原因，等於在製造自己要擋的問題。
export const runOncePerWebhookEvent = async (
  target: DedupeTarget,
  env: Env,
  task: () => Promise<void>
): Promise<void> => {
  if (!(await claimWebhookEvent(target, env))) return
  await task()
}
