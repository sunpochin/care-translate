// 檔案用途：處理 LINE 群組或多人聊天室首次拉入 bot（join 事件），回覆雙語新手引導 Flex 卡而不碰 D1 或扣額度。
// 所在層：src/webhook，被 src/routes/webhook.ts 在群組白名單與 webhookEventId 去重之後呼叫。
// 主要關聯：使用 src/line/replyClient.ts 的 replyFlexMessage、src/line/flexMessage.ts 的 buildGroupJoinWelcomeFlexContainer 與 src/privacy/logGuard.ts。

import type { Env } from "../config/env"
import type { ParsedJoinEvent } from "../line/types"
import { replyFlexMessage } from "../line/replyClient"
import { buildGroupJoinWelcomeFlexContainer } from "../line/flexMessage"
import { safeLog } from "../privacy/logGuard"

export const GROUP_JOIN_WELCOME_ALT_TEXT =
  "歡迎加入好溝通翻譯：直接傳送中文或印尼文文字、語音即可自動翻譯 / Selamat datang: kirim pesan teks atau suara Mandarin/Indonesia untuk terjemahan otomatis"

// 與 sendGroupOnlyHint 維持相同錯誤邊界：
// - 歡迎卡屬非關鍵引導，不應因暫時性失敗推播 Push API 告警吵醒管理者；
// - 放在 waitUntil 內的 promise 必須自行吞掉例外並留 log，避免變成未處理的 rejection；
// - 不讀寫 D1，避免只拉入卻未曾發言的群組產生空租戶列。
export const processJoinEvent = async (event: ParsedJoinEvent, env: Env): Promise<void> => {
  try {
    const sent = await replyFlexMessage(
      event.replyToken,
      GROUP_JOIN_WELCOME_ALT_TEXT,
      buildGroupJoinWelcomeFlexContainer(),
      env.LINE_CHANNEL_ACCESS_TOKEN
    )
    safeLog({ type: "group_join_welcome_sent", status: sent ? 200 : 500 })
  } catch {
    safeLog({ type: "group_join_welcome_failed" })
  }
}
