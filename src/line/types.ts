// 檔案用途：LINE Messaging API webhook 事件的型別定義，以及解析後交給各流程使用的精簡事件形狀。
// 所在層：src/line，是 LINE 通道的共用型別層，不含任何邏輯。
// 主要關聯：src/line/eventParser.ts 產生這些型別，src/routes/webhook.ts 與 src/webhook/*Handler.ts 使用。

export interface LineTextMessage {
  type: "text"
  id: string
  text: string
}

export interface LineMessageEvent {
  type: "message"
  replyToken: string
  // LINE 對同一次事件重送時會帶同一個 webhookEventId，是扣量冪等鍵的來源。
  webhookEventId?: string
  // LINE 重送時為 true；只拿來在 log 區分「重送被擋」與「未標記的重複」，去重本身只看 webhookEventId。
  deliveryContext?: { isRedelivery?: boolean }
  source: {
    type: string
    userId?: string
    groupId?: string
    roomId?: string
  }
  message: LineTextMessage | { type: string; [key: string]: unknown }
}

export type LineEvent = LineMessageEvent | { type: string; [key: string]: unknown }

export interface LineWebhookBody {
  destination: string
  events: LineEvent[]
}

// 不分訊息種類（含貼圖、影片、檔案、位置）只取來源與 replyToken，給不需要訊息內容的判斷使用，
// 目前只有陌生人私訊的「請到群組使用」提示（Issue #115）。
export interface ParsedMessageSource {
  replyToken: string
  userId?: string
  groupId?: string
}

export interface ParsedTextEvent {
  replyToken: string
  eventId?: string
  isRedelivery?: boolean
  messageId: string
  userId?: string
  groupId?: string
  text: string
}

export interface ParsedAudioEvent {
  replyToken: string
  eventId?: string
  isRedelivery?: boolean
  userId?: string
  groupId?: string
  messageId: string
  durationMs?: number
}

export interface ParsedImageEvent {
  replyToken: string
  eventId?: string
  isRedelivery?: boolean
  userId?: string
  groupId?: string
  messageId: string
}

// 群組或多人聊天室首次拉入 bot（join 事件）；只保留非空的 groupId（或 roomId），
// 避免異常事件缺少群組識別時誤落入一對一私訊白名單判斷。
export interface ParsedJoinEvent {
  replyToken: string
  eventId?: string
  isRedelivery?: boolean
  groupId: string
}
