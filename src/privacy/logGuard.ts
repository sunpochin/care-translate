// 檔案用途：production log 的唯一出口與個資遮罩工具，確保 log 只帶事件類型、狀態碼與去識別化的 metadata。
// 所在層：src/privacy，是所有模組共用的隱私邊界層，不依賴任何業務模組。
// 主要關聯：webhook、auth/quota、gemini/openai client、付款路由都透過 safeLog 寫 log；
//         含 LINE userId／groupId 的欄位必須先經過 maskLineId 再放進 detail。

export interface SafeLogEvent {
  type: string
  status?: number
  detail?: string
  timestamp?: string
}

export const safeLog = (event: SafeLogEvent): void => {
  console.log(
    JSON.stringify({
      ...event,
      timestamp: event.timestamp ?? new Date().toISOString()
    })
  )
}

// 短於這個長度的 ID 不顯示尾碼：真實 LINE ID 是 33 字元，短字串多半是測試或異常值，
// 留尾碼等於幾乎整串印出來，遮罩就失去意義。
const MIN_LENGTH_FOR_SUFFIX = 9
const VISIBLE_SUFFIX_LENGTH = 4

// LINE userId／groupId／roomId 是可長期追蹤到特定看護或家庭的 operational identifier，
// 而 Cloudflare log 會被匯出、截圖、貼進 issue，所以 log 只留「類型前綴（U／C／R）＋末四碼」：
// 足以在同一段 wrangler tail 裡對照是不是同一個人／群組，但無法反推回完整 ID 拿去呼叫 LINE API。
// 刻意不用 hash：無 salt 的 hash 對已知 ID 可直接比對，加 salt 又要多管一把 secret，對 debug 用途過重。
export const maskLineId = (id: string | undefined | null): string | undefined => {
  if (!id) return undefined
  const prefix = id.charAt(0)
  if (id.length < MIN_LENGTH_FOR_SUFFIX) return `${prefix}***`
  return `${prefix}***${id.slice(-VISIBLE_SUFFIX_LENGTH)}`
}
