// 檔案用途：處理 LINE 語音事件，依序做長度上限檢查、額度預檢、取檔、逐字稿、翻譯、回覆與扣量。
// 所在層：src/webhook，是語音那條流程的完整實作；路由層只負責把事件丟進來。
// 主要關聯：使用 src/line/contentClient.ts 取檔、src/translate/providerRouter.ts 轉錄與翻譯、src/billing/metering.ts 扣量。

import type { Env } from "../config/env"
import type { ParsedAudioEvent } from "../line/types"
import { replyMessage } from "../line/replyClient"
import { fetchAudioContent } from "../line/contentClient"
import { detectLanguageMode, isNumericOnlyContent } from "../translate/languageDetect"
import { runAudioTranscription, runTextTranslation } from "../translate/providerRouter"
import { formatReply } from "../translate/formatter"
import { formatAudioReply } from "../translate/audioReply"
import { appendUrgentWarningIfNeeded } from "../translate/safetyGuard"
import { translateCommonPhrase } from "../translate/commonPhrases"
import { safeLog } from "../privacy/logGuard"
import { sendThrottledAlert } from "../ops/alert"
import { checkQuota, rememberOwnerGroup, quotaRejectionMessage } from "../auth/quota"
import { estimateUnits, meterUsage } from "../billing/metering"
import { replyTextWithAlert } from "./replyWithAlert"
import {
  AUDIO_NUMERIC_ONLY_PREFIX,
  AUDIO_TOO_LONG_MESSAGE,
  AUDIO_UNAVAILABLE_MESSAGE,
  AUDIO_UNRECOGNIZABLE_MESSAGE,
  MAX_AUDIO_DURATION_MS
} from "./messages"

export const processAudioEvent = async (event: ParsedAudioEvent, env: Env): Promise<void> => {
  try {
    const tenantId = event.groupId ?? event.userId
    await rememberOwnerGroup(event.groupId, event.userId, env)
    if (event.durationMs && event.durationMs > MAX_AUDIO_DURATION_MS) {
      // 語音是最貴的路徑，先用 LINE metadata 擋掉過長內容，避免抓檔後才浪費音訊 token。
      // 這段要排在額度檢查之前：被拒絕的語音扣 0 unit，不該讓使用者先看到餘額不足的提示。
      safeLog({ type: "audio_too_long", status: event.durationMs })
      await replyMessage(event.replyToken, AUDIO_TOO_LONG_MESSAGE, env.LINE_CHANNEL_ACCESS_TOKEN)
      return
    }

    if (tenantId) {
      // 語音單價依長度計算，預檢就要用這段語音實際的 units，否則餘額不足仍會先花掉兩次 Gemini。
      const quota = await checkQuota(tenantId, env, estimateUnits("audio", env, event.durationMs))
      if (!quota.allowed) {
        await replyMessage(
          event.replyToken,
          quotaRejectionMessage(quota, env),
          env.LINE_CHANNEL_ACCESS_TOKEN
        )
        return
      }
    }

    safeLog({ type: "audio_content_fetch_start" })
    const audio = await fetchAudioContent(event.messageId, env.LINE_CHANNEL_ACCESS_TOKEN)
    safeLog({ type: "audio_content_fetch_end", status: audio ? 200 : 500 })

    if (!audio) {
      await replyMessage(event.replyToken, AUDIO_UNAVAILABLE_MESSAGE, env.LINE_CHANNEL_ACCESS_TOKEN)
      return
    }

    const transcription = await runAudioTranscription(
      { mimeType: audio.mimeType, base64Data: audio.base64Data },
      env
    )

    // 只有數字的逐字稿要排在語言判斷之前：「500」會被判成 unknown 而被丟掉，「2 x 1」又會因為 x 被判成印尼文
    // 送去模型翻譯；兩者都不安全。這裡直接原樣回覆、不呼叫第二次模型。
    // 刻意不扣量：以前這類語音完全不扣，這次只是不再默默丟掉內容，不想順便改變計費行為（是否該扣列為 follow-up）。
    if (transcription.ok && transcription.text && isNumericOnlyContent(transcription.text)) {
      const transcriptText = transcription.text.trim()
      const numericReply = formatReply(`${AUDIO_NUMERIC_ONLY_PREFIX}\n${transcriptText}`)
      await replyTextWithAlert(
        event.replyToken,
        appendUrgentWarningIfNeeded(transcriptText, numericReply, env.EMERGENCY_CONTACT),
        env,
        "回覆使用者失敗（語音數字內容）"
      )
      return
    }

    const mode = detectLanguageMode(transcription.text ?? "")
    if (!transcription.ok || mode === "unknown") {
      await replyMessage(
        event.replyToken,
        AUDIO_UNRECOGNIZABLE_MESSAGE,
        env.LINE_CHANNEL_ACCESS_TOKEN
      )
      return
    }
    const transcript = transcription.text

    // 語音已經花了一次模型呼叫做逐字稿；若逐字稿只是「Baik」這類固定短句，就不要再打第二次翻譯 API。
    const commonTranslation = translateCommonPhrase(transcript)
    let translation = commonTranslation
    if (commonTranslation) {
      safeLog({ type: "common_phrase_translation_hit", detail: "audio" })
    } else {
      // 傳 "audio" 任務而不是 "text"：語音的翻譯步驟沿用語音那條 provider chain（目前只有 Gemini），行為與改版前一致。
      translation = (await runTextTranslation("audio", mode, transcript, env)).text
    }

    const combined = formatAudioReply(mode, transcript.trim(), translation)
    const formatted = formatReply(combined)
    const finalReply = appendUrgentWarningIfNeeded(transcript, formatted, env.EMERGENCY_CONTACT)

    const sent = await replyTextWithAlert(
      event.replyToken,
      finalReply,
      env,
      "回覆使用者失敗（語音訊息）"
    )
    if (sent && translation) {
      // translation 為 null 代表逐字稿完成後的第二段翻譯呼叫失敗，只回了「無法翻譯」提示，不應扣量。
      // 逐字稿本身已經花了一次模型呼叫，即使第二段命中固定短句仍以音訊單價計費；
      // 扣的是做逐字稿那家的音訊價格，因為語音是以整個任務、而不是以步驟計費。
      await meterUsage(
        {
          tenantId,
          messageType: "audio",
          provider: transcription.providerId,
          eventId: event.eventId ?? event.messageId,
          durationMs: event.durationMs
        },
        env
      )
    }
  } catch {
    safeLog({ type: "process_audio_event_failed" })
    // 走節流：這個 catch 是「每則訊息都可能進來」的路徑，上游一壞（例如 LINE 或 D1 全面失效）每則訊息都會觸發，
    // 不節流會把 LINE 月推播額度燒光；鍵只用固定類別，不帶任何使用者或訊息資訊。
    await sendThrottledAlert("webhook-failed:audio", "語音訊息處理失敗", env)
  }
}
