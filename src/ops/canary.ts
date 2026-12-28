// 檔案用途：每小時用一則固定的假照護訊息走真實翻譯 API，區分短暫抖動與持續異常後才告警。
// 所在層：src/ops，與 alert.ts 並列的維運層；不經過 LINE webhook，看護端完全不會看到金絲雀訊息。
// 主要關聯：由 src/index.ts 的 scheduled handler 觸發（cron 設定在 wrangler.jsonc），
// 透過 src/translate/providerRouter.ts 打真實 provider，失敗時用 src/ops/alert.ts 推播，
// 並將連續失敗計數與已告警狀態寫入 BOT_KV 以抑制單次瞬斷誤報。

import type { Env } from "../config/env"
import { getCanaryFailureThreshold, isCanaryEnabled } from "../config/env"
import { safeLog } from "../privacy/logGuard"
import { sendAlert, hasAlertChannel } from "../ops/alert"
import type { ProviderFailure, ProviderFailureKind } from "../translate/provider"
import { resolveProviderChain, runTextTranslation } from "../translate/providerRouter"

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

// 告警狀態與連續失敗計數共用同一個 KV key（向下相容舊版字串 "1"），避免多 key 狀態不同步。
export const CANARY_STATE_KEY = "canary:text_translation_failing"

// 單輪排程最多重試一次，中間退避 2 秒，避開同一瞬間的 429／503 限流視窗。
const CANARY_MAX_IN_RUN_ATTEMPTS = 2
export const CANARY_RETRY_DELAY_MS = 2_000

// 設 24 小時 TTL：一來避免恢復時的刪除漏跑導致永遠靜音，二來長時間故障時每天仍會再提醒一次。
export const CANARY_STATE_TTL_SECONDS = 86_400

export type CanaryFailureKind = "transient" | "permanent" | "output_invalid" | "unknown"

const mapProviderFailureKind = (kind?: ProviderFailureKind): CanaryFailureKind => {
  switch (kind) {
    case "timeout":
    case "rate_limit":
    case "service_unavailable":
    case "transient_http":
    case "fetch_error":
    case "circuit_open":
    case "thrown":
      return "transient"
    case "truncated":
    case "empty":
      return "output_invalid"
    case "api_error":
    case "not_configured":
      return "permanent"
    default:
      return "unknown"
  }
}

export type CanaryResult = { healthy: true } | { healthy: false; reason: string }

export interface CanaryState {
  version: 1
  consecutiveFailures: number
  alerted: boolean
  lastReason?: string
  lastKind?: CanaryFailureKind
  updatedAt: string
}

export interface CanaryOptions {
  // 注入點供單元測試避免實際等待 2 秒，正式執行走 setTimeout。
  sleep?: (ms: number) => Promise<void>
  retryDelayMs?: number
  now?: () => string
}

type AttemptClassification =
  { healthy: true } | { healthy: false; kind: CanaryFailureKind; reason: string }

interface LoadedCanaryState {
  state: CanaryState | null
  // KV 未綁定或讀取拋錯時無法確認歷史狀態，寧可 fail-loud 告警也不靜默吞掉真實故障。
  unavailable: boolean
  hasStoredValue: boolean
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const isCanaryFailureKind = (value: unknown): value is CanaryFailureKind =>
  value === "transient" ||
  value === "permanent" ||
  value === "output_invalid" ||
  value === "unknown"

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

const parseCanaryState = (
  raw: string,
  threshold: number
): { state: CanaryState | null; parseFailed: boolean } => {
  // 相容舊版只存 "1" 的格式，避免升級瞬間把既有已告警故障誤判成全新狀態而重複推播。
  if (raw === "1") {
    return {
      state: {
        version: 1,
        consecutiveFailures: threshold,
        alerted: true,
        lastReason: "legacy_failing",
        lastKind: "unknown",
        updatedAt: ""
      },
      parseFailed: false
    }
  }

  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) {
      return { state: null, parseFailed: true }
    }
    const version = "version" in parsed ? parsed.version : undefined
    const consecutiveFailures =
      "consecutiveFailures" in parsed ? parsed.consecutiveFailures : undefined
    const alerted = "alerted" in parsed ? parsed.alerted : undefined
    const updatedAt = "updatedAt" in parsed ? parsed.updatedAt : undefined
    const lastReason = "lastReason" in parsed ? parsed.lastReason : undefined
    const lastKind = "lastKind" in parsed ? parsed.lastKind : undefined

    if (
      version !== 1 ||
      typeof consecutiveFailures !== "number" ||
      !Number.isInteger(consecutiveFailures) ||
      consecutiveFailures < 0 ||
      typeof alerted !== "boolean" ||
      typeof updatedAt !== "string"
    ) {
      return { state: null, parseFailed: true }
    }

    return {
      state: {
        version: 1,
        consecutiveFailures,
        alerted,
        lastReason: typeof lastReason === "string" ? lastReason : undefined,
        lastKind: isCanaryFailureKind(lastKind) ? lastKind : undefined,
        updatedAt
      },
      parseFailed: false
    }
  } catch {
    return { state: null, parseFailed: true }
  }
}

const loadCanaryState = async (env: Env, threshold: number): Promise<LoadedCanaryState> => {
  if (!env.BOT_KV) {
    safeLog({ type: "canary_state_read_failed", detail: "kv_unbound" })
    return { state: null, unavailable: true, hasStoredValue: false }
  }
  try {
    const raw = await env.BOT_KV.get(CANARY_STATE_KEY)
    if (raw === null) return { state: null, unavailable: false, hasStoredValue: false }

    const parsed = parseCanaryState(raw, threshold)
    if (parsed.parseFailed) {
      // 損毀資料視為空白並記 log，讓下一輪成功或失敗覆寫後自行修復。
      safeLog({ type: "canary_state_parse_failed" })
      return { state: null, unavailable: false, hasStoredValue: true }
    }
    return { state: parsed.state, unavailable: false, hasStoredValue: true }
  } catch {
    safeLog({ type: "canary_state_read_failed" })
    return { state: null, unavailable: true, hasStoredValue: false }
  }
}

const saveCanaryState = async (env: Env, state: CanaryState | null): Promise<void> => {
  if (!env.BOT_KV) return
  try {
    if (state === null) {
      await env.BOT_KV.delete(CANARY_STATE_KEY)
    } else {
      await env.BOT_KV.put(CANARY_STATE_KEY, JSON.stringify(state), {
        expirationTtl: CANARY_STATE_TTL_SECONDS
      })
    }
  } catch {
    safeLog({ type: "canary_state_write_failed" })
  }
}

const classifyProviderFailures = (
  failures: readonly ProviderFailure[]
): Exclude<AttemptClassification, { healthy: true }> => {
  if (failures.length === 0) {
    return { healthy: false, kind: "unknown", reason: "provider_chain_failed" }
  }

  const mappedKinds = failures.map((failure) => mapProviderFailureKind(failure.kind))
  const detail = failures
    .map((failure) => `${failure.providerId}:${failure.kind ?? "unknown"}`)
    .join(",")
  // 只要鏈內至少一家是暫時性或不明錯誤，就保守套用跨輪門檻：避免備援家設定失效（例如 401）
  // 在主 provider 偶發 429 或未知狀態的瞬間被升級成設定錯誤立即告警。
  if (mappedKinds.some((kind) => kind === "transient")) {
    return {
      healthy: false,
      kind: "transient",
      reason: `provider_chain_failed:transient:${detail}`
    }
  }
  if (mappedKinds.some((kind) => kind === "unknown")) {
    return {
      healthy: false,
      kind: "unknown",
      reason: `provider_chain_failed:unknown:${detail}`
    }
  }
  if (mappedKinds.every((kind) => kind === "output_invalid")) {
    return {
      healthy: false,
      kind: "output_invalid",
      reason: `provider_chain_failed:output_invalid:${detail}`
    }
  }
  return {
    healthy: false,
    kind: "permanent",
    reason: `provider_chain_failed:permanent:${detail}`
  }
}

const combineRunFailureKind = (attemptKinds: readonly CanaryFailureKind[]): CanaryFailureKind => {
  // 單輪中只要出現過暫時性或不明原因失敗，就保守套用跨輪連續失敗門檻以抑制誤報。
  if (attemptKinds.includes("transient")) return "transient"
  if (attemptKinds.includes("unknown")) return "unknown"
  if (attemptKinds.every((kind) => kind === "output_invalid")) return "output_invalid"
  return "permanent"
}

const buildFailureAlertMessage = (
  kind: CanaryFailureKind,
  reason: string,
  consecutiveFailures: number,
  threshold: number,
  stateUnavailable: boolean
): string => {
  if (kind === "permanent") {
    return `🚨 翻譯功能異常（持續／設定錯誤：${reason}）\n金絲雀偵測到無法自動恢復的錯誤，看護現在很可能無法取得譯文，請立即檢查。`
  }
  if (kind === "output_invalid") {
    return `🚨 翻譯功能異常（譯文異常／截斷：${reason}）\n金絲雀連續兩次試探都未取得可用譯文，看護現在很可能無法取得正確譯文，請立即檢查。`
  }
  if (stateUnavailable) {
    return `🚨 翻譯功能異常（${reason}）\n金絲雀本次連續兩次翻譯失敗（KV 狀態不可用，直接告警），請立即檢查。`
  }
  return `🚨 翻譯功能異常（${reason}）\n金絲雀已連續 ${consecutiveFailures} 次排程失敗（門檻 ${threshold} 次），看護現在很可能無法取得譯文，請立即檢查。`
}

export const runTranslationCanary = async (
  env: Env,
  options: CanaryOptions = {}
): Promise<CanaryResult> => {
  // 開關關掉時直接跳過，不打真實翻譯 API、不碰 KV，也不會誤判成「健康」或「故障」去動告警狀態。
  if (!isCanaryEnabled(env)) {
    safeLog({ type: "canary_disabled" })
    return { healthy: true }
  }

  // 告警管道沒設定的話，金絲雀再準也沒人收得到——這本身就是要修的維運缺口，明確記一筆。
  // LINE 與備援 webhook 任一有設就算有管道；只看 ALERT_LINE_USER_ID 會在「只設 webhook」時誤報缺口。
  if (!hasAlertChannel(env)) safeLog({ type: "canary_alert_channel_unconfigured" })

  safeLog({ type: "canary_start", detail: "text_translation" })

  const sleep = options.sleep ?? defaultSleep
  const retryDelayMs = options.retryDelayMs ?? CANARY_RETRY_DELAY_MS
  const now = options.now ?? (() => new Date().toISOString())
  const threshold = getCanaryFailureThreshold(env)

  let result: CanaryResult = { healthy: false, reason: "not_run" }
  const attemptKinds: CanaryFailureKind[] = []

  // 先檢查有無任何可用 provider，避免無 key 時還白等退避重試。
  if (resolveProviderChain("text", env).length === 0) {
    result = { healthy: false, reason: "no_provider_configured" }
    attemptKinds.push("permanent")
    safeLog({ type: "canary_attempt_failed", status: 1, detail: result.reason })
  } else {
    // 單輪跑兩次且中間退避 2 秒：原本背靠背立即重試會撞進同一個 429／503 限流視窗。
    for (let attempt = 1; attempt <= CANARY_MAX_IN_RUN_ATTEMPTS; attempt++) {
      // 必須在每一輪試探內重建陣列，避免第 1 次的瞬斷紀錄污染第 2 次的分類結果。
      const attemptFailures: ProviderFailure[] = []
      // 關掉 router 的 chain-exhausted 告警：金絲雀失敗時由下面那則帶前後文且去重的告警負責，
      // 否則一次金絲雀故障會推播多則重複訊息，把真正要看的通知洗掉。
      const outcome = await runTextTranslation("text", "zh", CANARY_MESSAGE, env, {
        alertOnExhausted: false,
        onFailure: (failure) => {
          attemptFailures.push(failure)
        }
      })

      let attemptResult: AttemptClassification
      if (outcome.ok) {
        const evaluation = evaluateCanaryTranslation(outcome.text)
        attemptResult = evaluation.healthy
          ? { healthy: true }
          : { healthy: false, kind: "output_invalid", reason: evaluation.reason }
      } else {
        attemptResult = classifyProviderFailures(attemptFailures)
      }

      if (attemptResult.healthy) {
        result = { healthy: true }
        safeLog({ type: "canary_pass", status: attempt, detail: outcome.providerId ?? undefined })
        break
      }

      result = { healthy: false, reason: attemptResult.reason }
      attemptKinds.push(attemptResult.kind)
      safeLog({ type: "canary_attempt_failed", status: attempt, detail: attemptResult.reason })

      // 401／403／404 等設定或授權錯誤重試也不會變好，直接跳出省下配額與等待時間。
      if (attemptResult.kind === "permanent") break

      if (attempt < CANARY_MAX_IN_RUN_ATTEMPTS) {
        await sleep(retryDelayMs)
      }
    }
  }

  const {
    state: prevState,
    unavailable: stateUnavailable,
    hasStoredValue
  } = await loadCanaryState(env, threshold)

  if (!result.healthy) {
    const nextFailures = (prevState?.consecutiveFailures ?? 0) + 1
    const overallKind = combineRunFailureKind(attemptKinds)
    safeLog({ type: "canary_fail", status: nextFailures, detail: result.reason })

    // 故障期間只在第一次達標告警時推播；且刻意不重寫 KV，讓原本 24 小時 TTL 自然倒數，
    // 確保長時間故障隔天仍會再提醒一次。
    if (prevState?.alerted) return result

    const immediateAlert = overallKind === "permanent" || overallKind === "output_invalid"
    const shouldAlert = stateUnavailable || immediateAlert || nextFailures >= threshold

    if (!shouldAlert) {
      safeLog({
        type: "canary_failure_suppressed",
        status: nextFailures,
        detail: `${overallKind}:${result.reason}`
      })
      await saveCanaryState(env, {
        version: 1,
        consecutiveFailures: nextFailures,
        alerted: false,
        lastReason: result.reason,
        lastKind: overallKind,
        updatedAt: now()
      })
      return result
    }

    const delivered = await sendAlert(
      buildFailureAlertMessage(
        overallKind,
        result.reason,
        nextFailures,
        threshold,
        stateUnavailable
      ),
      env
    )

    // 只有「真的送達」才把 alerted 記成 true。推播失敗時仍要保留 consecutiveFailures 並維持
    // alerted: false，讓下一輪（一小時後）直接重試告警，而不是重新累計門檻或靜音 24 小時。
    if (!delivered) safeLog({ type: "canary_alert_delivery_failed", detail: result.reason })
    await saveCanaryState(env, {
      version: 1,
      consecutiveFailures: nextFailures,
      alerted: delivered,
      lastReason: result.reason,
      lastKind: overallKind,
      updatedAt: now()
    })
    return result
  }

  if (prevState?.alerted) {
    // 恢復通知只在先前真的發過告警時才送；若只是暫時累計 1 次失敗就被壓下來，不該補送「已恢復」。
    const recoveryDelivered = await sendAlert("✅ 翻譯功能已恢復\n金絲雀重新翻譯成功。", env)
    // 恢復通知沒送到仍清掉故障狀態，避免下一次新故障被殘留的 alerted: true 靜音。
    if (!recoveryDelivered) safeLog({ type: "canary_recovery_delivery_failed" })
  }
  if (hasStoredValue) {
    await saveCanaryState(env, null)
  }
  return result
}
