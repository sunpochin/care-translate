// 檔案用途：驗證 LINE webhook body 解析成文字、語音、照片、群組 join 事件與不分種類訊息來源的形狀轉換。
// 所在層：test/line，只保護 src/line/eventParser.ts，不涉及白名單或任何 API 呼叫。
// 主要關聯：型別來自 src/line/types.ts；路由層的整合行為在 test/routes/webhook.test.ts。

import { describe, it, expect } from "vitest"
import {
  parseTextEvents,
  parseAudioEvents,
  parseImageEvents,
  parseJoinEvents,
  parseMessageEventSources
} from "../../src/line/eventParser"
import type { LineWebhookBody } from "../../src/line/types"

describe("parseTextEvents", () => {
  it("keeps only text message events", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "text", id: "m1", text: "你好" }
        },
        {
          type: "message",
          replyToken: "token-2",
          source: { type: "user", userId: "U123" },
          message: { type: "sticker", id: "m2" }
        },
        {
          type: "follow",
          replyToken: "token-3",
          source: { type: "user", userId: "U123" }
        }
      ]
    }

    const result = parseTextEvents(body)

    expect(result).toEqual([
      { replyToken: "token-1", messageId: "m1", userId: "U123", text: "你好" }
    ])
  })

  it("returns an empty array when there are no message events", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [{ type: "unfollow", source: { type: "user" } }]
    }

    const result = parseTextEvents(body)

    expect(result).toEqual([])
  })

  it("filters out image messages", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "image", id: "m1" }
        }
      ]
    }

    const result = parseTextEvents(body)

    expect(result).toEqual([])
  })

  it("keeps a text message even when the text is an empty string", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "text", id: "m1", text: "" }
        }
      ]
    }

    const result = parseTextEvents(body)

    expect(result).toEqual([{ replyToken: "token-1", messageId: "m1", userId: "U123", text: "" }])
  })

  it("extracts groupId for messages sent in a group chat", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "group", groupId: "G123", userId: "U123" },
          message: { type: "text", id: "m1", text: "你好" }
        }
      ]
    }

    const result = parseTextEvents(body)

    expect(result).toEqual([
      { replyToken: "token-1", messageId: "m1", userId: "U123", groupId: "G123", text: "你好" }
    ])
  })

  it("extracts roomId as groupId for messages sent in a multi-person chat", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "room", roomId: "R123", userId: "U123" },
          message: { type: "text", id: "m1", text: "你好" }
        }
      ]
    }

    const result = parseTextEvents(body)

    expect(result).toEqual([
      { replyToken: "token-1", messageId: "m1", userId: "U123", groupId: "R123", text: "你好" }
    ])
  })

  it("leaves groupId undefined for 1:1 chat messages", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "text", id: "m1", text: "你好" }
        }
      ]
    }

    const result = parseTextEvents(body)

    expect(result[0]!.groupId).toBeUndefined()
  })
})

describe("parseAudioEvents", () => {
  it("keeps only audio message events", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "audio", id: "m1" }
        },
        {
          type: "message",
          replyToken: "token-2",
          source: { type: "user", userId: "U123" },
          message: { type: "text", id: "m2", text: "你好" }
        }
      ]
    }

    const result = parseAudioEvents(body)

    expect(result).toEqual([{ replyToken: "token-1", userId: "U123", messageId: "m1" }])
  })

  it("returns an empty array when there are no audio messages", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "text", id: "m1", text: "你好" }
        }
      ]
    }

    const result = parseAudioEvents(body)

    expect(result).toEqual([])
  })

  it("extracts groupId for audio messages sent in a group chat", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "group", groupId: "G123", userId: "U123" },
          message: { type: "audio", id: "m1" }
        }
      ]
    }

    const result = parseAudioEvents(body)

    expect(result).toEqual([
      { replyToken: "token-1", userId: "U123", groupId: "G123", messageId: "m1" }
    ])
  })

  it("keeps audio duration when LINE includes it", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "audio", id: "m1", duration: 61000 }
        }
      ]
    }

    const result = parseAudioEvents(body)

    expect(result).toEqual([
      { replyToken: "token-1", userId: "U123", messageId: "m1", durationMs: 61000 }
    ])
  })
})

describe("parseImageEvents", () => {
  it("keeps only image message events", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "image", id: "m1" }
        },
        {
          type: "message",
          replyToken: "token-2",
          source: { type: "user", userId: "U123" },
          message: { type: "text", id: "m2", text: "你好" }
        }
      ]
    }

    const result = parseImageEvents(body)

    expect(result).toEqual([{ replyToken: "token-1", userId: "U123", messageId: "m1" }])
  })

  it("returns an empty array when there are no image messages", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "text", id: "m1", text: "你好" }
        }
      ]
    }

    const result = parseImageEvents(body)

    expect(result).toEqual([])
  })

  it("extracts groupId for image messages sent in a group chat", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          replyToken: "token-1",
          source: { type: "group", groupId: "G123", userId: "U123" },
          message: { type: "image", id: "m1" }
        }
      ]
    }

    const result = parseImageEvents(body)

    expect(result).toEqual([
      { replyToken: "token-1", userId: "U123", groupId: "G123", messageId: "m1" }
    ])
  })

  it("includes eventId when webhookEventId is present on an image message", () => {
    const body: LineWebhookBody = {
      destination: "xxx",
      events: [
        {
          type: "message",
          webhookEventId: "W123",
          replyToken: "token-1",
          source: { type: "user", userId: "U123" },
          message: { type: "image", id: "m1" }
        }
      ]
    }

    const result = parseImageEvents(body)

    expect(result).toEqual([
      { replyToken: "token-1", userId: "U123", messageId: "m1", eventId: "W123" }
    ])
  })
})

describe("parseMessageEventSources", () => {
  it("不分訊息種類都取出來源與 replyToken，群組與多人聊天室都放進 groupId，非訊息事件略過", () => {
    const body: LineWebhookBody = {
      destination: "x",
      events: [
        {
          type: "message",
          replyToken: "r-sticker",
          source: { type: "user", userId: "U-a" },
          message: { type: "sticker", id: "m1" }
        },
        {
          type: "message",
          replyToken: "r-text",
          source: { type: "group", groupId: "G-a", userId: "U-b" },
          message: { type: "text", id: "m2", text: "halo" }
        },
        {
          type: "message",
          replyToken: "r-room",
          source: { type: "room", roomId: "R-a", userId: "U-c" },
          message: { type: "location", id: "m3" }
        },
        { type: "follow", replyToken: "r-follow", source: { type: "user", userId: "U-d" } }
      ]
    }

    expect(parseMessageEventSources(body)).toEqual([
      { replyToken: "r-sticker", userId: "U-a", groupId: undefined },
      { replyToken: "r-text", userId: "U-b", groupId: "G-a" },
      { replyToken: "r-room", userId: "U-c", groupId: "R-a" }
    ])
  })

  it("沒有 replyToken 的訊息事件略過（提示只能用 Reply API 送）", () => {
    const body: LineWebhookBody = {
      destination: "x",
      events: [
        { type: "message", source: { type: "user", userId: "U-a" }, message: { type: "sticker" } }
      ]
    }

    expect(parseMessageEventSources(body)).toEqual([])
  })
})

describe("parseJoinEvents", () => {
  it("解析 group 與 room join 事件，並保留 eventId 與 isRedelivery", () => {
    const body: LineWebhookBody = {
      destination: "x",
      events: [
        {
          type: "join",
          replyToken: "r-group",
          webhookEventId: "W-group",
          source: { type: "group", groupId: "G-1" }
        },
        {
          type: "join",
          replyToken: "r-room",
          webhookEventId: "W-room",
          deliveryContext: { isRedelivery: true },
          source: { type: "room", roomId: "R-1" }
        },
        {
          type: "follow",
          replyToken: "r-follow",
          source: { type: "user", userId: "U-1" }
        },
        {
          type: "message",
          replyToken: "r-msg",
          source: { type: "group", groupId: "G-1", userId: "U-1" },
          message: { type: "text", id: "m1", text: "halo" }
        }
      ]
    }

    expect(parseJoinEvents(body)).toEqual([
      { replyToken: "r-group", groupId: "G-1", eventId: "W-group" },
      { replyToken: "r-room", groupId: "R-1", eventId: "W-room", isRedelivery: true }
    ])
  })

  it("略過缺少或型別異常的 replyToken、groupId／roomId，且空字串 groupId 可退回 roomId", () => {
    const body: LineWebhookBody = {
      destination: "x",
      events: [
        { type: "join", source: { type: "group", groupId: "G-1" } },
        { type: "join", replyToken: "", source: { type: "group", groupId: "G-2" } },
        { type: "join", replyToken: "   ", source: { type: "group", groupId: "G-2" } },
        { type: "join", replyToken: "r-no-group", source: { type: "user", userId: "U-1" } },
        { type: "join", replyToken: "r-blank-group", source: { type: "group", groupId: "   " } },
        { type: "join", replyToken: "r-num-group", source: { type: "group", groupId: 123 } },
        {
          type: "join",
          replyToken: "r-room-fallback",
          webhookEventId: 999,
          source: { type: "room", groupId: "", roomId: "R-2" }
        }
      ]
    }

    expect(parseJoinEvents(body)).toEqual([{ replyToken: "r-room-fallback", groupId: "R-2" }])
  })
})
