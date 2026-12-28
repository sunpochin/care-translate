// 檔案用途：實作翻譯 provider 的輕量級 in-isolate 熔斷器，避免上游連續逾時或限流時每則訊息都乾等。
// 所在層：src/translate，由 providerRouter.ts 依 provider id 追蹤健康狀態；純記憶體、無外部相依與 I/O。
// 主要關聯：失敗分類來自 src/translate/provider.ts；狀態轉換事件由 providerRouter.ts 透過 src/privacy/logGuard.ts 記錄。

import type { ProviderFailureKind, TranslationProviderId } from "./provider"

export type CircuitState = "closed" | "open" | "half-open"

// 連續觸發幾次上游逾時／限流／暫時不可用後跳脫；單次抖動交給 client 重試，連三次失敗已足以讓看護乾等約 45 秒。
export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3
// 開啟後的冷卻期：太短會反覆撞牆，太長會延誤恢復；60 秒可跨過多數 429 視窗與短暫 503 抖動。
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000

const TRIP_FAILURE_KINDS: ReadonlySet<ProviderFailureKind> = new Set([
  "timeout",
  "rate_limit",
  "service_unavailable"
])

// 只把代表上游不可用的失敗計入熔斷；MAX_TOKENS、空回應、400 等多半是單則訊息問題，
// 若也累計會把所有看護共用的 provider（尤其唯一支援語音與照片的 Gemini）整家關掉。
export const isCircuitBreakerFailureKind = (kind?: ProviderFailureKind): boolean =>
  kind !== undefined && TRIP_FAILURE_KINDS.has(kind)

export interface CircuitBreakerOptions {
  failureThreshold?: number
  cooldownMs?: number
  now?: () => number
}

export interface CircuitSnapshot {
  state: CircuitState
  consecutiveFailures: number
  openedAt: number | null
  probeInFlight: boolean
}

export type CircuitAttempt =
  | {
      allowed: true
      state: "closed" | "half-open"
      isProbe: boolean
      generation: number
      transitionedToHalfOpen: boolean
    }
  | {
      allowed: false
      state: "open" | "half-open"
    }

export interface CircuitTransition {
  from: CircuitState
  to: CircuitState
  consecutiveFailures: number
  reopened?: boolean
}

interface CircuitEntry {
  state: CircuitState
  consecutiveFailures: number
  openedAt: number | null
  probeInFlight: boolean
  // 單調遞增世代碼，避免熔斷前或 reset 前發出的慢請求回來後誤關／誤延後新一輪冷卻與探測。
  generation: number
}

export const createCircuitBreaker = (options: CircuitBreakerOptions = {}) => {
  const failureThreshold = options.failureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD
  const cooldownMs = options.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS
  const now = options.now ?? (() => Date.now())

  if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
    throw new Error(`circuit breaker failureThreshold must be an integer >= 1: ${failureThreshold}`)
  }
  if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
    throw new Error(`circuit breaker cooldownMs must be a finite number >= 0: ${cooldownMs}`)
  }

  const entries = new Map<TranslationProviderId, CircuitEntry>()
  // 不隨 reset 歸零，確保 reset 前就飛出去的請求無法與 reset 後的新條目撞號。
  let nextGeneration = 1

  const createInitialEntry = (): CircuitEntry => ({
    state: "closed",
    consecutiveFailures: 0,
    openedAt: null,
    probeInFlight: false,
    generation: nextGeneration++
  })

  const getOrCreateEntry = (providerId: TranslationProviderId): CircuitEntry => {
    let entry = entries.get(providerId)
    if (!entry) {
      entry = createInitialEntry()
      entries.set(providerId, entry)
    }
    return entry
  }

  // 只讀查詢冷卻是否已到期（顯示為 half-open），不佔用探測名額；實際送出請求前必須呼叫 beginCall。
  const getState = (providerId: TranslationProviderId): CircuitState => {
    const entry = entries.get(providerId)
    if (!entry) return "closed"
    if (entry.state === "open" && entry.openedAt !== null && now() - entry.openedAt >= cooldownMs) {
      return "half-open"
    }
    return entry.state
  }

  const getSnapshot = (providerId: TranslationProviderId): CircuitSnapshot => {
    const entry = entries.get(providerId)
    if (!entry) {
      return {
        state: "closed",
        consecutiveFailures: 0,
        openedAt: null,
        probeInFlight: false
      }
    }
    return {
      state: getState(providerId),
      consecutiveFailures: entry.consecutiveFailures,
      openedAt: entry.openedAt,
      probeInFlight: entry.probeInFlight
    }
  }

  const beginCall = (providerId: TranslationProviderId): CircuitAttempt => {
    const entry = getOrCreateEntry(providerId)

    if (entry.state === "closed") {
      return {
        allowed: true,
        state: "closed",
        isProbe: false,
        generation: entry.generation,
        transitionedToHalfOpen: false
      }
    }

    if (entry.state === "open") {
      if (entry.openedAt !== null && now() - entry.openedAt < cooldownMs) {
        return { allowed: false, state: "open" }
      }
      // 冷卻到期後只放行第一筆當探測，其餘併發請求秒切 fallback，避免驚群一起乾等逾時。
      entry.state = "half-open"
      entry.probeInFlight = true
      entry.generation = nextGeneration++
      return {
        allowed: true,
        state: "half-open",
        isProbe: true,
        generation: entry.generation,
        transitionedToHalfOpen: true
      }
    }

    if (entry.probeInFlight) {
      return { allowed: false, state: "half-open" }
    }
    // 上一筆探測遇到非熔斷型失敗而釋放了探測鎖，讓下一筆繼續嘗試探測恢復。
    entry.probeInFlight = true
    entry.generation = nextGeneration++
    return {
      allowed: true,
      state: "half-open",
      isProbe: true,
      generation: entry.generation,
      transitionedToHalfOpen: false
    }
  }

  const isStaleGeneration = (entry: CircuitEntry, generation?: number): boolean =>
    generation !== undefined && generation !== entry.generation

  const recordSuccess = (
    providerId: TranslationProviderId,
    generation?: number
  ): CircuitTransition | null => {
    const entry = entries.get(providerId)
    if (!entry || isStaleGeneration(entry, generation)) return null

    if (entry.state === "closed") {
      entry.consecutiveFailures = 0
      return null
    }

    if (entry.state === "half-open") {
      entry.state = "closed"
      entry.consecutiveFailures = 0
      entry.openedAt = null
      entry.probeInFlight = false
      entry.generation = nextGeneration++
      return { from: "half-open", to: "closed", consecutiveFailures: 0 }
    }

    // 冷卻期間忽略遲到的成功回報，避免舊請求把剛開啟的熔斷器提前關閉。
    return null
  }

  const recordFailure = (
    providerId: TranslationProviderId,
    kind?: ProviderFailureKind,
    generation?: number
  ): CircuitTransition | null => {
    let entry = entries.get(providerId)
    if (!entry) {
      // 帶 generation 卻查不到條目，代表中間曾執行 reset()；直接忽略，不讓舊請求污染新狀態。
      if (generation !== undefined) return null
      entry = createInitialEntry()
      entries.set(providerId, entry)
    }
    if (isStaleGeneration(entry, generation)) return null

    const shouldTrip = isCircuitBreakerFailureKind(kind)

    if (entry.state === "half-open") {
      if (shouldTrip) {
        entry.state = "open"
        entry.consecutiveFailures += 1
        entry.openedAt = now()
        entry.probeInFlight = false
        entry.generation = nextGeneration++
        return {
          from: "half-open",
          to: "open",
          consecutiveFailures: entry.consecutiveFailures,
          reopened: true
        }
      }
      // 探測拿到 400／截斷／空回應代表上游仍有回應，不重啟冷卻，但釋放探測鎖避免永遠卡在 half-open。
      entry.probeInFlight = false
      entry.generation = nextGeneration++
      return null
    }

    if (entry.state === "open") {
      return null
    }

    // 非熔斷型失敗既不累加也不歸零：兩次 timeout 中間夾一次截斷，不代表上游已恢復穩定。
    if (!shouldTrip) {
      return null
    }

    entry.consecutiveFailures += 1
    if (entry.consecutiveFailures < failureThreshold) {
      return null
    }

    entry.state = "open"
    entry.openedAt = now()
    entry.probeInFlight = false
    entry.generation = nextGeneration++
    return {
      from: "closed",
      to: "open",
      consecutiveFailures: entry.consecutiveFailures
    }
  }

  const reset = (providerId?: TranslationProviderId): void => {
    if (providerId) {
      entries.delete(providerId)
      return
    }
    entries.clear()
  }

  return {
    beginCall,
    recordSuccess,
    recordFailure,
    getState,
    getSnapshot,
    reset
  }
}

export type CircuitBreaker = ReturnType<typeof createCircuitBreaker>
