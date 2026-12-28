// 檔案用途：決定每種任務由哪些 provider 依序服務（含 fallback 與熔斷跳過）、預估最壞成本、依實際成功者計價，並統一執行與記錄。
// 所在層：src/translate，是 webhook 與 metering 唯一需要認識的「provider 入口」；webhook 不再直接 import 任何廠商 client。
// 主要關聯：registry 收錄 src/translate/providers/*.ts；熔斷狀態委由 src/translate/circuitBreaker.ts；src/webhook/ 的三條 handler 呼叫 run*；src/billing/metering.ts 呼叫 estimateTaskUnits／priceTask。

import type { Env } from "../config/env"
import { safeLog } from "../privacy/logGuard"
import { sendThrottledAlert } from "../ops/alert"
import { createCircuitBreaker, type CircuitBreaker, type CircuitState } from "./circuitBreaker"
import type { LanguageMode } from "./languageDetect"
import type { ShortContextEntry } from "./shortContext"
import {
  calculateProviderUnits,
  type InlineMedia,
  type ProviderCallOptions,
  type ProviderFailure,
  type ProviderFailureKind,
  type ProviderOutcome,
  type TranslationProvider,
  type TranslationProviderId,
  type TranslationTask
} from "./provider"
import { geminiProvider } from "./providers/gemini"
import { googleTranslateProvider } from "./providers/googleTranslate"
import { openaiProvider } from "./providers/openai"

// 新 provider 實作契約後加進這裡；只有完成照護語氣能力與定價評估者，才應加入下方 TASK_PROVIDER_ORDER。
export const TRANSLATION_PROVIDERS: readonly TranslationProvider[] = [
  openaiProvider,
  geminiProvider,
  googleTranslateProvider
]

// 每種任務的優先順序，順序即 fallback 順序。文字有 key 時先走 Sol（品質優先，失敗回 Gemini），語音與照片只有 Gemini 支援。
// google_translate 刻意先不放進這裡（步驟 2 僅供 benchmark 對照）：避免設定 GOOGLE_TRANSLATE_API_KEY 時
// 每則真實訊息都印出 translation_provider_skipped 噪音；待步驟 3 補上語氣後處理與定價後再明確納入。
// 語音的「翻譯逐字稿」步驟也走 audio 這條 chain 而不是 text：這是沿用原本行為（語音翻譯一律 Gemini），不是新決定；
// 要改的話請連 audio 的計價一起重新評估，因為語音是以整個任務、而不是以步驟計費。
const TASK_PROVIDER_ORDER: Record<TranslationTask, TranslationProviderId[]> = {
  text: ["openai", "gemini"],
  audio: ["gemini"],
  photo: ["gemini"]
}

type ProviderOperation = "translateText" | "transcribeAudio" | "recognizePhoto"

// 一個任務需要哪些操作；provider 少任何一個就不算支援該任務，避免語音走到一半才發現沒人會翻譯。
const TASK_OPERATIONS: Record<TranslationTask, ProviderOperation[]> = {
  text: ["translateText"],
  audio: ["transcribeAudio", "translateText"],
  photo: ["recognizePhoto"]
}

export const supportsTask = (provider: TranslationProvider, task: TranslationTask): boolean =>
  calculateProviderUnits(provider.pricing, task) !== undefined &&
  TASK_OPERATIONS[task].every((operation) => typeof provider[operation] === "function")

type TextTranslationTask = Extract<TranslationTask, "text" | "audio">

export interface TranslationRunOptions {
  // chain 全數失敗時要不要主動推播告警。見 runChain 的說明。
  alertOnExhausted?: boolean
  // 選填的失敗觀測勾點，讓金絲雀能分辨暫時性錯誤／熔斷開啟與設定錯誤／截斷等異常。
  onFailure?: (failure: ProviderFailure) => void
  // 極短窗對話上下文；僅在 SHORT_CONTEXT_ENABLED 開啟且為聊天文字任務時由 handler 傳入。
  context?: readonly ShortContextEntry[]
}

export interface ProviderRouterOptions {
  // 每個 router 預設持有獨立的熔斷器實例，避免測試間互相污染；defaultRouter 才會共用單一 in-isolate 實例。
  circuitBreaker?: CircuitBreaker
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError"

// registry 可注入，讓測試與未來的 provider 比較腳本能塞假的或額外的 provider，不必動全域清單。
export const createProviderRouter = (
  registry: readonly TranslationProvider[],
  routerOptions: ProviderRouterOptions = {}
) => {
  const circuitBreaker = routerOptions.circuitBreaker ?? createCircuitBreaker()
  const getProvider = (id: TranslationProviderId): TranslationProvider => {
    const provider = registry.find((candidate) => candidate.id === id)
    if (!provider) throw new Error(`unknown translation provider: ${id}`)
    return provider
  }

  const resolveProviderChain = (task: TranslationTask, env: Env): TranslationProvider[] => {
    const chain: TranslationProvider[] = []
    for (const id of TASK_PROVIDER_ORDER[task]) {
      const provider = getProvider(id)
      if (!provider.isConfigured(env) || !supportsTask(provider, task)) continue
      if (!provider.capabilities.caregiverTone) {
        // 純機器翻譯的輸出不能直接回給使用者；語氣後處理層存在之前先排除，並留 log 讓人看得到它被跳過。
        safeLog({
          type: "translation_provider_skipped",
          detail: `${provider.id}:no_caregiver_tone`
        })
        continue
      }
      chain.push(provider)
    }
    return chain
  }

  // 預檢用：這則訊息「最壞」會花多少。取 chain 內最貴者，因為 fallback 之前無法知道最後由誰成功。
  // 沒有任何 provider 可用時回 0：後面 run* 會直接失敗、使用者收到道歉，不會有人被扣量。
  const estimateTaskUnits = (task: TranslationTask, env: Env, durationMs?: number): number => {
    const prices = resolveProviderChain(task, env).map(
      (provider) => calculateProviderUnits(provider.pricing, task, durationMs) ?? 0
    )
    return prices.length > 0 ? Math.max(...prices) : 0
  }

  // 結帳用：依「實際成功」的 provider 計價。查不到價格代表程式邏輯錯（router 不會派沒標價的任務），
  // 寧可炸出來讓 webhook 的 catch 發告警，也不要靜默記成 0 或亂數。
  const priceTask = (
    task: TranslationTask,
    providerId: TranslationProviderId,
    durationMs?: number
  ): number => {
    const units = calculateProviderUnits(getProvider(providerId).pricing, task, durationMs)
    if (units === undefined) {
      throw new Error(`translation provider ${providerId} has no price for task ${task}`)
    }
    return units
  }

  // alertOnExhausted 預設 true：真實使用者收到道歉訊息，就該有人被通知。
  // 唯一會關掉的是金絲雀（src/ops/canary.ts）——它本來就在「刻意探測有沒有壞」，
  // 失敗時由它自己發一則帶前後文、而且會去重的告警；若這裡也發，每小時故障都會變成多則重複推播，
  // 反而把真正的告警洗掉。
  const runChain = async (
    task: TranslationTask,
    step: string,
    env: Env,
    operation: (
      provider: TranslationProvider,
      callOptions: ProviderCallOptions
    ) => Promise<string | null> | undefined,
    { alertOnExhausted = true, onFailure }: TranslationRunOptions = {}
  ): Promise<ProviderOutcome> => {
    const chain = resolveProviderChain(task, env)
    if (chain.length === 0) {
      safeLog({ type: "translation_provider_unavailable", detail: step })
    }

    let skippedByCircuitCount = 0

    for (const provider of chain) {
      // 熔斷檢查放在 runChain 而非 resolveProviderChain：estimateTaskUnits 仍需依設定估最壞成本，
      // 避免冷卻期滿剛好由探測請求成功時，預檢只看低價卻在結帳時扣高價。
      const attempt = circuitBreaker.beginCall(provider.id)
      if (!attempt.allowed) {
        skippedByCircuitCount += 1
        safeLog({
          type: "provider_circuit_skipped",
          detail: `${provider.id}:${step}:${attempt.state}`
        })
        // 讓金絲雀知道此 provider 是因熔斷冷卻被跳過，而不是靜默落入 unknown。
        onFailure?.({ providerId: provider.id, kind: "circuit_open" })
        continue
      }
      if (attempt.transitionedToHalfOpen) {
        safeLog({ type: "provider_circuit_half_open", detail: `${provider.id}:${step}` })
      }

      // 沿用既有的 log 事件名（gemini_call_start／openai_call_end…），wrangler tail 的觀察方式不用改。
      safeLog({ type: `${provider.id}_call_start`, detail: step })
      let text: string | null = null
      let reportedFailure: ProviderFailureKind | undefined
      let caughtError: unknown
      let threw = false
      const callOptions: ProviderCallOptions = {
        onFailure: (kind) => {
          reportedFailure = kind
        }
      }
      try {
        text = (await operation(provider, callOptions)) ?? null
      } catch (error) {
        // 契約規定 adapter 不該 throw；萬一有 adapter 違約，這裡接住當成失敗往下 fallback，
        // 使用者才一定拿得到道歉訊息，而不是整個事件炸掉、什麼都收不到。
        threw = true
        caughtError = error
        safeLog({ type: `${provider.id}_call_failed`, detail: step })
      }
      safeLog({ type: `${provider.id}_call_end`, status: text ? 200 : 500, detail: step })
      if (text) {
        const transition = circuitBreaker.recordSuccess(provider.id, attempt.generation)
        if (transition) {
          safeLog({ type: "provider_circuit_closed", detail: `${provider.id}:${step}` })
        }
        return { ok: true, text, providerId: provider.id }
      }

      const failureKind =
        reportedFailure ?? (threw ? (isAbortError(caughtError) ? "timeout" : "thrown") : undefined)
      onFailure?.({ providerId: provider.id, kind: failureKind })
      const transition = circuitBreaker.recordFailure(provider.id, failureKind, attempt.generation)
      if (transition) {
        safeLog({
          type: "provider_circuit_opened",
          status: transition.consecutiveFailures,
          detail: `${provider.id}:${failureKind ?? "unknown"}${transition.reopened ? ":reopened" : ""}`
        })
      }
    }

    if (chain.length > 0 && skippedByCircuitCount === chain.length) {
      safeLog({ type: "translation_all_circuits_open", detail: step })
    }

    // 走到這裡代表「chain 裡每一家都失敗」，使用者正要收到道歉訊息。
    // 2026-09-19 的截斷事故之所以拖著沒被發現，就是因為這條路徑以前完全不出聲：
    // 只有 webhook 丟出例外時才告警，而「兩家都乖乖回 null」不是例外，所以維運端什麼都看不到，
    // 只能等使用者自己在 LINE 上發現翻譯壞了。全數失敗本來就是事故等級，必須主動通知。
    // 告警內容只帶步驟標籤（text／audio_transcript…），不帶訊息內容，維持 logGuard 的隱私界線。
    safeLog({ type: "translation_chain_exhausted", detail: step })
    if (alertOnExhausted) {
      // 走節流且以 step 分鍵：provider 掛掉時每一則訊息都會走到這裡，不節流會一則訊息推一則告警；
      // 分 step 是因為 text 與 audio_transcript 等可能是不同 provider 壞掉，各自至少要通知一次。
      await sendThrottledAlert(
        `translation-chain-exhausted:${step}`,
        `翻譯全數失敗（${step}）：使用者已收到道歉訊息，請檢查 provider 狀態`,
        env
      )
    }

    return { ok: false, text: null, providerId: null }
  }

  // 文字翻譯有兩個呼叫端：聊天文字（text 任務）與語音逐字稿的翻譯步驟（audio 任務）；task 同時決定 chain 與 log 標籤。
  const runTextTranslation = (
    task: TextTranslationTask,
    mode: LanguageMode,
    text: string,
    env: Env,
    options: TranslationRunOptions = {}
  ): Promise<ProviderOutcome> => {
    const logLabel = task === "audio" ? "audio_translation" : "text"
    const { context, ...runOptions } = options
    return runChain(
      task,
      logLabel,
      env,
      (provider, callOptions) =>
        // 空上下文時不附帶多餘欄位，避免破壞既有 provider 請求形狀與呼叫斷言。
        provider.translateText?.(
          context && context.length > 0
            ? { mode, text, logLabel, context }
            : { mode, text, logLabel },
          env,
          callOptions
        ),
      runOptions
    )
  }

  const runAudioTranscription = (audio: InlineMedia, env: Env): Promise<ProviderOutcome> =>
    runChain("audio", "audio_transcript", env, (provider, callOptions) =>
      provider.transcribeAudio?.({ audio }, env, callOptions)
    )

  const runPhotoRecognition = (photo: InlineMedia, env: Env): Promise<ProviderOutcome> =>
    runChain("photo", "photo", env, (provider, callOptions) =>
      provider.recognizePhoto?.({ photo }, env, callOptions)
    )

  const getCircuitState = (providerId: TranslationProviderId): CircuitState =>
    circuitBreaker.getState(providerId)

  const getCircuitSnapshot = (providerId: TranslationProviderId) =>
    circuitBreaker.getSnapshot(providerId)

  const resetCircuitBreaker = (providerId?: TranslationProviderId): void =>
    circuitBreaker.reset(providerId)

  return {
    getProvider,
    resolveProviderChain,
    estimateTaskUnits,
    priceTask,
    runTextTranslation,
    runAudioTranscription,
    runPhotoRecognition,
    getCircuitState,
    getCircuitSnapshot,
    resetCircuitBreaker
  }
}

const defaultCircuitBreaker = createCircuitBreaker()
const defaultRouter = createProviderRouter(TRANSLATION_PROVIDERS, {
  circuitBreaker: defaultCircuitBreaker
})

export const {
  getProvider: getTranslationProvider,
  resolveProviderChain,
  estimateTaskUnits,
  priceTask,
  runTextTranslation,
  runAudioTranscription,
  runPhotoRecognition,
  getCircuitState: getProviderCircuitState,
  getCircuitSnapshot: getProviderCircuitSnapshot,
  resetCircuitBreaker: resetProviderCircuitBreaker
} = defaultRouter
