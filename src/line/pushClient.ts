// 檔案用途：呼叫 LINE Messaging API Push 端點發送單筆文字推播（維運告警、加值入帳通知與低餘額提醒）。
// 所在層：src/line，是對外 LINE Push HTTP 傳輸薄層，不含業務節流或扣量邏輯。
// 主要關聯：被 src/ops/alert.ts、src/auth/quota.ts 與 src/routes/payment.ts 呼叫。

const LINE_PUSH_ENDPOINT = "https://api.line.me/v2/bot/message/push"

// 推播會出現在 checkQuota 降級與扣量後提醒路徑；若 LINE Push 端點卡住且沒有逾時，
// 會直接拖住 fail-open 翻譯流程直到 replyToken 過期。用 AbortController + setTimeout 方便假計時器確定性驗證。
export const LINE_PUSH_TIMEOUT_MS = 3_000

export const pushMessage = async (
  userId: string,
  text: string,
  channelAccessToken: string,
  timeoutMs: number = LINE_PUSH_TIMEOUT_MS
): Promise<boolean> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(LINE_PUSH_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${channelAccessToken}`
      },
      body: JSON.stringify({
        to: userId,
        messages: [{ type: "text", text }]
      }),
      signal: controller.signal
    })

    return response.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
