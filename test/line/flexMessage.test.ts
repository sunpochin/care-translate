// 檔案用途：驗證用量、訂閱、說明、常用短句快捷選單、群組新手引導、加值與藥袋／回診單辨識 LINE Flex Message 卡片的結構、中印雙語文字與安全 fallback 邊界。
// 所在層：test/line，保護 src/line/flexMessage.ts 的卡片組裝邏輯不因欄位調整而漂移。
// 主要關聯：以型別相容的假資料呼叫 src/line/flexMessage.ts 的 build* 函式，並交叉驗證 src/translate/commonPhrases.ts 與 src/translate/safetyGuard.ts。

import { describe, expect, it } from "vitest"
import {
  COMMON_PHRASES_FLEX_MAX_LABEL_LENGTH,
  COMMON_PHRASES_FLEX_MAX_PAYLOAD_BYTES,
  PHOTO_FLEX_MAX_ALT_TEXT_LENGTH,
  PHOTO_FLEX_MAX_SECTION_LENGTH,
  buildCommonPhrasesFlexContainer,
  buildGroupJoinWelcomeFlexContainer,
  buildHelpFlexContainer,
  buildPhotoRecognitionFlexMessage,
  buildSubscribeFlexContainer,
  buildTopUpFlexContainer,
  buildUsageFlexContainer
} from "../../src/line/flexMessage"
import { translateCommonPhrase } from "../../src/translate/commonPhrases"
import { detectDangerSignals } from "../../src/translate/safetyGuard"
import { PHOTO_UNCLEAR_PROMPT_HINT } from "../../src/translate/photoGuard"

describe("LINE Flex Message Builders", () => {
  it("應正確產生用量查詢 (Usage) Flex Message 結構", () => {
    const quota = {
      allowed: true,
      usedCount: 45,
      limit: 100,
      tier: "free",
      availableUnits: 55
    }

    const flex = buildUsageFlexContainer(quota)
    expect(flex.type).toBe("bubble")
    expect(JSON.stringify(flex)).toContain("45 / 100 句")
    expect(JSON.stringify(flex)).toContain("使用率 45%")
  })

  it("有 dailyUsedUnits 時應顯示今日剩餘 units（Issue #90 每日軟限流）", () => {
    const quota = {
      allowed: true,
      usedCount: 45,
      limit: 100,
      tier: "free",
      availableUnits: 55,
      dailyUsedUnits: 12
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("今日剩餘")
    expect(JSON.stringify(flex)).toContain("18 units")
  })

  it("沒有 dailyUsedUnits 時（例如白名單租戶）不應顯示今日剩餘列", () => {
    const quota = {
      allowed: true,
      usedCount: 0,
      limit: 999999,
      tier: "pro",
      availableUnits: 999999
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).not.toContain("今日剩餘")
  })

  it("當用量接近上限時，應套用警告顏色 (#E53935)", () => {
    const quota = {
      allowed: false,
      usedCount: 95,
      limit: 100,
      tier: "free",
      availableUnits: 5
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("#E53935")
  })

  it("當方案為 pro 時，應顯示專業版方案標籤", () => {
    const quota = {
      allowed: true,
      usedCount: 10,
      limit: 1000,
      tier: "pro",
      availableUnits: 990
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("專業版方案 (Pro)")
  })

  it("當方案為訂閱權益 premium 時，應顯示專業版標籤與方案有效期限", () => {
    const quota = {
      allowed: true,
      usedCount: 10,
      limit: 1000,
      tier: "premium",
      availableUnits: 990,
      entitlementEndsAt: "2026-10-20 08:30:00"
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("專業版方案 (Pro)")
    expect(JSON.stringify(flex)).toContain("方案有效至")
    // 只顯示到日期，卡片在手機上一行才放得下；印尼文並列符合雙語規範。
    expect(JSON.stringify(flex)).toContain("2026-10-20 / Aktif s.d.")
  })

  it("免費版租戶不顯示方案有效期限，避免誤以為自己有訂閱", () => {
    const quota = {
      allowed: true,
      usedCount: 10,
      limit: 300,
      tier: "free",
      availableUnits: 290,
      entitlementEndsAt: "2026-10-20 08:30:00"
    }

    expect(JSON.stringify(buildUsageFlexContainer(quota))).not.toContain("方案有效至")
  })

  it("當用量介於 70% 到 90% 之間時，應套用提醒顏色 (#FB8C00)", () => {
    const quota = {
      allowed: true,
      usedCount: 75,
      limit: 100,
      tier: "free",
      availableUnits: 25
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("#FB8C00")
  })

  it("應正確產生訂閱方案比較 (Subscribe) Flex Message 結構", () => {
    const flex = buildSubscribeFlexContainer()
    expect(flex.type).toBe("bubble")
    expect(JSON.stringify(flex)).toContain("免費版 Free Plan")
    expect(JSON.stringify(flex)).toContain("專業版 Pro Plan")
    expect(JSON.stringify(flex)).toContain("NT$ 50 / 月")
  })

  it("應正確產生指令說明 (Help) Flex Message 結構", () => {
    const flex = buildHelpFlexContainer()
    expect(flex.type).toBe("bubble")
    expect(JSON.stringify(flex)).toContain("/用量")
    expect(JSON.stringify(flex)).toContain("/常用語")
    expect(JSON.stringify(flex)).toContain("/訂閱")
    expect(JSON.stringify(flex)).toContain("/說明")
    expect(JSON.stringify(flex)).toContain("/加值")
  })

  it("應正確產生群組 join 雙語新手引導 Flex Card，不含推廣期額度數字並只使用既有指令按鈕", () => {
    const flex = buildGroupJoinWelcomeFlexContainer()
    const json = JSON.stringify(flex)
    expect(flex.type).toBe("bubble")
    expect(json).toContain("60 秒")
    expect(json).toContain("Baca Teks")
    expect(json).not.toContain("300 units")
    expect(json).not.toContain("100 句")

    const footerButtons = (
      flex.footer as {
        contents: Array<{ type: string; action: { type: string; label: string; text: string } }>
      }
    ).contents
    expect(footerButtons.map((btn) => btn.action.text)).toEqual(["/說明", "/用量"])
    for (const btn of footerButtons) {
      expect(btn.action.type).toBe("message")
      expect(btn.action.label.length).toBeLessThanOrEqual(40)
    }
  })

  it("應正確產生 /常用語 4 頁雙語 Carousel 且所有按鈕皆命中本地短句表與符合 LINE 上限", () => {
    const carousel = buildCommonPhrasesFlexContainer()
    expect(carousel.type).toBe("carousel")

    const bubbles = carousel.contents as Array<{
      type: string
      body: {
        contents: Array<{ type: string; action?: { type: string; label: string; text: string } }>
      }
    }>
    expect(bubbles).toHaveLength(4)

    const payloadBytes = new TextEncoder().encode(JSON.stringify(carousel)).byteLength
    expect(payloadBytes).toBeLessThanOrEqual(COMMON_PHRASES_FLEX_MAX_PAYLOAD_BYTES)

    for (const bubble of bubbles) {
      expect(bubble.type).toBe("bubble")
      const buttons = bubble.body.contents.filter((node) => node.type === "button")
      expect(buttons.length).toBeGreaterThanOrEqual(2)
      for (const button of buttons) {
        expect(button.action?.type).toBe("message")
        expect(button.action!.label.length).toBeLessThanOrEqual(
          COMMON_PHRASES_FLEX_MAX_LABEL_LENGTH
        )
        expect(translateCommonPhrase(button.action!.text), button.action!.text).not.toBeNull()
        expect(detectDangerSignals(button.action!.text), button.action!.text).toEqual([])
      }
    }
  })

  it("用量卡片應顯示預付餘額，並在有紀錄時列出最近扣量", () => {
    const quota = {
      allowed: true,
      usedCount: 45,
      limit: 100,
      tier: "free",
      availableUnits: 55
    }

    const flex = buildUsageFlexContainer(quota, [
      { units: 5, messageType: "photo" as const, createdAt: "2026-09-10T08:00:00.000Z" }
    ])
    const json = JSON.stringify(flex)
    expect(json).toContain("55 units")
    expect(json).toContain("-5 units")
    expect(json).toContain("2026-09-10")
    expect(json).toContain("/加值")
  })

  it("應正確產生加值 (TopUp) Flex Message，列出金額與 units 並列的用量包", () => {
    const flex = buildTopUpFlexContainer(
      [
        { id: "pack_100", name: "小包 Paket Kecil", amount: 10, units: 100 },
        { id: "pack_500", name: "標準包 Paket Standar", amount: 30, units: 500 },
        { id: "pack_1000", name: "大包 Paket Besar", amount: 50, units: 1000 }
      ],
      "https://indo-tw-translate-bot.example.workers.dev/payment/checkout?tenantId=U1"
    )

    expect(flex.type).toBe("bubble")
    const json = JSON.stringify(flex)
    expect(json).toContain("NT$10 ・ 100 units")
    expect(json).toContain("NT$30 ・ 500 units")
    expect(json).toContain("NT$50 ・ 1000 units")
    expect(json).toContain(
      "https://indo-tw-translate-bot.example.workers.dev/payment/checkout?tenantId=U1"
    )
    expect(json).toContain("信用卡")
    // 月加值上限在付款前就要看得到（Issue #117），而且要雙語。
    expect(json).toContain("每戶每月加值上限 NT$50")
    expect(json).toContain("Batas isi ulang NT$50 per bulan")

    // LINE 的 uri action label 上限是 20 個字元，超過整張 Flex Message 會被 LINE API 拒收
    const footer = flex.footer as { contents: Array<{ action?: { label?: string } }> }
    const buttonLabel = footer.contents.find((c) => c.action)?.action?.label ?? ""
    expect(buttonLabel.length).toBeLessThanOrEqual(20)
  })

  it("加值目錄為空時應顯示雙語的無用量包提示，而不是空白卡片", () => {
    const flex = buildTopUpFlexContainer([], "https://example.test/payment/checkout")
    const json = JSON.stringify(flex)
    expect(json).toContain("目前沒有可購買的用量包")
    expect(json).toContain("tidak ada paket")
  })
})

describe("buildPhotoRecognitionFlexMessage", () => {
  const buildStructuredText = (raw: string, id: string, summary: string, confirm: string): string =>
    `辨識原文：\n${raw}\n\n印尼文翻譯：\n${id}\n\n中文摘要：\n${summary}\n\n需要確認的地方：\n${confirm}`

  const getBodyContents = (container: Record<string, unknown>): unknown[] => {
    const body = container.body
    if (typeof body !== "object" || body === null || !("contents" in body)) return []
    return Array.isArray(body.contents) ? body.contents : []
  }

  it("應將完整藥袋結構化輸出轉成高對比分區 Flex Card，含印尼文區、劑量／時間重點、中文摘要、確認事項與原文", () => {
    const text = buildStructuredText(
      "高血壓藥 5mg\n早中晚各 1 顆，飯後服用",
      "Obat tekanan darah 5mg, pagi siang malam, 1 tablet sesudah makan",
      "高血壓藥 5mg，早中晚飯後各 1 顆",
      "藥袋右上角日期有點模糊"
    )

    const result = buildPhotoRecognitionFlexMessage({
      rawText: text,
      guardedText: text
    })

    expect(result).not.toBeNull()
    expect(result!.contents.type).toBe("bubble")
    expect(result!.contents.size).toBe("giga")
    expect(result!.altText).toContain("⚠️ 需確認｜")
    expect(result!.altText.length).toBeLessThanOrEqual(PHOTO_FLEX_MAX_ALT_TEXT_LENGTH)

    const json = JSON.stringify(result!.contents)
    expect(json).toContain("Bahasa Indonesia (Untuk Perawat)")
    expect(json).toContain("服藥劑量／時間重點")
    expect(json).toContain("飯後 / Sesudah makan")
    expect(json).toContain("早中晚 / Pagi・Siang・Malam")
    expect(json).toContain("高血壓藥 5mg")
    expect(json).toContain("中文摘要（家屬閱讀）")
    expect(json).toContain("需向家屬／藥師確認")
    expect(json).toContain("藥袋右上角日期有點模糊")
    expect(json).toContain("辨識原文 / Teks Asli")
    // 有待確認事項時 header 應使用高對比橘色提醒。
    expect(json).toContain("#E65100")
  })

  it("需要確認的地方為「無」時，應顯示低干擾確認完成提示並採深藍標題", () => {
    const text = buildStructuredText("維生素 C 500mg", "Vitamin C 500mg", "維生素 C 500mg", "無")

    const result = buildPhotoRecognitionFlexMessage({ rawText: text, guardedText: text })
    expect(result).not.toBeNull()
    expect(result!.altText).not.toContain("⚠️")
    const json = JSON.stringify(result!.contents)
    expect(json).toContain("#0D47A1")
    expect(json).toContain("✅ 需要確認的地方：無")
  })

  it("有危險訊號時應將紅色緊急警告置頂，並在 altText 加上緊急前綴", () => {
    const text = buildStructuredText(
      "阿公血壓 210/120，胸悶",
      "Tekanan darah kakek 210/120, sesak dada",
      "血壓 210/120 並胸悶",
      "請立即量測確認"
    )

    const result = buildPhotoRecognitionFlexMessage({
      rawText: text,
      guardedText: text,
      hasDangerSignal: true,
      emergencyContact: "0912-345-678"
    })

    expect(result).not.toBeNull()
    expect(result!.altText).toContain("🚨 緊急提醒｜")
    const firstBlockJson = JSON.stringify(getBodyContents(result!.contents)[0])
    expect(firstBlockJson).toContain("緊急提醒")
    expect(firstBlockJson).toContain("這可能需要立即聯絡家人或醫療人員。")
    expect(firstBlockJson).toContain("0912-345-678")
    expect(JSON.stringify(result!.contents.header)).toContain("#B71C1C")
  })

  it("numberMismatch 為 true 時應顯示警示、省略劑量數字節錄且 altText 不放入摘要內文", () => {
    const guarded = buildStructuredText(
      "每次 500mg，飯後服用",
      "500mg sesudah makan",
      "摘要中的數字與辨識原文不一致，請以辨識原文為準並向藥師確認。",
      "中文摘要的數字與辨識原文不一致，已用辨識原文為準，請另外確認。"
    )

    const result = buildPhotoRecognitionFlexMessage({
      rawText: guarded,
      guardedText: guarded,
      numberMismatch: true
    })

    expect(result).not.toBeNull()
    expect(result!.altText).toContain("⚠️ 數字需確認｜")
    expect(result!.altText).not.toContain("摘要中的數字與辨識原文不一致")
    const highlightBlockJson = JSON.stringify(getBodyContents(result!.contents)[1])
    expect(highlightBlockJson).toContain("中文摘要數字與辨識原文不一致")
    expect(highlightBlockJson).toContain("飯後 / Sesudah makan")
    expect(highlightBlockJson).not.toContain("每次 500mg，飯後服用")

    const translationOnly = buildPhotoRecognitionFlexMessage({
      rawText: guarded,
      guardedText: guarded,
      numberMismatch: true,
      mismatchedSections: ["translation"]
    })
    const translationHighlight = JSON.stringify(getBodyContents(translationOnly!.contents)[1])
    expect(translationHighlight).toContain("印尼文翻譯的數字與辨識原文不一致")
    expect(translationHighlight).not.toContain("中文摘要數字與辨識原文不一致")

    const both = buildPhotoRecognitionFlexMessage({
      rawText: guarded,
      guardedText: guarded,
      numberMismatch: true,
      mismatchedSections: ["summary", "translation"]
    })
    const bothHighlight = JSON.stringify(getBodyContents(both!.contents)[1])
    expect(bothHighlight).toContain("中文摘要與印尼文翻譯的數字與辨識原文不一致")
  })

  it("缺少任一分區、照片模糊重拍提示或單段超過上限時，應回傳 null 讓呼叫端退回純文字", () => {
    const missing = "辨識原文：\n500mg\n\n中文摘要：\n500mg"
    expect(buildPhotoRecognitionFlexMessage({ rawText: missing, guardedText: missing })).toBeNull()

    const unclear = buildStructuredText(
      "無法辨識",
      "Foto tidak jelas",
      "照片不清楚",
      PHOTO_UNCLEAR_PROMPT_HINT
    )
    expect(buildPhotoRecognitionFlexMessage({ rawText: unclear, guardedText: unclear })).toBeNull()

    const tooLongRaw = "藥".repeat(PHOTO_FLEX_MAX_SECTION_LENGTH + 1)
    const oversize = buildStructuredText(tooLongRaw, "Obat", "長藥單", "無")
    expect(
      buildPhotoRecognitionFlexMessage({ rawText: oversize, guardedText: oversize })
    ).toBeNull()
  })

  it("總長度超過安全上限（未達單段上限）時，也應回傳 null 退回純文字", () => {
    const chunk = "藥".repeat(700)
    const oversizeTotal = buildStructuredText(chunk, chunk, chunk, chunk)
    expect(
      buildPhotoRecognitionFlexMessage({ rawText: oversizeTotal, guardedText: oversizeTotal })
    ).toBeNull()
  })

  it("摘要超長且含 emoji 時，altText 應安全截斷在 UTF-16 length <= 400 且不切壞 surrogate pair", () => {
    const summary = "💊".repeat(500)
    const text = buildStructuredText("藥品說明", "Info obat", summary, "無")

    const result = buildPhotoRecognitionFlexMessage({ rawText: text, guardedText: text })
    expect(result).not.toBeNull()
    expect(result!.altText.length).toBeLessThanOrEqual(PHOTO_FLEX_MAX_ALT_TEXT_LENGTH)
    expect(result!.altText.endsWith("…")).toBe(true)
    // 不應留下孤立的高／低 surrogate。
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(result!.altText)
    ).toBe(false)
  })

  it("辨識原文前有非空白 preamble 時應回傳 null 退回純文字，空白前導仍可組裝 Flex 卡片", () => {
    const structured = buildStructuredText("血壓藥 5mg", "Obat tekanan darah 5mg", "血壓藥", "無")
    const withPreamble = `重要前置警語：請先確認患者過敏史\n\n${structured}`
    expect(
      buildPhotoRecognitionFlexMessage({ rawText: withPreamble, guardedText: withPreamble })
    ).toBeNull()

    const withWhitespaceOnly = `\n  ${structured}`
    expect(
      buildPhotoRecognitionFlexMessage({
        rawText: withWhitespaceOnly,
        guardedText: withWhitespaceOnly
      })
    ).not.toBeNull()
  })
})
