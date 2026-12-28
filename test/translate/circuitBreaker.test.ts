// 檔案用途：驗證翻譯 provider 輕量級熔斷器的狀態機（閉合→跳脫→冷卻→半開恢復／再跳脫）、併發探測與世代防污染。
// 所在層：test/translate，對應 src/translate/circuitBreaker.ts；以注入時鐘做決定性測試，無外部相依與等待。
// 主要關聯：src/translate/providerRouter.ts 依賴這裡的狀態轉換語意決定何時跳過 provider 與記錄安全 log。

import { describe, expect, it } from "vitest"
import {
  createCircuitBreaker,
  DEFAULT_CIRCUIT_COOLDOWN_MS,
  DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
  isCircuitBreakerFailureKind
} from "../../src/translate/circuitBreaker"

describe("circuitBreaker", () => {
  it("檢查預設門檻與非法設定 fail-loud", () => {
    expect(DEFAULT_CIRCUIT_FAILURE_THRESHOLD).toBe(3)
    expect(DEFAULT_CIRCUIT_COOLDOWN_MS).toBe(60_000)
    expect(() => createCircuitBreaker({ failureThreshold: 0 })).toThrow(/failureThreshold/)
    expect(() => createCircuitBreaker({ failureThreshold: 1.5 })).toThrow(/failureThreshold/)
    expect(() => createCircuitBreaker({ cooldownMs: -1 })).toThrow(/cooldownMs/)
    expect(() => createCircuitBreaker({ cooldownMs: Number.NaN })).toThrow(/cooldownMs/)
  })

  it("只有 timeout／rate_limit／service_unavailable 屬於會跳脫的失敗類別", () => {
    expect(isCircuitBreakerFailureKind("timeout")).toBe(true)
    expect(isCircuitBreakerFailureKind("rate_limit")).toBe(true)
    expect(isCircuitBreakerFailureKind("service_unavailable")).toBe(true)

    expect(isCircuitBreakerFailureKind("api_error")).toBe(false)
    expect(isCircuitBreakerFailureKind("fetch_error")).toBe(false)
    expect(isCircuitBreakerFailureKind("truncated")).toBe(false)
    expect(isCircuitBreakerFailureKind("empty")).toBe(false)
    expect(isCircuitBreakerFailureKind("not_configured")).toBe(false)
    expect(isCircuitBreakerFailureKind("thrown")).toBe(false)
    expect(isCircuitBreakerFailureKind(undefined)).toBe(false)
  })

  it("閉合狀態連續累計可跳脫失敗達門檻後開啟，冷卻期內直接拒絕請求", () => {
    let now = 1_000
    const breaker = createCircuitBreaker({
      failureThreshold: 3,
      cooldownMs: 30_000,
      now: () => now
    })

    expect(breaker.getSnapshot("openai")).toEqual({
      state: "closed",
      consecutiveFailures: 0,
      openedAt: null,
      probeInFlight: false
    })

    const a1 = breaker.beginCall("openai")
    expect(a1).toMatchObject({ allowed: true, state: "closed", isProbe: false })
    if (!a1.allowed) throw new Error("expected allowed")
    expect(breaker.recordFailure("openai", "timeout", a1.generation)).toBeNull()

    const a2 = breaker.beginCall("openai")
    if (!a2.allowed) throw new Error("expected allowed")
    expect(breaker.recordFailure("openai", "rate_limit", a2.generation)).toBeNull()

    const a3 = breaker.beginCall("openai")
    if (!a3.allowed) throw new Error("expected allowed")
    const opened = breaker.recordFailure("openai", "service_unavailable", a3.generation)
    expect(opened).toEqual({ from: "closed", to: "open", consecutiveFailures: 3 })

    expect(breaker.getState("openai")).toBe("open")
    expect(breaker.getSnapshot("openai")).toEqual({
      state: "open",
      consecutiveFailures: 3,
      openedAt: 1_000,
      probeInFlight: false
    })

    now = 30_999
    expect(breaker.beginCall("openai")).toEqual({ allowed: false, state: "open" })
  })

  it("非熔斷型失敗不增加計數也不清零；只有成功才會重置連續失敗數", () => {
    const breaker = createCircuitBreaker({ failureThreshold: 3 })

    breaker.recordFailure("gemini", "timeout")
    breaker.recordFailure("gemini", "timeout")
    // 中間夾一次截斷或 400 不應歸零，因為上游還沒證明自己恢復正常。
    breaker.recordFailure("gemini", "truncated")
    breaker.recordFailure("gemini", "api_error")
    expect(breaker.getSnapshot("gemini").consecutiveFailures).toBe(2)
    expect(breaker.getState("gemini")).toBe("closed")

    breaker.recordSuccess("gemini")
    expect(breaker.getSnapshot("gemini").consecutiveFailures).toBe(0)

    breaker.recordFailure("gemini", "timeout")
    expect(breaker.getSnapshot("gemini").consecutiveFailures).toBe(1)
    expect(breaker.getState("gemini")).toBe("closed")
  })

  it("冷卻到期後進入 half-open：只放行一筆探測，成功即關閉恢復", () => {
    let now = 0
    const breaker = createCircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 10_000,
      now: () => now
    })

    breaker.recordFailure("openai", "timeout")
    breaker.recordFailure("openai", "timeout")
    expect(breaker.getState("openai")).toBe("open")

    now = 10_000
    // getState 只反映已到期，不得搶佔 probe 名額。
    expect(breaker.getState("openai")).toBe("half-open")
    expect(breaker.getSnapshot("openai").probeInFlight).toBe(false)

    const probe = breaker.beginCall("openai")
    expect(probe).toMatchObject({
      allowed: true,
      state: "half-open",
      isProbe: true,
      transitionedToHalfOpen: true
    })
    if (!probe.allowed) throw new Error("expected probe allowed")

    // 探測期間第二筆併發請求立即被擋掉走 fallback，避免驚群。
    expect(breaker.beginCall("openai")).toEqual({ allowed: false, state: "half-open" })

    const closed = breaker.recordSuccess("openai", probe.generation)
    expect(closed).toEqual({ from: "half-open", to: "closed", consecutiveFailures: 0 })
    expect(breaker.getSnapshot("openai")).toEqual({
      state: "closed",
      consecutiveFailures: 0,
      openedAt: null,
      probeInFlight: false
    })
  })

  it("half-open 探測再遇可跳脫失敗時重啟冷卻；遇非跳脫失敗則釋放探測鎖", () => {
    let now = 0
    const breaker = createCircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 10_000,
      now: () => now
    })

    breaker.recordFailure("openai", "rate_limit")
    breaker.recordFailure("openai", "rate_limit")

    now = 10_000
    const firstProbe = breaker.beginCall("openai")
    if (!firstProbe.allowed) throw new Error("expected probe allowed")
    expect(breaker.recordFailure("openai", "truncated", firstProbe.generation)).toBeNull()
    expect(breaker.getSnapshot("openai")).toMatchObject({
      state: "half-open",
      probeInFlight: false
    })

    const secondProbe = breaker.beginCall("openai")
    expect(secondProbe).toMatchObject({
      allowed: true,
      state: "half-open",
      isProbe: true,
      transitionedToHalfOpen: false
    })
    if (!secondProbe.allowed) throw new Error("expected second probe allowed")

    now = 12_000
    const reopened = breaker.recordFailure("openai", "service_unavailable", secondProbe.generation)
    expect(reopened).toEqual({
      from: "half-open",
      to: "open",
      consecutiveFailures: 3,
      reopened: true
    })
    expect(breaker.getSnapshot("openai").openedAt).toBe(12_000)

    now = 21_999
    expect(breaker.beginCall("openai")).toEqual({ allowed: false, state: "open" })
    now = 22_000
    expect(breaker.beginCall("openai").allowed).toBe(true)
  })

  it("provider 狀態彼此獨立，reset 可只清單一 provider 或全部", () => {
    const breaker = createCircuitBreaker({ failureThreshold: 1 })
    breaker.recordFailure("openai", "timeout")

    expect(breaker.getState("openai")).toBe("open")
    expect(breaker.getState("gemini")).toBe("closed")
    expect(breaker.beginCall("gemini").allowed).toBe(true)

    breaker.recordFailure("gemini", "rate_limit")
    breaker.reset("openai")
    expect(breaker.getState("openai")).toBe("closed")
    expect(breaker.getState("gemini")).toBe("open")

    breaker.reset()
    expect(breaker.getState("gemini")).toBe("closed")
  })

  it("忽略過期 generation 的遲到回報（含 reset 前發出的舊請求），避免誤關或污染新狀態", () => {
    const breaker = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 10_000 })

    const staleBeforeOpen = breaker.beginCall("openai")
    if (!staleBeforeOpen.allowed) throw new Error("expected allowed")
    const other = breaker.beginCall("openai")
    if (!other.allowed) throw new Error("expected allowed")

    breaker.recordFailure("openai", "timeout", other.generation)
    breaker.recordFailure("openai", "timeout", other.generation)
    expect(breaker.getState("openai")).toBe("open")

    // 熔斷前就飛出去的慢請求即使後來成功或失敗，也不能動到剛開啟的熔斷狀態。
    expect(breaker.recordSuccess("openai", staleBeforeOpen.generation)).toBeNull()
    expect(breaker.recordFailure("openai", "timeout", staleBeforeOpen.generation)).toBeNull()
    expect(breaker.getState("openai")).toBe("open")

    // reset 後才回來的舊請求也不得在新條目上累加失敗數或與新世代碼撞號。
    breaker.reset("openai")
    const freshAfterReset = breaker.beginCall("openai")
    if (!freshAfterReset.allowed) throw new Error("expected allowed")
    expect(freshAfterReset.generation).not.toBe(staleBeforeOpen.generation)
    expect(breaker.recordFailure("openai", "timeout", staleBeforeOpen.generation)).toBeNull()
    expect(breaker.getSnapshot("openai").consecutiveFailures).toBe(0)
  })

  it("未帶 generation 時仍忽略 open 狀態下遲到的成功與失敗回報", () => {
    let now = 5_000
    const breaker = createCircuitBreaker({
      failureThreshold: 1,
      cooldownMs: 10_000,
      now: () => now
    })

    breaker.recordFailure("openai", "timeout")
    expect(breaker.getState("openai")).toBe("open")

    now = 7_000
    expect(breaker.recordSuccess("openai")).toBeNull()
    expect(breaker.recordFailure("openai", "timeout")).toBeNull()
    expect(breaker.getSnapshot("openai").openedAt).toBe(5_000)
  })
})
