// 檔案用途：PAYG 扣量的單一入口，集中文字／音訊／圖片的成本換算與冪等扣款判斷。
// 所在層：src/billing，被 src/webhook/ 的文字、語音、照片三條 handler 共用。
// 主要關聯：價格數字住在各 provider 定義（src/translate/providers/*.ts 的 pricing），這裡只經 src/translate/providerRouter.ts 查價；
// 扣款寫入 src/db/ledger.ts，白名單與快取沿用 src/auth/quota.ts。

import type { Env } from "../config/env"
import { safeLog } from "../privacy/logGuard"
import { hasUnlimitedAccess, incrementQuotaUsage, maybeSendLowBalanceWarning } from "../auth/quota"
import type { TranslationProviderId, TranslationTask } from "../translate/provider"
import { estimateTaskUnits, priceTask } from "../translate/providerRouter"

// 訊息類型就是翻譯任務；沿用同一個型別，讓計費鍵與選路鍵不會各自演化。
export type MeteredMessageType = TranslationTask
// local 代表本地固定短句，沒有呼叫任何外部模型，因此成本為零；它不是 provider，所以不在 registry 裡。
export type MeteredProvider = TranslationProviderId | "local"

// 這裡沒有價目表：webhook 不得自行推算 units，metering 也不再知道「哪家比較貴」，價格只跟著 provider 定義走。
export const calculateUnits = (
  messageType: MeteredMessageType,
  provider: MeteredProvider,
  durationMs?: number
): number => {
  if (provider === "local") return 0
  return priceTask(messageType, provider, durationMs)
}

// 預檢要用「這則訊息最貴可能花多少」，否則餘額 1 unit 的租戶會先拿到譯文、扣款才被帳本擋下來。
// 哪些 provider 會被試、誰最貴，都由 router 依 env 決定；這裡不再看 OPENAI_API_KEY。
export const estimateUnits = (
  messageType: MeteredMessageType,
  env: Env,
  durationMs?: number
): number => estimateTaskUnits(messageType, env, durationMs)

// eventId 用 LINE 的 webhookEventId：同一次重送會帶同一個 id，使用者重新觸發則是新的 id。
export const buildUsageIdempotencyKey = (
  tenantId: string,
  messageType: MeteredMessageType,
  eventId: string
): string => `${tenantId}:${messageType}:${eventId}`

export interface MeterUsageInput {
  tenantId?: string
  messageType: MeteredMessageType
  provider: MeteredProvider
  // LINE webhookEventId，取不到時退回 message id；兩者都只是 opaque 識別碼，不含訊息內容。
  eventId: string
  durationMs?: number
}

export type MeterUsageOutcome =
  "charged" | "free" | "unlimited" | "anonymous" | "duplicate" | "rejected"

export interface MeterUsageResult {
  units: number
  charged: boolean
  outcome: MeterUsageOutcome
}

// 唯一的扣量入口：翻譯／辨識真的成功、而且 LINE 也回覆成功之後才呼叫。
export const meterUsage = async (input: MeterUsageInput, env: Env): Promise<MeterUsageResult> => {
  const units = calculateUnits(input.messageType, input.provider, input.durationMs)

  if (!input.tenantId) {
    return { units, charged: false, outcome: "anonymous" }
  }

  if (units === 0) {
    // 固定常用短句維持 0 unit：不寫帳本也不動餘額，省下一次 D1 寫入。
    safeLog({ type: "usage_metered_free", detail: input.messageType })
    return { units: 0, charged: false, outcome: "free" }
  }

  if (await hasUnlimitedAccess(input.tenantId, env)) {
    // 白名單租戶維持無限使用：不扣餘額，也不在帳本留下會影響對帳的 debit。
    safeLog({ type: "usage_metered_unlimited", detail: input.messageType })
    return { units, charged: false, outcome: "unlimited" }
  }

  const result = await incrementQuotaUsage(
    input.tenantId,
    input.messageType,
    env,
    buildUsageIdempotencyKey(input.tenantId, input.messageType, input.eventId),
    input.provider,
    units
  )

  if (result.duplicate) {
    // LINE 重送或同一 event 重試：帳本已經有這個 key，不重複扣量。
    safeLog({ type: "usage_metered_duplicate", detail: input.messageType })
    return { units, charged: false, outcome: "duplicate" }
  }

  if (!result.accepted) {
    safeLog({ type: "usage_metered_rejected", detail: input.messageType })
    return { units, charged: false, outcome: "rejected" }
  }

  safeLog({ type: "usage_metered_charged", detail: input.messageType, status: units })
  // 提醒是錦上添花：即使推播失敗也不能讓這則已經扣款成功的翻譯回覆跟著失敗。
  await maybeSendLowBalanceWarning(input.tenantId, result.availableUnitsAfter, env)
  return { units, charged: true, outcome: "charged" }
}
