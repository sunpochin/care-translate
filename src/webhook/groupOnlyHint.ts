// 檔案用途：陌生人一對一私訊被使用者白名單擋下時，判斷要不要回一則「請到群組使用」的雙語提示，並負責送出。
// 所在層：src/webhook，路由層在分派到各流程之前對每個訊息事件呼叫；不翻譯、不查額度、不寫 D1。
// 主要關聯：沿用 src/auth/allowedUsers.ts 的判斷、src/line/replyClient.ts 送出、src/webhook/messages.ts 的文案（Issue #115）。

import type { Env } from "../config/env"
import { isUserAllowed } from "../auth/allowedUsers"
import { replyMessage } from "../line/replyClient"
import { safeLog } from "../privacy/logGuard"
import { GROUP_ONLY_HINT_MESSAGE } from "./messages"

export const shouldSendGroupOnlyHint = (
  event: { userId?: string; groupId?: string },
  env: Env
): boolean => {
  // 群組訊息一律不提示：群組開放時照常翻譯，被群組白名單擋下則是私人模式，兩種都不該收到私訊用的說明。
  if (event.groupId) return false
  // 路由層對「所有」訊息事件都會先問這裡（含貼圖等沒有專屬流程的訊息），所以白名單內的人必須在這裡排除。
  if (isUserAllowed(event.userId, env.ALLOWED_USER_IDS)) return false
  // 群組也上了白名單時，叫陌生人「拉進群組」一樣會被擋，提示反而是誤導。
  // 用 trim 判斷是否為空，與 src/auth/allowedGroups.ts 對「沒設定」的認定一致。
  if (env.ALLOWED_GROUP_IDS?.trim()) return false
  return true
}

// 刻意不節流、也不走 replyTextWithAlert：
// - Reply API 不計入 LINE 官方帳號的月訊息則數，也不呼叫任何模型，每則私訊回一次提示不會產生成本；
//   節流反而會讓第二則私訊又變回沉默，正是這個 issue 要消除的「以為壞掉」。
// - 送給陌生人的說明失敗不值得半夜推播告警給管理者，只留 log。
export const sendGroupOnlyHint = async (replyToken: string, env: Env): Promise<void> => {
  try {
    const sent = await replyMessage(
      replyToken,
      GROUP_ONLY_HINT_MESSAGE,
      env.LINE_CHANNEL_ACCESS_TOKEN
    )
    safeLog({ type: "group_only_hint_sent", status: sent ? 200 : 500 })
  } catch {
    // 放在 waitUntil 裡的 promise 拋錯只會變成未處理的 rejection，吞掉並記一筆就好。
    safeLog({ type: "group_only_hint_failed" })
  }
}
