// 檔案用途：判斷一則 LINE 事件是否屬於被授權的使用者或群組，作為所有背景處理之前的唯一閘門。
// 所在層：src/webhook，被路由層在分派前呼叫，不負責翻譯或扣量。
// 主要關聯：使用 src/auth/allowedUsers.ts、src/auth/allowedGroups.ts 與 src/privacy/logGuard.ts。

import type { Env } from "../config/env"
import { isUserAllowed } from "../auth/allowedUsers"
import { isGroupAllowed } from "../auth/allowedGroups"
import { maskLineId, safeLog } from "../privacy/logGuard"

export const isEventAllowed = (event: { userId?: string; groupId?: string }, env: Env): boolean => {
  // 這三筆 log 每則訊息都會出現，是最容易把完整 LINE ID 擴散到 log 匯出的地方，因此一律遮罩。
  if (event.userId) {
    safeLog({ type: "user_message_received", detail: maskLineId(event.userId) })
  }

  if (event.groupId) {
    safeLog({ type: "group_message_received", detail: maskLineId(event.groupId) })
  }

  if (event.groupId) {
    // 若為群組訊息，僅驗證群組是否被允許，不限制發言者 user ID 必須在允許名單內
    if (!isGroupAllowed(event.groupId, env.ALLOWED_GROUP_IDS)) {
      safeLog({ type: "webhook_group_not_allowed", detail: maskLineId(event.groupId) })
      return false
    }
  } else {
    // 若為一對一訊息，發言者 user ID 必須在允許名單內
    if (!isUserAllowed(event.userId, env.ALLOWED_USER_IDS)) {
      safeLog({ type: "webhook_user_not_allowed" })
      return false
    }
  }

  return true
}
