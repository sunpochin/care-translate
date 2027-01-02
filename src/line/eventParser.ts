// 檔案用途：把 LINE webhook body 解析成各流程需要的精簡事件（文字、語音、照片、群組 join，以及不分種類的訊息來源）。
// 所在層：src/line，是 LINE 通道的解析層，只做形狀轉換，不判斷白名單也不呼叫任何 API。
// 主要關聯：型別定義在 src/line/types.ts；src/routes/webhook.ts 是唯一的呼叫端。

import type {
  LineEvent,
  LineWebhookBody,
  ParsedAudioEvent,
  ParsedImageEvent,
  ParsedJoinEvent,
  ParsedMessageSource,
  ParsedTextEvent
} from "./types"

const isMessageEventOfType = (event: LineEvent, messageType: string): boolean => {
  return (
    event.type === "message" &&
    "message" in event &&
    typeof event.message === "object" &&
    event.message !== null &&
    (event.message as { type?: string }).type === messageType
  )
}

const extractGroupId = (source: { groupId?: string; roomId?: string }): string | undefined => {
  return source.groupId ?? source.roomId
}

// isRedelivery 只在 LINE 標記為重送時才帶上，維持一般事件的形狀不變，下游與既有測試不必跟著改；
// 它只供去重 log 分類用，真正的去重鍵是 eventId（webhookEventId），見 src/webhook/eventDedupe.ts。
export const parseTextEvents = (body: LineWebhookBody): ParsedTextEvent[] => {
  return body.events
    .filter((event) => isMessageEventOfType(event, "text"))
    .map((event) => {
      const messageEvent = event as {
        replyToken: string
        webhookEventId?: string
        deliveryContext?: { isRedelivery?: boolean }
        source: { userId?: string; groupId?: string; roomId?: string }
        message: { id: string; text: string }
      }
      return {
        replyToken: messageEvent.replyToken,
        messageId: messageEvent.message.id,
        userId: messageEvent.source.userId,
        groupId: extractGroupId(messageEvent.source),
        text: messageEvent.message.text,
        ...(messageEvent.webhookEventId ? { eventId: messageEvent.webhookEventId } : {}),
        ...(messageEvent.deliveryContext?.isRedelivery ? { isRedelivery: true } : {})
      }
    })
}

export const parseAudioEvents = (body: LineWebhookBody): ParsedAudioEvent[] => {
  return body.events
    .filter((event) => isMessageEventOfType(event, "audio"))
    .map((event) => {
      const messageEvent = event as {
        replyToken: string
        webhookEventId?: string
        deliveryContext?: { isRedelivery?: boolean }
        source: { userId?: string; groupId?: string; roomId?: string }
        message: { id: string; duration?: number }
      }
      return {
        replyToken: messageEvent.replyToken,
        userId: messageEvent.source.userId,
        groupId: extractGroupId(messageEvent.source),
        messageId: messageEvent.message.id,
        ...(messageEvent.webhookEventId ? { eventId: messageEvent.webhookEventId } : {}),
        ...(messageEvent.deliveryContext?.isRedelivery ? { isRedelivery: true } : {}),
        ...(typeof messageEvent.message.duration === "number"
          ? { durationMs: messageEvent.message.duration }
          : {})
      }
    })
}

export const parseImageEvents = (body: LineWebhookBody): ParsedImageEvent[] => {
  return body.events
    .filter((event) => isMessageEventOfType(event, "image"))
    .map((event) => {
      const messageEvent = event as {
        replyToken: string
        webhookEventId?: string
        deliveryContext?: { isRedelivery?: boolean }
        source: { userId?: string; groupId?: string; roomId?: string }
        message: { id: string }
      }
      return {
        replyToken: messageEvent.replyToken,
        userId: messageEvent.source.userId,
        groupId: extractGroupId(messageEvent.source),
        messageId: messageEvent.message.id,
        ...(messageEvent.webhookEventId ? { eventId: messageEvent.webhookEventId } : {}),
        ...(messageEvent.deliveryContext?.isRedelivery ? { isRedelivery: true } : {})
      }
    })
}

// 不看訊息種類、只取來源：貼圖、影片、檔案、位置等沒有專屬流程的訊息，也要能被「請到群組使用」提示涵蓋，
// 否則陌生人第一則傳貼圖時 bot 仍然完全沒反應（Issue #115，Codex review）。
// 沒有 replyToken 的事件（理論上訊息事件都有）直接略過，因為提示只能用 Reply API 送。
export const parseMessageEventSources = (body: LineWebhookBody): ParsedMessageSource[] => {
  return body.events
    .filter((event) => event.type === "message" && typeof event.replyToken === "string")
    .map((event) => {
      const messageEvent = event as {
        replyToken: string
        source?: { userId?: string; groupId?: string; roomId?: string }
      }
      return {
        replyToken: messageEvent.replyToken,
        userId: messageEvent.source?.userId,
        groupId: extractGroupId(messageEvent.source ?? {})
      }
    })
}

// 只解析帶有非空 replyToken 與 groupId／roomId 的 join 事件：
// 少了群組識別或型別異常的欄位直接略過，避免在 waitUntil 前讓 maskLineId 拋 TypeError 或誤進一對一私訊授權路徑。
const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined

export const parseJoinEvents = (body: LineWebhookBody): ParsedJoinEvent[] => {
  const events: ParsedJoinEvent[] = []
  for (const event of body.events) {
    if (event.type !== "join") continue
    const replyToken = nonEmptyString(event.replyToken)
    if (!replyToken) continue

    const source =
      "source" in event && typeof event.source === "object" && event.source !== null
        ? event.source
        : undefined
    const rawGroupId = source && "groupId" in source ? nonEmptyString(source.groupId) : undefined
    const rawRoomId = source && "roomId" in source ? nonEmptyString(source.roomId) : undefined
    const groupId = rawGroupId ?? rawRoomId
    if (!groupId) continue

    const rawEventId = "webhookEventId" in event ? nonEmptyString(event.webhookEventId) : undefined
    const deliveryContext =
      "deliveryContext" in event &&
      typeof event.deliveryContext === "object" &&
      event.deliveryContext !== null
        ? event.deliveryContext
        : undefined
    const isRedelivery =
      deliveryContext !== undefined &&
      "isRedelivery" in deliveryContext &&
      deliveryContext.isRedelivery === true

    events.push({
      replyToken,
      groupId,
      ...(rawEventId ? { eventId: rawEventId } : {}),
      ...(isRedelivery ? { isRedelivery: true } : {})
    })
  }
  return events
}
