// 檔案用途：向 LINE 查詢「某個人是不是某個群組／多人聊天室的成員」，只回傳是／否／不確定，不讀取也不保存對方的個人資料。
// 所在層：src/line，LINE Messaging API 的薄轉接層，與 pushClient.ts、replyClient.ts 並列。
// 主要關聯：被 src/auth/quota.ts 的 isOwnerGroup 呼叫，用來判斷「管理者本人在的群組」是否享有無限額度。

export type GroupMembership = "member" | "not_member" | "unknown"

export interface GroupMembershipResult {
  membership: GroupMembership
  // 只給 log 用的 HTTP 狀態；網路錯誤時沒有狀態碼。
  status?: number
}

// LINE 的群組 ID 以 C 開頭、多人聊天室以 R 開頭，兩者查成員的端點不同。
const memberProfileUrl = (chatId: string, userId: string): string | null => {
  const chat = encodeURIComponent(chatId)
  const user = encodeURIComponent(userId)
  if (chatId.startsWith("C")) return `https://api.line.me/v2/bot/group/${chat}/member/${user}`
  if (chatId.startsWith("R")) return `https://api.line.me/v2/bot/room/${chat}/member/${user}`
  return null
}

// 借用「取得群組成員個人檔案」這支 API 當成員檢查：200 代表在群組裡，404 代表不在。
// 刻意只看狀態碼、不讀回應內容：我們只需要「在不在」，不需要對方的名字或大頭貼。
// 只有明確的 200／404 才下結論，其他狀態（429、5xx、網路錯誤）一律回 unknown，交給呼叫端決定怎麼保守處理。
export const checkGroupMembership = async (
  chatId: string,
  userId: string,
  channelAccessToken: string
): Promise<GroupMembershipResult> => {
  const url = memberProfileUrl(chatId, userId)
  if (!url) return { membership: "unknown" }

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${channelAccessToken}` }
    })
    if (response.status === 200) return { membership: "member", status: 200 }
    if (response.status === 404) return { membership: "not_member", status: 404 }
    return { membership: "unknown", status: response.status }
  } catch {
    return { membership: "unknown" }
  }
}
