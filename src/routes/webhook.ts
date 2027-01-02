// 檔案用途：LINE webhook 的入口路由，只做簽章驗證、事件解析、授權過濾與分派，不含任何翻譯或扣量邏輯。
// 所在層：src/routes，作為 HTTP 層的薄轉接層；三條訊息流程的實作都在 src/webhook/。
// 主要關聯：呼叫 src/line/signature.ts 驗簽、src/line/eventParser.ts 解析，再把事件交給 src/webhook/ 的 text／audio／photo／groupJoin handler；
//         被白名單擋下的一對一私訊交給 src/webhook/groupOnlyHint.ts 決定要不要回「請到群組使用」；
//         各流程的背景任務都先經 src/webhook/eventDedupe.ts 以 webhookEventId 去重，避免 LINE 重送重複叫模型或重發歡迎卡。

import { Hono } from "hono"
import type { Env } from "../config/env"
import { verifyLineSignature } from "../line/signature"
import {
  parseTextEvents,
  parseAudioEvents,
  parseImageEvents,
  parseJoinEvents,
  parseMessageEventSources
} from "../line/eventParser"
import type { LineWebhookBody } from "../line/types"
import { safeLog } from "../privacy/logGuard"
import { isEventAllowed } from "../webhook/eventAccess"
import { runOncePerWebhookEvent } from "../webhook/eventDedupe"
import { sendGroupOnlyHint, shouldSendGroupOnlyHint } from "../webhook/groupOnlyHint"
import { processTextEvent } from "../webhook/textHandler"
import { processAudioEvent } from "../webhook/audioHandler"
import { processPhotoEvent } from "../webhook/photoHandler"
import { processJoinEvent } from "../webhook/groupJoinHandler"

export const webhookRoute = new Hono<{ Bindings: Env }>()

webhookRoute.post("/webhook", async (c) => {
  const signature = c.req.header("x-line-signature") ?? null
  const rawBody = await c.req.text()

  const isValid = await verifyLineSignature(rawBody, signature, c.env.LINE_CHANNEL_SECRET)
  if (!isValid) {
    safeLog({ type: "webhook_invalid_signature", status: 401 })
    return c.text("invalid signature", 401)
  }

  // 驗簽通過才解析：未驗簽的請求不值得花 CPU，也不該因內容格式而得到不同回應。
  // 簽章正確但 body 壞掉（JSON 錯誤或缺 events 陣列）時回 400 並記一筆，而不是讓例外冒成 500：
  // 500 會被當成伺服器故障、混進錯誤告警；400 明確表示「這份內容本身不可處理」。
  // 注意 LINE 對任何非 2xx 都可能重送，但重送的同一份壞 body 會在這裡再次快速被拒，不會呼叫任何模型。
  let body: LineWebhookBody
  try {
    body = JSON.parse(rawBody) as LineWebhookBody
  } catch {
    safeLog({ type: "webhook_invalid_json", status: 400 })
    return c.text("invalid json", 400)
  }
  if (typeof body !== "object" || body === null || !Array.isArray(body.events)) {
    safeLog({ type: "webhook_invalid_body", status: 400 })
    return c.text("invalid body", 400)
  }

  const textEvents = parseTextEvents(body)
  const audioEvents = parseAudioEvents(body)
  const imageEvents = parseImageEvents(body)
  const joinEvents = parseJoinEvents(body)

  // 「群組開放、私訊關閉」時，被擋下的陌生人私訊改回一則請到群組使用的提示（Issue #115），不再完全沉默。
  // 刻意掃「所有」訊息事件，而不是只在下面三條流程的閘門裡判斷：陌生人第一則常是貼圖，
  // 貼圖、影片、檔案、位置沒有專屬流程，放在閘門裡就永遠輪不到它們（Codex review）。
  // shouldSendGroupOnlyHint 為 true 必然代表 isEventAllowed 為 false（一對一且不在名單），所以下面的閘門仍會擋下它們。
  // 同一次請求同一個人只提示一次：相簿或「貼圖＋文字」會拆成多個事件一起送來，每則都回同一段說明只會洗版；
  // 刻意不跨請求去重，那需要 KV，而且會讓下一則私訊又變回沉默。
  const hintedUsers = new Set<string>()
  for (const source of parseMessageEventSources(body)) {
    if (!shouldSendGroupOnlyHint(source, c.env)) continue
    const hintKey = source.userId ?? ""
    if (hintedUsers.has(hintKey)) continue
    hintedUsers.add(hintKey)
    c.executionCtx.waitUntil(sendGroupOnlyHint(source.replyToken, c.env))
  }

  // 這裡刻意只 waitUntil 不 await：LINE 要求 webhook 先回 200，翻譯與回覆一律在背景完成。
  // 改成同步等待會讓 LINE 逾時重送，等於把一則訊息翻兩次、扣兩次量。
  // 去重放在授權之後：被擋下的事件不該寫任何 KV（也省一次寫入額度）；
  // 放在 waitUntil 裡面：KV 往返不拖慢 200 回應，否則反而更容易觸發 LINE 逾時重送。
  for (const event of textEvents) {
    if (!isEventAllowed(event, c.env)) continue

    c.executionCtx.waitUntil(
      runOncePerWebhookEvent(event, c.env, () => processTextEvent(event, c.env))
    )
  }

  for (const event of audioEvents) {
    if (!isEventAllowed(event, c.env)) continue

    c.executionCtx.waitUntil(
      runOncePerWebhookEvent(event, c.env, () => processAudioEvent(event, c.env))
    )
  }

  for (const event of imageEvents) {
    if (!isEventAllowed(event, c.env)) continue

    c.executionCtx.waitUntil(
      runOncePerWebhookEvent(event, c.env, () => processPhotoEvent(event, c.env))
    )
  }

  // join 事件同樣受既有群組白名單與 webhookEventId 去重保護，避免未核准群組收到歡迎卡或重送洗版；
  // follow（加好友）事件刻意不處理，由 LINE Official Account Manager 統一發送歡迎詞，避免雙重打招呼。
  for (const event of joinEvents) {
    if (!isEventAllowed(event, c.env)) continue

    c.executionCtx.waitUntil(
      runOncePerWebhookEvent(event, c.env, () => processJoinEvent(event, c.env))
    )
  }

  return c.text("ok", 200)
})
