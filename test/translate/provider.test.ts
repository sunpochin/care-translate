// 檔案用途：驗證翻譯 provider 契約中唯一的 units 公式，以及輸出 token 額度的推理保留區與長度成長規則。
// 所在層：test/translate，對應 src/translate/provider.ts 的純函式邊界。
// 主要關聯：src/billing/metering.ts 與 src/translate/providerRouter.ts 都只透過這個公式算價；
// 額度規則由 src/translate/providers/*.ts 兩家共用，是 2026-09-19 截斷事故的回歸防線。

import { describe, expect, it } from "vitest"
import {
  calculateProviderUnits,
  estimateTokens,
  OUTPUT_TOKEN_BUDGET,
  resolveTextTranslationBudget,
  type ProviderPricing
} from "../../src/translate/provider"

const FULL_PRICING: ProviderPricing = {
  text: 1,
  photo: 5,
  audio: { segmentMs: 30_000, unitsPerSegment: 5, maxUnits: 10 }
}

describe("calculateProviderUnits", () => {
  it("文字與照片直接回 provider 標的價格", () => {
    expect(calculateProviderUnits(FULL_PRICING, "text")).toBe(1)
    expect(calculateProviderUnits(FULL_PRICING, "photo")).toBe(5)
  })

  it("音訊依 provider 標的區間分段，並套用上限", () => {
    expect(calculateProviderUnits(FULL_PRICING, "audio", 1_000)).toBe(5)
    expect(calculateProviderUnits(FULL_PRICING, "audio", 30_000)).toBe(5)
    expect(calculateProviderUnits(FULL_PRICING, "audio", 31_000)).toBe(10)
    expect(calculateProviderUnits(FULL_PRICING, "audio", 90_000)).toBe(10)
    // 沒有 duration metadata 時退回一個區間，不要因為缺欄位就免費
    expect(calculateProviderUnits(FULL_PRICING, "audio")).toBe(5)
  })

  it("provider 沒標價的任務回 undefined，而不是 0：0 會被當成免費", () => {
    const textOnly: ProviderPricing = { text: 3 }
    expect(calculateProviderUnits(textOnly, "text")).toBe(3)
    expect(calculateProviderUnits(textOnly, "photo")).toBeUndefined()
    expect(calculateProviderUnits(textOnly, "audio", 10_000)).toBeUndefined()
  })
})

// 2026-09-19 事故現場：使用者傳這則訊息，OpenAI 與 Gemini 都因為 reasoning／thinking token
// 吃光固定的 512 額度而回傳截斷，兩家都被當成失敗，使用者連續收到「抱歉，目前無法完成翻譯」。
// 這裡把「這則訊息必須拿得到足夠額度」寫成測試，確保同樣的組合不會再被改回固定小額度。
const INCIDENT_MESSAGE = `後天週一 09/21 我中午大約 13:00 到我媽媽家，下午要帶她去看精神科。
隔天週二下午是心臟血管內科。
週三下午是幫她腦部開刀的吳醫師。然後我就從高醫搭捷運跟高鐵回台北了。`

// 事故當下的固定額度。任何一條額度都不得再低於或等於它。
const BROKEN_FIXED_BUDGET = 512

describe("輸出 token 額度（2026-09-19 截斷事故回歸測試）", () => {
  it("事故訊息拿到的額度遠大於當時爆掉的 512", () => {
    const budget = resolveTextTranslationBudget(INCIDENT_MESSAGE)

    expect(budget).toBeGreaterThan(BROKEN_FIXED_BUDGET)
    // 光是譯文本身約 160 token，推理還要好幾百；額度至少要有四倍以上的餘裕才算真的修好。
    expect(budget).toBeGreaterThanOrEqual(BROKEN_FIXED_BUDGET * 4)
  })

  it("每一種任務的額度都含推理保留區，短訊息也不會退回小額度", () => {
    // 推理 token 使用者看不到，卻跟譯文共用同一個額度；這是事故的根因，三條路徑都要留。
    expect(resolveTextTranslationBudget("嗯")).toBeGreaterThan(BROKEN_FIXED_BUDGET)
    expect(OUTPUT_TOKEN_BUDGET.audioTranscript).toBeGreaterThan(BROKEN_FIXED_BUDGET)
    expect(OUTPUT_TOKEN_BUDGET.photo).toBeGreaterThan(OUTPUT_TOKEN_BUDGET.audioTranscript)
  })

  it("額度隨原文長度成長：長訊息本來就該拿到比短訊息更大的額度", () => {
    const short = resolveTextTranslationBudget("阿嬤吃藥了嗎")
    const long = resolveTextTranslationBudget("阿嬤吃藥了嗎".repeat(60))

    expect(long).toBeGreaterThan(short)
  })

  it("額度有上限，不會因為超長訊息就開出無上限的額度", () => {
    // 上限對齊 formatter 的 LINE 5000 字限制：再長的譯文本來就會被切掉。
    const huge = resolveTextTranslationBudget("阿".repeat(100_000))
    const large = resolveTextTranslationBudget("阿".repeat(10_000))

    expect(huge).toBe(large)
  })

  it("token 估算對中文與拉丁文都不會低估到 0", () => {
    expect(estimateTokens("阿嬤吃藥了嗎")).toBeGreaterThanOrEqual(6)
    expect(estimateTokens("Nenek sudah minum obat")).toBeGreaterThan(0)
    expect(estimateTokens("")).toBe(0)
  })
})
