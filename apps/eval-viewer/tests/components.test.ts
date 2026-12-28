// 檔案用途：掛載測試關鍵 Vue 3 元件（HardCheckBadges、ProviderTierCard、SearchFilterInput），驗證無障礙互動與渲染正確性。
// 所在層：apps/eval-viewer/tests，在 happy-dom 環境下以 @vue/test-utils 執行。
// 主要關聯：確保硬性規則失敗明細（如 setengah 9 漏數字、簡體字外洩）、defineModel 雙向綁定與 Escape 清除鍵正常運作。

import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import { ref } from "vue"
import { runHardChecks } from "@care-benchmark-rules"
import HardCheckBadges from "~/components/HardCheckBadges.vue"
import ProviderTierCard from "~/components/ProviderTierCard.vue"
import SearchFilterInput from "~/components/SearchFilterInput.vue"
import { useEvalDataset } from "~/composables/useEvalDataset"
import type { ProviderTierSummary } from "~/types/eval"

describe("HardCheckBadges 元件渲染", () => {
  it("針對 setengah 9 誤譯能明確標示遺失數字 8 與誤觸禁用詞", () => {
    const { benchmarkItemMap } = useEvalDataset()
    const zh009 = benchmarkItemMap["zh-009"]!
    const result = runHardChecks(
      zh009,
      "Jam setengah 9 pagi ukur tekanan darah dulu, setelah itu baru minum obat."
    )

    const wrapper = mount(HardCheckBadges, {
      props: {
        result,
        mode: "zh"
      }
    })

    expect(wrapper.text()).toContain("遺失數字：8")
    expect(wrapper.text()).toContain("誤觸：setengah 9")
  })

  it("針對印翻中模式（id）能標示簡體字外洩", () => {
    const { benchmarkItemMap } = useEvalDataset()
    const id003 = benchmarkItemMap["id-003"]!
    const result = runHardChecks(id003, "红色的药我还没给，因为阿嬷还没吃饭。")

    const wrapper = mount(HardCheckBadges, {
      props: {
        result,
        mode: "id"
      }
    })

    expect(wrapper.text()).toContain("簡體字外洩")
    expect(wrapper.text()).toContain("药")
  })
})

describe("ProviderTierCard 三層呈現", () => {
  const sampleSummary: ProviderTierSummary = {
    providerId: "openai",
    itemCount: 54,
    hardPassCount: 53,
    hardPassRate: 53 / 54,
    byMode: {
      zh: { pass: 39, total: 40, rate: 39 / 40 },
      id: { pass: 14, total: 14, rate: 1 }
    },
    byFailureMode: {},
    styleBucket: { pass: 54, total: 54, rate: 1 },
    judgedHardPassCount: 53,
    judgeErrorCount: 0,
    passOnlyAverageScores: { tone: 1.96, naturalness: 2, cultural: 1.98 },
    scoreDistribution: {
      tone: { 0: 0, 1: 2, 2: 51 },
      naturalness: { 0: 0, 1: 0, 2: 53 },
      cultural: { 0: 0, 1: 1, 2: 52 }
    },
    p50LatencyMs: 1680,
    p95LatencyMs: 2180
  }

  it("清楚分離渲染 Tier 1 硬性通過率、Tier 2 風格率與僅採計 53 句 PASS 的語氣分", () => {
    const wrapper = mount(ProviderTierCard, {
      props: {
        summary: sampleSummary,
        judgeEnabled: true
      }
    })

    expect(wrapper.text()).toContain("OpenAI GPT-5.6 Sol")
    expect(wrapper.text()).toContain("98.1%")
    expect(wrapper.text()).toContain("53/54")
    expect(wrapper.text()).toContain("僅採計 53 句 PASS")
    expect(wrapper.text()).toContain("1.96 / 2.00")
  })
})

describe("SearchFilterInput defineModel 與鍵盤操作", () => {
  it("支援輸入同步、Escape 鍵一鍵清除與清除按鈕點擊", async () => {
    const parentQuery = ref("健保卡")
    const wrapper = mount({
      components: { SearchFilterInput },
      setup() {
        return { parentQuery }
      },
      template: `<SearchFilterInput id="test-q" v-model="parentQuery" label="搜尋題庫" />`
    })

    const input = wrapper.get("input#test-q")
    expect((input.element as HTMLInputElement).value).toBe("健保卡")

    await input.trigger("keydown.escape")
    expect(parentQuery.value).toBe("")

    await input.setValue("阿嬤")
    expect(parentQuery.value).toBe("阿嬤")

    await wrapper.get('button[aria-label="清除搜尋關鍵字"]').trigger("click")
    expect(parentQuery.value).toBe("")
  })
})
