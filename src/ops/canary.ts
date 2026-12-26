// 檔案用途：每小時用一則固定的假照護訊息走真實翻譯 API，主動確認「機器人還能翻譯」，壞掉時立刻告警。
// 所在層：src/ops，與 alert.ts 並列的維運層；不經過 LINE webhook，看護端完全不會看到金絲雀訊息。
// 主要關聯：由 src/index.ts 的 scheduled handler 觸發（cron 設定在 wrangler.jsonc），
// 透過 src/translate/providerRouter.ts 打真實 provider，失敗時用 src/ops/alert.ts 推播。

import type { Env } from "../config/env"
import { isCanaryEnabled } from "../config/env"
import { safeLog } from "../privacy/logGuard"
import { sendAlert, hasAlertChannel } from "../ops/alert"
import { runTextTranslation } from "../translate/providerRouter"

// 金絲雀訊息刻意用 2026-09-19 事故那種形狀：多行、多科別、有醫院與人名、有日期與時間。
// 用短句當金絲雀是沒有意義的——事故當天短訊息一路都是正常的，會壞的就是這種長訊息。
// 內容全屬虛構，不是任何真實家庭的行程，所以寫在原始碼裡不涉及個資。
export const CANARY_MESSAGE = `下週一 10/06 我中午大約 12:30 到阿嬤家，下午要帶她去看新陳代謝科。
隔天週二下午是心臟血管內科，記得帶健保卡跟藥袋。
週四下午是幫她開刀的林醫師回診，結束後我從台大醫院搭捷運回家。`

// 金絲雀要驗的不只是「有回東西」，而是「回的東西像一份可用的譯文」。
// 這些數字／日期是原文裡最不能丟的資訊；prompt 也明文要求數字必須完全比照原文。
// 模型若開始亂答、拒答或只回半句，這些就會不見——比單純檢查「非空字串」嚴格得多。
const REQUIRED_FRAGMENTS = ["10/06", "12:30"]

// 譯文至少要有這個長度才算完整。原文 100 出頭個字，被截斷的半句通常遠短於此。
const MIN_TRANSLATION_LENGTH = 60

// 告警狀態存在 KV，避免長時間故障時每小時轟炸一次；恢復時再補一則「已恢復」。
const CANARY_STATE_KEY = "canary:text_translation_failing"

export type CanaryResult = { healthy: true } | { healthy: false; reason: string }

// 只檢查結構與關鍵資訊，不對翻譯品質下判斷——品質有 benchmark 負責，金絲雀負責「通不通」。
export const evaluateCanaryTranslation = (text: string | null): CanaryResult => {
  if (!text || text.trim().length === 0) return { healthy: false, reason: "empty_translation" }

  const trimmed = text.trim()
  if (trimmed.length < MIN_TRANSLATION_LENGTH) {
    return { healthy: false, reason: `too_short:${trimmed.length}` }
  }

  const missing = REQUIRED_FRAGMENTS.filter((fragment) => !trimmed.includes(fragment))
  if (missing.length > 0) return { healthy: false, reason: `missing:${missing.join(",")}` }

  return { healthy: true }
}

// KV 沒綁定時一律回 false（視為「之前是好的」）：寧可多發一次告警，也不要因為讀不到狀態就靜音。
const wasFailing = async (env: Env): Promise<boolean> => {
  if (!env.BOT_KV) return false
  try {
    return (await env.BOT_KV.get(CANARY_STATE_KEY)) === "1"
  } catch {
    return false
  }
}

const rememberState = async (env: Env, failing: boolean): Promise<void> => {
  if (!env.BOT_KV) return
  try {
    if (failing) {
      // 設 TTL 是保險：萬一恢復那次的刪除沒跑到，狀態也不會永遠卡在 failing 而漏掉下次告警。
      await env.BOT_KV.put(CANARY_STATE_KEY, "1", { expirationTtl: 86_400 })
    } else {
      await env.BOT_KV.delete(CANARY_STATE_KEY)
    }
  } catch {
    safeLog({ type: "canary_state_write_failed" })
  }
}

export const runTranslationCanary = async (env: Env): Promise<CanaryResult> => {
  // 暫時關閉金絲雀（誤報太吵，之後再認真修，見 issue）：開關關掉時直接跳過，
  // 不打真實翻譯 API、不碰 KV，也不會誤判成「健康」或「故障」去動告警狀態。
  if (!isCanaryEnabled(env)) {
    safeLog({ type: "canary_disabled" })
    return { healthy: true }
  }

  // 告警管道沒設定的話，金絲雀再準也沒人收得到——這本身就是要修的維運缺口，明確記一筆。
  // LINE 與備援 webhook 任一有設就算有管道；只看 ALERT_LINE_USER_ID 會在「只設 webhook」時誤報缺口。
  if (!hasAlertChannel(env)) safeLog({ type: "canary_alert_channel_unconfigured" })

  safeLog({ type: "canary_start", detail: "text_translation" })

  // 跑兩次才判定故障：單次失敗可能只是一時的 429／逾時，時間到下一輪就好了。
  // 但「連兩次都失敗」就不是抖動，代表看護現在真的傳不了訊息，必須立刻讓人知道。
  let result: CanaryResult = { healthy: false, reason: "not_run" }
  for (let attempt = 1; attempt <= 2; attempt++) {
    // 關掉 router 的 chain-exhausted 告警：金絲雀失敗時由下面那則帶前後文、而且會去重的告警負責，
    // 否則一次金絲雀故障會推播三則（兩次重試各一則 + 金絲雀一則），把真正要看的訊息洗掉。
    const outcome = await runTextTranslation("text", "zh", CANARY_MESSAGE, env, {
      alertOnExhausted: false
    })
    result = outcome.ok
      ? evaluateCanaryTranslation(outcome.text)
      : { healthy: false, reason: "provider_chain_failed" }

    if (result.healthy) {
      safeLog({ type: "canary_pass", status: attempt, detail: outcome.providerId ?? undefined })
      break
    }
    safeLog({ type: "canary_attempt_failed", status: attempt, detail: result.reason })
  }

  const previouslyFailing = await wasFailing(env)

  if (!result.healthy) {
    safeLog({ type: "canary_fail", detail: result.reason })

    // 故障期間只在「第一次轉壞」時推播。之後每小時仍會留 log，但不再重複打擾，
    // 直到 KV 狀態的 24 小時 TTL 過期時再提醒一次。
    if (previouslyFailing) return result

    const delivered = await sendAlert(
      `🚨 翻譯功能異常（${result.reason}）\n金絲雀連續兩次翻譯失敗，看護現在很可能無法取得譯文，請立即檢查。`,
      env
    )

    // 只有「真的送達」才記成已告警。告警送不出去卻記成已告警的話，去重會把接下來 24 小時
    // 的每一次告警都擋掉——偵測到了卻沒有人知道，比沒有監控更糟。
    // 這不是假設性的邊角：LINE access token 過期時，翻譯與告警推播會「一起」失敗，
    // 而那正是最需要通知你的時刻。沒送達就維持未告警狀態，下一輪（一小時後）自動重試。
    if (!delivered) safeLog({ type: "canary_alert_delivery_failed", detail: result.reason })
    await rememberState(env, delivered)
    return result
  }

  if (previouslyFailing) {
    // 恢復通知同樣重要：沒有它，你只知道壞了，不知道還在不在壞。
    await sendAlert("✅ 翻譯功能已恢復\n金絲雀重新翻譯成功。", env)
  }
  await rememberState(env, false)
  return result
}
