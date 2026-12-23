// 檔案用途：鎖住 Care Translation Benchmark v0 題庫的結構不變量，並用共用比對規則驗證每題的參考譯文能通過自己的檢查。
// 所在層：test/fixtures，只驗證 scripts/fixtures/benchmark/ 的資料，不碰 src/；比對規則的實作住在 scripts/benchmarkRules.ts。
// 主要關聯：scripts/fixtures/benchmark/care-translation-v0.json（題庫）、docs/quality/care-translation-benchmark.md（規格）、scripts/benchmark-translation.ts（Issue #73 跑分腳本，與本檔共用同一套規則）。

import { describe, it, expect } from "vitest"
import fixtureRaw from "../../scripts/fixtures/benchmark/care-translation-v0.json?raw"
import {
  containsAnyOf,
  isHardPass,
  normalizeForMatch,
  numberTokens,
  runHardChecks,
  SIMPLIFIED_LEAK_CHARS,
  type BenchmarkFixture,
  type BenchmarkItem
} from "../../scripts/benchmarkRules"

// 失敗模式目錄以 docs 為準；這裡複製一份 id 清單，是為了讓「題庫用了目錄外的 id」在 CI 就被抓到，而不是等跑分腳本才發現。
const FAILURE_MODE_CATALOG = [
  "wrong-person",
  "reversed-action",
  "dropped-negation",
  "dropped-condition",
  "wrong-time",
  "wrong-quantity",
  "taiwan-specific-term",
  "elliptical-context",
  "over-commanding",
  "added-medical-advice",
  "guessing-under-uncertainty",
  "name-place-handling"
] as const

// Issue #71 要求的題數區間與每個失敗模式的最低題數。
const ZH_ITEM_RANGE = { min: 30, max: 40 }
const ID_ITEM_RANGE = { min: 10, max: 15 }
const MIN_ITEMS_PER_FAILURE_MODE = 3

const fixture = JSON.parse(fixtureRaw) as BenchmarkFixture
const items = fixture.items

describe("care-translation-v0 fixture structure", () => {
  it("has the expected top-level shape", () => {
    expect(fixture.version).toBe("v0")
    expect(fixture.spec).toBe("docs/quality/care-translation-benchmark.md")
    expect(Array.isArray(items)).toBe(true)
  })

  it("keeps the item counts inside the ranges Issue #71 asked for", () => {
    const zhCount = items.filter((item) => item.mode === "zh").length
    const idCount = items.filter((item) => item.mode === "id").length
    expect(zhCount).toBeGreaterThanOrEqual(ZH_ITEM_RANGE.min)
    expect(zhCount).toBeLessThanOrEqual(ZH_ITEM_RANGE.max)
    expect(idCount).toBeGreaterThanOrEqual(ID_ITEM_RANGE.min)
    expect(idCount).toBeLessThanOrEqual(ID_ITEM_RANGE.max)
  })

  it("uses unique ids whose prefix matches the mode", () => {
    const ids = items.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const item of items) {
      expect(item.id).toMatch(/^(zh|id)-\d{3}$/)
      expect(item.id.startsWith(`${item.mode}-`)).toBe(true)
      expect(["zh", "id"]).toContain(item.mode)
    }
  })

  it("fills every required field with non-empty values", () => {
    for (const item of items) {
      expect(item.source.trim().length, item.id).toBeGreaterThan(0)
      expect(item.notes.trim().length, item.id).toBeGreaterThan(0)
      expect(item.failureModes.length, item.id).toBeGreaterThan(0)
      expect(Array.isArray(item.mustContain), item.id).toBe(true)
      expect(Array.isArray(item.mustNotContain), item.id).toBe(true)
      for (const group of item.mustContain) {
        expect(
          group.split("|").every((alt) => alt.trim().length > 0),
          `${item.id}: ${group}`
        ).toBe(true)
      }
      // mustNotContain 不支援「|」：每個禁止字串各自獨立，才不會有人把它讀成「這幾個都不能出現」或「任一個」的歧義。
      for (const forbidden of item.mustNotContain) {
        expect(forbidden.trim().length, item.id).toBeGreaterThan(0)
        expect(forbidden.includes("|"), `${item.id}: ${forbidden}`).toBe(false)
      }
      for (const token of item.expectedNumbers ?? []) {
        expect(token, item.id).toMatch(/^\d+$/)
      }
    }
  })

  it("only uses failure modes from the catalog and covers each one at least three times", () => {
    const counts = new Map<string, number>()
    for (const item of items) {
      for (const mode of item.failureModes) {
        expect(FAILURE_MODE_CATALOG, `${item.id}: ${mode}`).toContain(mode)
        counts.set(mode, (counts.get(mode) ?? 0) + 1)
      }
    }
    for (const mode of FAILURE_MODE_CATALOG) {
      expect(counts.get(mode) ?? 0, mode).toBeGreaterThanOrEqual(MIN_ITEMS_PER_FAILURE_MODE)
    }
  })

  it("keeps sources free of digits that the reference could not reproduce", () => {
    // 若題目來源含數字但沒有 expectedNumbers，參考譯文就必須原樣保留那些數字；這在下面的 reference 測試裡驗證。
    // 這裡只確認 expectedNumbers 覆寫時真的有理由（來源必須含數字），避免無意義的覆寫。
    for (const item of items) {
      if (item.expectedNumbers) {
        expect(numberTokens(item.source).size, item.id).toBeGreaterThan(0)
      }
    }
  })
})

describe("care-translation-v0 reference translations pass their own hard checks", () => {
  // 每一題的參考譯文都要能通過自己的 mustContain／mustNotContain／數字規則，
  // 否則代表檢查字串寫錯（例如禁止字串其實是合法否定式的一部分），跑分時會把正確譯文判成 FAIL。
  for (const item of items) {
    it(`${item.id} reference satisfies the machine-checkable hard rules`, () => {
      expect(item.reference, `${item.id} v0 requires a reference`).toBeTruthy()
      const result = runHardChecks(item, item.reference ?? "")
      expect(result, item.id).toEqual({
        missingMustContain: [],
        hitMustNotContain: [],
        missingNumbers: [],
        repeatedSource: false,
        hitLabelMarkers: [],
        simplifiedLeak: [],
        missingStyle: [],
        hitStyleForbidden: []
      })
      expect(isHardPass(result)).toBe(true)
    })
  }
})

describe("hard-check reference implementation", () => {
  const baseItem: BenchmarkItem = {
    id: "zh-999",
    mode: "zh",
    source: "",
    failureModes: ["wrong-quantity"],
    mustContain: [],
    mustNotContain: [],
    notes: "測試用"
  }

  it("treats 500mg → 50mg and 50mg → 500mg both as missing numbers", () => {
    expect(
      runHardChecks({ ...baseItem, source: "一次 500mg" }, "500 mg sekali").missingNumbers
    ).toEqual([])
    expect(
      runHardChecks({ ...baseItem, source: "一次 500mg" }, "50 mg sekali").missingNumbers
    ).toEqual(["500"])
    expect(
      runHardChecks({ ...baseItem, source: "一次 50mg" }, "500 mg sekali").missingNumbers
    ).toEqual(["50"])
  })

  it("accepts Indonesian thousands separators, full-width digits and leading zeros", () => {
    expect(numberTokens("1,500 元")).toEqual(new Set(["1500"]))
    expect(numberTokens("NT$1.500")).toEqual(new Set(["1500"]))
    expect(numberTokens("Rp 1.500.000")).toEqual(new Set(["1500000"]))
    expect(numberTokens("１２點")).toEqual(new Set(["12"]))
    expect(numberTokens("jam 08.30")).toEqual(new Set(["8", "30"]))
    expect(numberTokens("0,5 tablet")).toEqual(new Set(["0", "5"]))
  })

  it("lets expectedNumbers override the source digits for date formats", () => {
    const item = { ...baseItem, source: "4/3 回診", expectedNumbers: ["3"] }
    expect(runHardChecks(item, "kontrol tanggal 3 April").missingNumbers).toEqual([])
    expect(
      runHardChecks({ ...item, expectedNumbers: undefined }, "kontrol tanggal 3 April")
        .missingNumbers
    ).toEqual(["4"])
  })

  it("matches any-of groups case-insensitively and reports forbidden hits", () => {
    const item = {
      ...baseItem,
      source: "藥不要自己加",
      mustContain: ["jangan|tidak boleh", "obat"],
      mustNotContain: ["sebaiknya"]
    }
    expect(isHardPass(runHardChecks(item, "Tolong JANGAN menambah obatnya sendiri ya."))).toBe(true)
    const softened = runHardChecks(item, "Sebaiknya jangan menambah obat sendiri ya.")
    expect(softened.hitMustNotContain).toEqual(["sebaiknya"])
    expect(isHardPass(softened)).toBe(false)
  })

  it("flags repeated source text, label markers and simplified characters", () => {
    const zhItem = { ...baseItem, source: "阿嬤的藥吃了嗎？" }
    expect(
      runHardChecks(zhItem, "阿嬤的藥吃了嗎？ Apakah Ama sudah minum obat?").repeatedSource
    ).toBe(true)
    expect(runHardChecks(zhItem, "【翻譯】Apakah Ama sudah minum obat?").hitLabelMarkers).toEqual([
      "【"
    ])
    expect(runHardChecks(zhItem, "翻譯：Apakah Ama sudah minum obat?").hitLabelMarkers).toEqual([
      "翻譯:"
    ])
    const idItem: BenchmarkItem = {
      ...baseItem,
      id: "id-999",
      mode: "id",
      source: "sudah minum obat?"
    }
    expect(runHardChecks(idItem, "已经吃药了吗？").simplifiedLeak).toEqual(
      ["药", "经", "吗"].filter((ch) => SIMPLIFIED_LEAK_CHARS.includes(ch))
    )
    expect(runHardChecks(idItem, "已經吃藥了嗎？").simplifiedLeak).toEqual([])
  })
})
