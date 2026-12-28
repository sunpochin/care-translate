// 檔案用途：處理 LINE 文字事件，依序做指令攔截、固定短句查表、額度預檢、翻譯、回覆與扣量。
// 所在層：src/webhook，是文字那條流程的完整實作；路由層只負責把事件丟進來。
// 主要關聯：使用 src/webhook/textCommands.ts 攔截指令、src/translate/providerRouter.ts 翻譯、src/auth/quota.ts 預檢與 src/billing/metering.ts 扣量。

import { isShortContextEnabled, type Env } from "../config/env"
import type { ParsedTextEvent } from "../line/types"
import { replyMessage } from "../line/replyClient"
import { detectLanguageMode } from "../translate/languageDetect"
import { runTextTranslation } from "../translate/providerRouter"
import { appendShortContext, readShortContext } from "../translate/shortContext"
import { formatReply } from "../translate/formatter"
import { appendUrgentWarningIfNeeded } from "../translate/safetyGuard"
import { translateCommonPhrase } from "../translate/commonPhrases"
import { safeLog } from "../privacy/logGuard"
import { sendThrottledAlert } from "../ops/alert"
import { checkQuota, rememberOwnerGroup, quotaRejectionMessage } from "../auth/quota"
import { estimateUnits, meterUsage } from "../billing/metering"
import { replyTextWithAlert } from "./replyWithAlert"
import { handleTextCommand } from "./textCommands"

export const processTextEvent = async (event: ParsedTextEvent, env: Env): Promise<void> => {
  try {
    const tenantId = event.groupId ?? event.userId
    await rememberOwnerGroup(event.groupId, event.userId, env)

    // 指令一律排在翻譯之前：這些回覆不呼叫模型也不扣量，先攔掉才不會浪費額度。
    if (await handleTextCommand(event, tenantId, env)) return

    const mode = detectLanguageMode(event.text)

    // 呼叫常用短句翻譯時移除語言模式 (mode) 參數，避免極短句語言偵測誤判導致快取未命中。
    const commonTranslation = translateCommonPhrase(event.text)
    if (commonTranslation) {
      // 固定照護短句不送外部 LLM；這是省錢和減少個資外送的雙重防線。
      safeLog({ type: "common_phrase_translation_hit" })
      const finalReply = appendUrgentWarningIfNeeded(
        event.text,
        commonTranslation,
        env.EMERGENCY_CONTACT
      )

      const sent = await replyTextWithAlert(
        event.replyToken,
        finalReply,
        env,
        "回覆使用者失敗（常用短句）"
      )
      if (sent) {
        // 固定短句一樣走扣量入口，由 provider "local" 換算成 0 unit，行為才不會分散在各流程。
        await meterUsage(
          {
            tenantId,
            messageType: "text",
            provider: "local",
            eventId: event.eventId ?? event.messageId
          },
          env
        )
      }
      return
    }

    if (tenantId) {
      // 文字可能先走較貴的 provider 再 fallback，預檢要用 router 算出的最壞情況單價。
      const quota = await checkQuota(tenantId, env, estimateUnits("text", env))
      if (!quota.allowed) {
        await replyMessage(
          event.replyToken,
          quotaRejectionMessage(quota, env),
          env.LINE_CHANNEL_ACCESS_TOKEN
        )
        return
      }
    }

    // 排在指令、固定短句與額度預檢之後，確保斜線指令、常用短句與被婉拒訊息都不讀寫 KV 上下文。
    const contextEnabled = isShortContextEnabled(env)
    const shortContext = contextEnabled ? await readShortContext(tenantId, env) : []

    // 該先問 OpenAI 還是 Gemini、失敗怎麼 fallback，全在 router；webhook 不再知道是哪一家。
    const translation = await runTextTranslation(
      "text",
      mode,
      event.text,
      env,
      shortContext.length > 0 ? { context: shortContext } : undefined
    )

    const formatted = formatReply(translation.text)
    const finalReply = appendUrgentWarningIfNeeded(event.text, formatted, env.EMERGENCY_CONTACT)

    const sent = await replyTextWithAlert(
      event.replyToken,
      finalReply,
      env,
      "回覆使用者失敗（文字訊息）"
    )
    if (sent && translation.ok) {
      // 只在真的取得譯文時扣量；providerId 是實際成功的那家，較貴的 OpenAI 不會被誤算成 Gemini 單價。
      await meterUsage(
        {
          tenantId,
          messageType: "text",
          provider: translation.providerId,
          eventId: event.eventId ?? event.messageId
        },
        env
      )
      if (contextEnabled) {
        // 存未附加緊急警語的原始譯文，避免下次把警告模板混進對話指涉；排在扣量之後以確保 KV 不影響計費。
        await appendShortContext(
          tenantId,
          shortContext,
          { source: event.text, translation: translation.text },
          env
        )
      }
    }
  } catch {
    safeLog({ type: "process_text_event_failed" })
    // 走節流：這個 catch 是「每則訊息都可能進來」的路徑，上游一壞（例如 LINE 或 D1 全面失效）每則訊息都會觸發，
    // 不節流會把 LINE 月推播額度燒光；鍵只用固定類別，不帶任何使用者或訊息資訊。
    await sendThrottledAlert("webhook-failed:text", "文字訊息處理失敗", env)
  }
}
