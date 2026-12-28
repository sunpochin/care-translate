// 檔案用途：照護危險訊號偵測（safetyGuard）的測試：既有的 appendUrgentWarningIfNeeded 對外行為、偵測引擎的正規化與子句規則，以及逐題跑 scripts/fixtures/safety/danger-signals-v0.json 的應觸發／不應觸發語料。
// 所在層：test/translate，對應 src/translate/safetyGuard.ts；語料檔的欄位定義在 docs/safety/danger-signal-detection.md。
// 主要關聯：webhook 三條路徑（text／audio／photo）的測試只驗證「有附加警訊」，訊號本身的覆蓋與誤報邊界都在這裡。

import { describe, it, expect } from "vitest"
import {
  containsDangerSignal,
  detectDangerSignals,
  appendUrgentWarningIfNeeded,
  DANGER_CATEGORIES,
  URGENT_WARNING
} from "../../src/translate/safetyGuard"
import fixtureRaw from "../../scripts/fixtures/safety/danger-signals-v0.json?raw"

type FixtureMode = "zh" | "id"

// 不觸發的理由目錄：語料用它標明「為什麼這句不該觸發」，測試強制每一種理由至少有題目，避免某類抑制規則沒有任何回歸測試。
const SUPPRESSION_CATALOG = [
  "negation",
  "hypothetical",
  "question",
  "history",
  "homonym",
  "object-not-person",
  "below-threshold",
  "no-signal"
] as const

interface FixtureItem {
  id: string
  mode: FixtureMode
  source: string
  expectedCategories: string[]
  suppression?: (typeof SUPPRESSION_CATALOG)[number]
  notes: string
}

interface Fixture {
  version: string
  spec: string
  items: FixtureItem[]
}

const fixture = JSON.parse(fixtureRaw) as Fixture
const items = fixture.items

// 每個類別在兩種語言都至少要有這麼多「應觸發」題，否則某個類別的印尼文說法可能完全沒被測到。
const MIN_TRIGGER_ITEMS_PER_CATEGORY_PER_MODE = 1
const MIN_ITEMS_PER_SUPPRESSION = 2

describe("danger-signals-v0 fixture structure", () => {
  it("has the expected top-level shape", () => {
    expect(fixture.version).toBe("v0")
    expect(fixture.spec).toBe("docs/safety/danger-signal-detection.md")
    expect(Array.isArray(items)).toBe(true)
  })

  it("uses unique ids whose prefix matches the mode", () => {
    const ids = items.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const item of items) {
      expect(item.id).toMatch(/^(zh|id)-\d{3}$/)
      expect(item.id.startsWith(`${item.mode}-`)).toBe(true)
    }
  })

  it("fills every required field and only uses known categories and suppression reasons", () => {
    for (const item of items) {
      expect(item.source.length, item.id).toBeGreaterThan(0)
      expect(item.notes.trim().length, item.id).toBeGreaterThan(0)
      expect(Array.isArray(item.expectedCategories), item.id).toBe(true)
      for (const category of item.expectedCategories) {
        expect(DANGER_CATEGORIES, `${item.id}: ${category}`).toContain(category)
      }
      // 不觸發的題目必須說明理由；應觸發的題目不該帶 suppression，否則讀的人會搞不清楚它到底該不該觸發。
      if (item.expectedCategories.length === 0) {
        expect(SUPPRESSION_CATALOG, `${item.id}: ${item.suppression}`).toContain(item.suppression)
      } else {
        expect(item.suppression, item.id).toBeUndefined()
      }
    }
  })

  it("covers every category in both languages and every suppression reason", () => {
    const triggerCounts = new Map<string, number>()
    const suppressionCounts = new Map<string, number>()
    for (const item of items) {
      for (const category of item.expectedCategories) {
        const key = `${item.mode}:${category}`
        triggerCounts.set(key, (triggerCounts.get(key) ?? 0) + 1)
      }
      if (item.suppression) {
        suppressionCounts.set(item.suppression, (suppressionCounts.get(item.suppression) ?? 0) + 1)
      }
    }
    for (const category of DANGER_CATEGORIES) {
      for (const mode of ["zh", "id"] as const) {
        expect(
          triggerCounts.get(`${mode}:${category}`) ?? 0,
          `${mode}:${category}`
        ).toBeGreaterThanOrEqual(MIN_TRIGGER_ITEMS_PER_CATEGORY_PER_MODE)
      }
    }
    for (const reason of SUPPRESSION_CATALOG) {
      expect(suppressionCounts.get(reason) ?? 0, reason).toBeGreaterThanOrEqual(
        MIN_ITEMS_PER_SUPPRESSION
      )
    }
  })
})

describe("danger-signals-v0 items", () => {
  // 應觸發：回報的類別必須包含預期的每一個；不應觸發：必須完全沒有命中。
  // 把邏輯改壞（例如把否定抑制拿掉、把某個 pattern 刪掉）時，這裡會逐題失敗並印出 id 與 notes。
  for (const item of items) {
    const label = `${item.id} ${item.expectedCategories.length > 0 ? "triggers" : "does not trigger"} (${item.notes})`
    it(label, () => {
      const detected = detectDangerSignals(item.source)
      if (item.expectedCategories.length === 0) {
        expect(detected, item.id).toEqual([])
        expect(containsDangerSignal(item.source), item.id).toBe(false)
      } else {
        for (const category of item.expectedCategories) {
          expect(detected, `${item.id} missing ${category}`).toContain(category)
        }
        expect(containsDangerSignal(item.source), item.id).toBe(true)
      }
    })
  }
})

describe("detectDangerSignals engine behaviour", () => {
  it("returns an empty list for empty input", () => {
    expect(detectDangerSignals("")).toEqual([])
    expect(containsDangerSignal("")).toBe(false)
  })

  it("returns each category at most once and in rule order", () => {
    const detected = detectDangerSignals("跌倒後意識不清，跌倒了兩次")
    expect(detected).toEqual(["unconscious", "fall"])
  })

  it("normalizes full-width digits so numeric thresholds still apply", () => {
    expect(detectDangerSignals("血壓１８５／１００")).toContain("vitals")
  })

  it("maps simplified characters used in the rules to traditional ones", () => {
    expect(detectDangerSignals("阿公呼吸困难")).toContain("breathing")
    expect(detectDangerSignals("没有呼吸困难")).toEqual([])
  })

  it("keeps negation scoped to its own clause", () => {
    expect(detectDangerSignals("沒有跌倒。頭撞到了")).toContain("fall")
    expect(detectDangerSignals("tidak jatuh, tapi kepalanya kejedot")).toContain("fall")
  })

  it("does not split '喘不過氣' at '不過'", () => {
    expect(detectDangerSignals("阿嬤喘不過氣")).toContain("breathing")
  })

  it("does not split decimals or blood pressure readings at '.' or ','", () => {
    expect(detectDangerSignals("suhunya 38.6")).toContain("fever")
    expect(detectDangerSignals("tensi 200,100")).toContain("vitals")
  })

  it("treats the negation inside a signal phrase as part of the signal, not as a suppressor", () => {
    expect(detectDangerSignals("她沒有意識")).toContain("unconscious")
    expect(detectDangerSignals("nenek tidak bernapas")).toContain("breathing")
  })

  it("ignores Indonesian negation that is too far from the signal", () => {
    // tidak 與 pingsan 之間隔了三個詞，不再視為否定 pingsan。
    expect(detectDangerSignals("nenek tidak mau makan dan pingsan")).toContain("unconscious")
  })
})

// PR #86 的 Codex review 抓到三個 P1 漏報（該叫卻不叫），每一句都留一個獨立的回歸測試。
describe("regressions from PR #86 review (missed signals)", () => {
  it("P1-1: Indonesian negation does not reach across a time connector (setelah)", () => {
    expect(detectDangerSignals("nenek tidak makan setelah jatuh")).toContain("fall")
  })

  it("P1-1: Indonesian negation only spans known filler words, not arbitrary words", () => {
    expect(detectDangerSignals("tidak pernah jatuh")).toEqual([])
    expect(detectDangerSignals("nggak ada yang jatuh")).toEqual([])
    expect(detectDangerSignals("tidak makan siang jatuh")).toContain("fall")
  })

  it("P1-2: Chinese hypothetical cue does not reach across a causal connector (因為)", () => {
    expect(detectDangerSignals("阿嬤不能走因為跌倒了")).toContain("fall")
  })

  it("P1-2: 不能／不可以 only count as hypothetical in instruction forms", () => {
    expect(detectDangerSignals("不能讓她自己去廁所會跌倒")).toEqual([])
    expect(detectDangerSignals("阿嬤不能動跌倒了")).toContain("fall")
  })

  it("P1-3: body temperature has no upper bound", () => {
    expect(detectDangerSignals("體溫43度")).toContain("fever")
    expect(detectDangerSignals("suhu 43 derajat")).toContain("fever")
    expect(detectDangerSignals("燒到 45")).toContain("fever")
  })

  it("P1-3: oxygen saturation has no lower bound", () => {
    expect(detectDangerSignals("血氧 45")).toContain("vitals")
    expect(detectDangerSignals("血氧 30")).toContain("vitals")
    expect(detectDangerSignals("saturasinya 40")).toContain("vitals")
  })

  it("P1-3: blood sugar has no upper bound", () => {
    expect(detectDangerSignals("血糖 1200")).toContain("vitals")
    expect(detectDangerSignals("血糖 1500")).toContain("vitals")
    expect(detectDangerSignals("gula darahnya 1200")).toContain("vitals")
  })

  it("P1-3: heart rate has no upper bound", () => {
    expect(detectDangerSignals("心跳 320")).toContain("vitals")
    expect(detectDangerSignals("心跳 300")).toContain("vitals")
    expect(detectDangerSignals("nadi 300")).toContain("vitals")
  })

  it("P1-3: blood pressure has no bounds in either direction", () => {
    expect(detectDangerSignals("血壓 250/140")).toContain("vitals")
    expect(detectDangerSignals("血壓 60/40")).toContain("vitals")
    expect(detectDangerSignals("血壓 300")).toContain("vitals")
    expect(detectDangerSignals("tensi 260/150")).toContain("vitals")
  })

  it("P1-3: still ignores values below the thresholds and non-measurement numbers", () => {
    expect(detectDangerSignals("體溫 37.9")).toEqual([])
    expect(detectDangerSignals("有點發燒 37.5")).toEqual([])
    expect(detectDangerSignals("血壓 120/80 正常")).toEqual([])
    expect(detectDangerSignals("血壓 9/19 量的")).toEqual([])
    expect(detectDangerSignals("體溫早上8點量38.5")).toContain("fever")
    expect(detectDangerSignals("血壓量了3次都190")).toContain("vitals")
    expect(detectDangerSignals("血壓藥 2 顆")).toEqual([])
    expect(detectDangerSignals("demam 2 hari")).toEqual([])
    expect(detectDangerSignals("今天38度好熱")).toEqual([])
  })

  it("P1-3: numeric rules still honour negation, hypothetical and question suppression", () => {
    expect(detectDangerSignals("血壓沒有超過 180")).toEqual([])
    expect(detectDangerSignals("tensi tidak sampai 180")).toEqual([])
    expect(detectDangerSignals("如果體溫超過 38 度要告訴我")).toEqual([])
    expect(detectDangerSignals("血壓 190 嗎")).toEqual([])
  })
})

describe("containsDangerSignal (legacy cases)", () => {
  it("detects a Chinese danger keyword", () => {
    expect(containsDangerSignal("阿公剛剛胸痛")).toBe(true)
  })

  it("detects an Indonesian danger keyword", () => {
    expect(containsDangerSignal("Kakek tiba-tiba pingsan")).toBe(true)
  })

  it("detects multiple danger keywords", () => {
    expect(containsDangerSignal("跌倒後意識不清")).toBe(true)
  })

  it("returns false when there is no danger signal", () => {
    expect(containsDangerSignal("今天天氣很好，阿嬤心情不錯")).toBe(false)
  })

  it("is case-insensitive for Indonesian keywords", () => {
    expect(containsDangerSignal("PINGSAN tadi pagi")).toBe(true)
  })
})

describe("appendUrgentWarningIfNeeded", () => {
  it("appends the warning when danger signal is present", () => {
    const result = appendUrgentWarningIfNeeded("阿公胸痛", "翻譯內容")

    expect(result).toContain(URGENT_WARNING)
  })

  it("does not append the warning when no danger signal is present", () => {
    const result = appendUrgentWarningIfNeeded("今天天氣很好", "翻譯內容")

    expect(result).not.toContain(URGENT_WARNING)
  })

  it("does not append the warning when the danger word is negated", () => {
    const result = appendUrgentWarningIfNeeded("阿公沒有胸痛", "翻譯內容")

    expect(result).not.toContain(URGENT_WARNING)
  })

  it("decides from the original text, so a failed translation still gets the warning", () => {
    const result = appendUrgentWarningIfNeeded("阿公胸痛", "翻譯暫時無法使用")

    expect(result).toContain(URGENT_WARNING)
  })

  it("does not duplicate the warning if already present", () => {
    const result = appendUrgentWarningIfNeeded("阿公胸痛", `翻譯內容\n\n${URGENT_WARNING}`)

    expect(result.split(URGENT_WARNING).length - 1).toBe(1)
  })

  it("appends the emergency contact number when configured and a danger signal is present", () => {
    const result = appendUrgentWarningIfNeeded("阿公胸痛", "翻譯內容", "0912-345-678")

    expect(result).toContain(URGENT_WARNING)
    expect(result).toContain("0912-345-678")
  })

  it("does not append a contact line when no emergency contact is configured", () => {
    const result = appendUrgentWarningIfNeeded("阿公胸痛", "翻譯內容")

    expect(result).toContain(URGENT_WARNING)
    expect(result).not.toContain("撥打")
  })

  it("does not append the contact number when there is no danger signal, even if configured", () => {
    const result = appendUrgentWarningIfNeeded("今天天氣很好", "翻譯內容", "0912-345-678")

    expect(result).not.toContain("0912-345-678")
  })

  it("truncates long reply bodies so urgent warning and contact stay within LINE 5000-char limit", () => {
    const longReply = "翻譯".repeat(2600)
    const result = appendUrgentWarningIfNeeded("阿公胸痛", longReply, "0912-345-678")

    expect(result.length).toBeLessThanOrEqual(5000)
    expect(result.endsWith(`${URGENT_WARNING}\n若情況緊急請撥打：0912-345-678`)).toBe(true)

    const hugeContact = appendUrgentWarningIfNeeded("阿公胸痛", "翻譯", "0".repeat(5200))
    expect(hugeContact.length).toBeLessThanOrEqual(5000)
    expect(hugeContact).toContain(URGENT_WARNING)
  })
})
