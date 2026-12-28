// 檔案用途：處理 LINE 照片事件，負責把 messageId 暫存到 KV、回覆快速回覆按鈕，並在需要時實際辨識照片後回覆與扣量。
// 所在層：src/webhook，是照片那條流程的完整實作；路由層只負責把事件丟進來。
// 主要關聯：使用 src/line/contentClient.ts 取檔、src/translate/providerRouter.ts 辨識、src/translate/photoGuard.ts 守門解析、src/line/flexMessage.ts 卡片組裝、src/auth/quota.ts 預檢與 src/billing/metering.ts 扣量。

import type { Env } from "../config/env"
import type { ParsedImageEvent } from "../line/types"
import { replyFlexMessage, replyMessage } from "../line/replyClient"
import { buildPhotoRecognitionFlexMessage } from "../line/flexMessage"
import { fetchPhotoContent } from "../line/contentClient"
import { runPhotoRecognition } from "../translate/providerRouter"
import { formatReply } from "../translate/formatter"
import { appendUrgentWarningIfNeeded, containsDangerSignal } from "../translate/safetyGuard"
import { applyPhotoGuard } from "../translate/photoGuard"
import { safeLog } from "../privacy/logGuard"
import { sendThrottledAlert } from "../ops/alert"
import { checkQuota, rememberOwnerGroup, quotaRejectionMessage } from "../auth/quota"
import { estimateUnits, meterUsage } from "../billing/metering"
import { replyTextWithAlert } from "./replyWithAlert"
import { PHOTO_UNAVAILABLE_MESSAGE, PHOTO_UNCLEAR_FALLBACK } from "./messages"

// 讀取照片並回覆結果的共用函式；文字的「讀取最新圖片」指令也會走這裡，所以它不放在 processPhotoEvent 內部。
export const readPhotoAndReply = async (
  messageId: string,
  replyToken: string,
  env: Env,
  tenantId?: string,
  // 讀取指令會重複使用同一張照片的 messageId，因此扣量要用觸發這次辨識的 LINE event id。
  eventId: string = messageId
): Promise<void> => {
  if (tenantId) {
    const quota = await checkQuota(tenantId, env, estimateUnits("photo", env))
    if (!quota.allowed) {
      await replyMessage(
        replyToken,
        quotaRejectionMessage(quota, env),
        env.LINE_CHANNEL_ACCESS_TOKEN
      )
      return
    }
  }

  safeLog({ type: "photo_content_fetch_start" })
  const photo = await fetchPhotoContent(messageId, env.LINE_CHANNEL_ACCESS_TOKEN)
  safeLog({ type: "photo_content_fetch_end", status: photo ? 200 : 500 })

  if (!photo) {
    await replyMessage(replyToken, PHOTO_UNAVAILABLE_MESSAGE, env.LINE_CHANNEL_ACCESS_TOKEN)
    return
  }

  // 哪家 provider 做照片辨識、用什麼模型與 token 上限，都由 router 與 adapter 決定；這裡只拿結果。
  const recognition = await runPhotoRecognition(
    { mimeType: photo.mimeType, base64Data: photo.base64Data },
    env
  )

  // 守門只在辨識本身成功時才有意義：辨識失敗（recognition.ok 為 false）已經有自己的 fallback，
  // 不需要再檢查一次結構。四段標題缺失或順序錯 → 整段換成 fallback、不扣量；
  // 中文摘要的數字對不上辨識原文 → 只換掉摘要那一段、其餘照常，扣量不變（辨識本身有成功）。
  const guard =
    recognition.ok && recognition.text
      ? applyPhotoGuard(recognition.text, PHOTO_UNCLEAR_FALLBACK)
      : undefined

  const formatted = formatReply(guard?.text ?? recognition.text, PHOTO_UNCLEAR_FALLBACK)
  // 危險訊號偵測必須看模型的原始辨識文字，不能看 guard 換過的版本，
  // 否則結構缺失時即使原文提到緊急狀況，也會因為文字被整段替換而偵測不到。
  const rawRecognitionText = recognition.text ?? ""
  const hasDangerSignal = containsDangerSignal(rawRecognitionText)
  const finalReply = appendUrgentWarningIfNeeded(
    rawRecognitionText,
    formatted,
    env.EMERGENCY_CONTACT
  )

  const flexMessage =
    recognition.ok && recognition.text && guard && guard.failureType !== "missing_section"
      ? buildPhotoRecognitionFlexMessage({
          rawText: recognition.text,
          guardedText: guard.text,
          numberMismatch: guard.failureType === "number_mismatch",
          mismatchedSections: guard.mismatchedSections,
          hasDangerSignal,
          emergencyContact: env.EMERGENCY_CONTACT
        })
      : null

  let sent: boolean
  if (flexMessage) {
    safeLog({ type: "line_reply_start" })
    sent = await replyFlexMessage(
      replyToken,
      flexMessage.altText,
      flexMessage.contents,
      env.LINE_CHANNEL_ACCESS_TOKEN
    )
    if (!sent) {
      // 若 LINE API 拒收 Flex JSON（例如未預期欄位驗證錯誤），立即退回純文字確保使用者一定收到辨識結果。
      safeLog({ type: "photo_flex_reply_fallback" })
      sent = await replyMessage(replyToken, finalReply, env.LINE_CHANNEL_ACCESS_TOKEN)
    }
    safeLog({ type: "webhook_reply_sent", status: sent ? 200 : 500 })
    // 與 replyWithAlert.ts 共用固定類別節流鍵，避免 LINE 故障期間每則訊息重複推播燒光額度。
    if (!sent) {
      await sendThrottledAlert(
        "reply-failed:回覆使用者失敗（照片訊息）",
        "回覆使用者失敗（照片訊息）",
        env
      )
    }
  } else {
    if (recognition.ok && guard && guard.failureType !== "missing_section") {
      safeLog({ type: "photo_flex_fallback", detail: "text_fallback" })
    }
    sent = await replyTextWithAlert(replyToken, finalReply, env, "回覆使用者失敗（照片訊息）")
  }
  if (sent && recognition.ok && (guard?.chargeable ?? true)) {
    // 辨識失敗 (recognition.ok 為 false)、LINE 回覆失敗、或 guard 判定結構不齊全時都不進扣量入口。
    // providerId 只在成功時存在，所以這裡扣的一定是真正產出結果的那家。
    await meterUsage(
      { tenantId, messageType: "photo", provider: recognition.providerId, eventId },
      env
    )
  }
}

export const processPhotoEvent = async (event: ParsedImageEvent, env: Env): Promise<void> => {
  try {
    const tenantId = event.groupId ?? event.userId
    await rememberOwnerGroup(event.groupId, event.userId, env)
    if (env.BOT_KV) {
      // 取得聊天室識別碼（優先使用群組 ID，否則使用使用者 ID）
      const chatKey = event.groupId ?? event.userId
      if (chatKey) {
        // 將最近的照片 messageId 存入 KV，設定過期時間為 24 小時（86400 秒）
        await env.BOT_KV.put(`recent_image:${chatKey}`, event.messageId, { expirationTtl: 86400 })

        // 回覆快速回覆按鈕（使用中印雙語標籤）
        const quickReplyItems = [
          {
            type: "action" as const,
            action: {
              type: "message" as const,
              label: "Baca Teks / 讀取文字",
              text: "讀取最新圖片"
            }
          }
        ]

        await replyTextWithAlert(
          event.replyToken,
          // LINE 的 Quick Reply 必須掛在一則實際顯示的訊息上；零寬字元會讓真機可能連按鈕一起不顯示。
          "。",
          env,
          "回覆使用者失敗（照片接收確認）",
          quickReplyItems
        )
        return
      }
    }

    // 若未設定 KV 則退回到原本的直接自動翻譯行為
    await readPhotoAndReply(event.messageId, event.replyToken, env, tenantId)
  } catch {
    safeLog({ type: "process_photo_event_failed" })
    // 走節流：這個 catch 是「每則訊息都可能進來」的路徑，上游一壞（例如 LINE 或 D1 全面失效）每則訊息都會觸發，
    // 不節流會把 LINE 月推播額度燒光；鍵只用固定類別，不帶任何使用者或訊息資訊。
    await sendThrottledAlert("webhook-failed:photo", "照片訊息處理失敗", env)
  }
}
