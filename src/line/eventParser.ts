// 檔案用途：把 LINE webhook body 解析成各流程需要的精簡事件（文字、語音、照片，以及不分種類的訊息來源）。
// 所在層：src/line，是 LINE 通道的解析層，只做形狀轉換，不判斷白名單也不呼叫任何 API。
// 主要關聯：型別定義在 src/line/types.ts；src/routes/webhook.ts 是唯一的呼叫端。

import type {
  LineEvent,
  LineWebhookBody,
  ParsedAudioEvent,
  ParsedImageEvent,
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

export const parseTextEvents = (body: LineWebhookBody): ParsedTextEvent[] => {
  return body.events
    .filter((event) => isMessageEventOfType(event, "text"))
    .map((event) => {
      const messageEvent = event as {
        replyToken: string
        webhookEventId?: string
        source: { userId?: string; groupId?: string; roomId?: string }
        message: { id: string; text: string }
      }
      return {
        replyToken: messageEvent.replyToken,
        messageId: messageEvent.message.id,
        userId: messageEvent.source.userId,
        groupId: extractGroupId(messageEvent.source),
        text: messageEvent.message.text,
        ...(messageEvent.webhookEventId ? { eventId: messageEvent.webhookEventId } : {})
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
        source: { userId?: string; groupId?: string; roomId?: string }
        message: { id: string; duration?: number }
      }
      return {
        replyToken: messageEvent.replyToken,
        userId: messageEvent.source.userId,
        groupId: extractGroupId(messageEvent.source),
        messageId: messageEvent.message.id,
        ...(messageEvent.webhookEventId ? { eventId: messageEvent.webhookEventId } : {}),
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
        source: { userId?: string; groupId?: string; roomId?: string }
        message: { id: string }
      }
      return {
        replyToken: messageEvent.replyToken,
        userId: messageEvent.source.userId,
        groupId: extractGroupId(messageEvent.source),
        messageId: messageEvent.message.id,
        ...(messageEvent.webhookEventId ? { eventId: messageEvent.webhookEventId } : {})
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
