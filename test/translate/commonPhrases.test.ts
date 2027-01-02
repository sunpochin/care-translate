// 檔案用途：驗證常用短句本地翻譯庫的雙向查表、正規化規則、問句邊界、重複鍵檢查與 safetyGuard／指令相容性。
// 所在層：test/translate，對應 src/translate/commonPhrases.ts。
// 主要關聯：交叉驗證 src/translate/safetyGuard.ts（不誤觸危險訊號）與 src/translate/languageDetect.ts（語音路徑方向一致）。

import { describe, it, expect } from "vitest"
import {
  COMMON_PHRASES,
  COMMON_PHRASE_MENU_CATEGORIES,
  getCommonPhraseMenuGroups,
  normalizePhrase,
  translateCommonPhrase
} from "../../src/translate/commonPhrases"
import { detectDangerSignals } from "../../src/translate/safetyGuard"
import { detectLanguageMode } from "../../src/translate/languageDetect"

// 與 src/webhook/textCommands.ts 保持同步的非斜線與斜線指令清單，避免本地短句誤攔截或語意混淆。
const RESERVED_COMMANDS = [
  "讀取最新圖片",
  "讀取文字",
  "baca gambar terbaru",
  "baca teks",
  "/後台",
  "/admin",
  "/用量",
  "/usage",
  "kuota",
  "penggunaan",
  "/常用語",
  "/phrases",
  "/kalimat",
  "常用語",
  "kalimat",
  "/加值",
  "/topup",
  "isi ulang",
  "/線上付款",
  "/pay",
  "bayar",
  "/訂閱",
  "/subscribe",
  "langganan",
  "/說明",
  "/help",
  "bantuan"
]

describe("translateCommonPhrase", () => {
  // 驗證在沒有傳入語言模式的情況下，依然能正確比對並翻譯中文常用短句
  it("translates exact predefined Traditional Chinese caregiver phrases without Gemini", () => {
    expect(translateCommonPhrase("請記得量血壓")).toBe(
      "Tolong ingat untuk mengukur tekanan darah. (Lokal)"
    )
  })

  // 驗證首尾空白與大小寫正常化處理
  it("normalizes spacing and casing for predefined Indonesian phrases", () => {
    expect(translateCommonPhrase("  TERIMA   KASIH  ")).toBe("謝謝你。 (本地)")
    expect(translateCommonPhrase("  BAIK,   BOS!  ")).toBe("好的，老闆。 (本地)")
  })

  // 驗證移去結尾標點符號後，仍能成功匹配常用短句
  it("matches even with trailing punctuation variations", () => {
    expect(translateCommonPhrase("請記得量血壓！")).toBe(
      "Tolong ingat untuk mengukur tekanan darah. (Lokal)"
    )
    expect(translateCommonPhrase("Baik !")).toBe("好的。 (本地)")
    expect(translateCommonPhrase("好的 ！")).toBe("Baik. (Lokal)")
    expect(translateCommonPhrase("sudah minum obat")).toBe("已經吃藥了嗎？ (本地)")
    expect(translateCommonPhrase("好的。")).toBe("Baik. (Lokal)")
  })

  // 短詞常常有連寫、空格與連字號差異，這些固定變體要留在本地表，避免為一句謝謝呼叫外部 API。
  it("translates common short courtesy variants locally", () => {
    expect(translateCommonPhrase("terimakasih")).toBe("謝謝你。 (本地)")
    expect(translateCommonPhrase("Sama sama")).toBe("不客氣。 (本地)")
    expect(translateCommonPhrase("sama-sama")).toBe("不客氣。 (本地)")
    expect(translateCommonPhrase("謝謝")).toBe("Terima kasih. (Lokal)")
    expect(translateCommonPhrase("不客氣")).toBe("Sama-sama. (Lokal)")
  })

  // 驗證新增的用藥與量測類別雙向短句皆能正確命中並帶上對應輸出語言標記
  it("translates medication and vitals care phrases bidirectionally", () => {
    expect(translateCommonPhrase("已經吃藥了")).toBe("Sudah minum obat. (Lokal)")
    expect(translateCommonPhrase("已經吃藥了嗎")).toBe("Sudah minum obat? (Lokal)")
    expect(translateCommonPhrase("還沒吃藥")).toBe("Belum minum obat. (Lokal)")
    expect(translateCommonPhrase("剛量完血壓")).toBe("Baru selesai mengukur tekanan darah. (Lokal)")
    expect(translateCommonPhrase("剛量完體溫")).toBe("Baru selesai mengukur suhu tubuh. (Lokal)")
    expect(translateCommonPhrase("belum minum obat")).toBe("還沒吃藥。 (本地)")
    expect(translateCommonPhrase("  BARU   CEK  TENSI! ")).toBe("剛量完血壓。 (本地)")
    expect(translateCommonPhrase("baru ukur suhu")).toBe("剛量完體溫。 (本地)")
    expect(translateCommonPhrase("sudah ukur suhu")).toBe("已經量體溫了嗎？ (本地)")
  })

  // 驗證新增的日常照護與起居類別雙向短句
  it("translates daily care and routine phrases bidirectionally", () => {
    expect(translateCommonPhrase("剛換完尿布")).toBe("Baru selesai ganti popok. (Lokal)")
    expect(translateCommonPhrase("已經吃飯了")).toBe("Sudah makan. (Lokal)")
    expect(translateCommonPhrase("已經吃飯了嗎？")).toBe("Sudah makan? (Lokal)")
    expect(translateCommonPhrase("正在睡覺")).toBe("Sedang tidur. (Lokal)")
    expect(translateCommonPhrase("準備休息了")).toBe("Mau istirahat sekarang. (Lokal)")
    expect(translateCommonPhrase("baru ganti popok")).toBe("剛換完尿布。 (本地)")
    expect(translateCommonPhrase("sudah makan")).toBe("已經吃飯了嗎？ (本地)")
    expect(translateCommonPhrase("lagi tidur")).toBe("正在睡覺。 (本地)")
    expect(translateCommonPhrase("mau istirahat dulu")).toBe("準備先休息了。 (本地)")
  })

  // 驗證新增的外出就醫與通知類別雙向短句（含常見醫院縮寫 rs）
  it("translates outing, hospital, and arrival phrases bidirectionally", () => {
    expect(translateCommonPhrase("等等去醫院")).toBe("Sebentar lagi pergi ke rumah sakit. (Lokal)")
    expect(translateCommonPhrase("已經到醫院了")).toBe("Sudah sampai di rumah sakit. (Lokal)")
    expect(translateCommonPhrase("剛到家")).toBe("Baru sampai di rumah. (Lokal)")
    expect(translateCommonPhrase("麻煩開門")).toBe("Tolong bukakan pintu. (Lokal)")
    expect(translateCommonPhrase("sebentar lagi ke rumah sakit")).toBe("等等去醫院。 (本地)")
    expect(translateCommonPhrase("sudah sampai rs")).toBe("已經到醫院了嗎？ (本地)")
    expect(translateCommonPhrase("sudah sampai rumah sakit")).toBe("已經到醫院了嗎？ (本地)")
    expect(translateCommonPhrase("sudah selesai periksa")).toBe("看完醫生了嗎？ (本地)")
    expect(translateCommonPhrase("sudah sampai rumah")).toBe("已經到家了嗎？ (本地)")
    expect(translateCommonPhrase("baru sampai rumah")).toBe("剛到家。 (本地)")
    expect(translateCommonPhrase("tolong buka pintu")).toBe("麻煩開門。 (本地)")
  })

  // 保護照護語意：明確句號／驚嘆號結尾不得誤命中無疑問詞的 `sudah + 動詞?` 詞條；刪節號亦退回 LLM
  it("falls back to LLM when statement punctuation or ellipsis targets bare sudah questions", () => {
    expect(translateCommonPhrase("Sudah minum obat.")).toBeNull()
    expect(translateCommonPhrase("Sudah ukur tekanan darah.")).toBeNull()
    expect(translateCommonPhrase("Sudah ukur suhu.")).toBeNull()
    expect(translateCommonPhrase("Sudah makan.")).toBeNull()
    expect(translateCommonPhrase("Sudah ganti popok!")).toBeNull()
    expect(translateCommonPhrase("Sudah sampai rs.")).toBeNull()
    expect(translateCommonPhrase("Sudah sampai rumah.")).toBeNull()
    expect(translateCommonPhrase("已經吃藥了...")).toBeNull()
    expect(translateCommonPhrase("還沒到家。。。")).toBeNull()
    expect(translateCommonPhrase("已經吃藥了…")).toBeNull()
    // 含明確疑問詞（嗎）的問句不受句號誤擋
    expect(translateCommonPhrase("已經吃藥了嗎")).toBe("Sudah minum obat? (Lokal)")
  })

  // 保護照護語意：句尾明確帶問號時，絕不得誤命中陳述／祈使短句，以免把「已經吃藥了？」翻成「已經吃藥了。」
  it("falls back to LLM when a trailing question mark targets a non-question entry", () => {
    expect(translateCommonPhrase("已經吃藥了？")).toBeNull()
    expect(translateCommonPhrase("已經吃藥了?")).toBeNull()
    expect(translateCommonPhrase("已經吃藥了？！")).toBeNull()
    expect(translateCommonPhrase("已經到醫院了？")).toBeNull()
    expect(translateCommonPhrase("剛到家?")).toBeNull()
    expect(translateCommonPhrase("belum minum obat?")).toBeNull()
    expect(translateCommonPhrase("好的？")).toBeNull()
  })

  // 空白與純標點正規化後為空字串，應直接回傳 null 而不是誤命中
  it("returns null for blank or punctuation-only input", () => {
    expect(translateCommonPhrase("")).toBeNull()
    expect(translateCommonPhrase("   \u3000  ")).toBeNull()
    expect(translateCommonPhrase("！？。,.!")).toBeNull()
  })

  // 驗證非固定常用短句或帶數值／病情描述的訊息不會被誤命中，應回傳 null 走 LLM 流程
  it("does not guess for free-form messages", () => {
    expect(translateCommonPhrase("阿嬤今天吃藥了嗎？她說肚子痛")).toBeNull()
    expect(translateCommonPhrase("剛量完血壓 185/100")).toBeNull()
    expect(translateCommonPhrase("剛量完體溫 38.5")).toBeNull()
    expect(translateCommonPhrase("等等去醫院急診")).toBeNull()
    expect(translateCommonPhrase("sudah sampai di rumah sakit, ibu sesak napas")).toBeNull()
  })
})

describe("COMMON_PHRASES integrity and compatibility", () => {
  it("contains no empty or duplicate normalized source keys", () => {
    const seen = new Set<string>()
    for (const phrase of COMMON_PHRASES) {
      const normalized = normalizePhrase(phrase.source)
      expect(normalized.length, `empty key for ${phrase.source}`).toBeGreaterThan(0)
      expect(seen.has(normalized), `duplicate normalized key: ${normalized}`).toBe(false)
      seen.add(normalized)
    }
  })

  it("maps every entry back to its exact translation and expected output-language marker", () => {
    for (const phrase of COMMON_PHRASES) {
      const expectedTag = phrase.mode === "zh" ? " (Lokal)" : " (本地)"
      expect(translateCommonPhrase(phrase.source), phrase.source).toBe(
        `${phrase.translation}${expectedTag}`
      )
      // 非問句詞條加上問號後一律退回 null，確保確認問句不會被陳述句詞條誤接走。
      if (!/[?？]/.test(phrase.source)) {
        expect(translateCommonPhrase(`${phrase.source}?`), `${phrase.source}?`).toBeNull()
        expect(translateCommonPhrase(`${phrase.source}？`), `${phrase.source}？`).toBeNull()
      }
    }
  })

  it("does not trigger safetyGuard danger signals for any phrase source or translation", () => {
    for (const phrase of COMMON_PHRASES) {
      expect(detectDangerSignals(phrase.source), `source triggered: ${phrase.source}`).toEqual([])
      expect(
        detectDangerSignals(phrase.translation),
        `translation triggered: ${phrase.translation}`
      ).toEqual([])
    }
  })

  it("matches detectLanguageMode so audio transcription flow resolves the right direction", () => {
    for (const phrase of COMMON_PHRASES) {
      expect(detectLanguageMode(phrase.source), phrase.source).toBe(phrase.mode)
    }
  })

  it("does not collide with slash commands or reserved text commands", () => {
    const reservedKeys = new Set(RESERVED_COMMANDS.map((cmd) => normalizePhrase(cmd)))
    for (const phrase of COMMON_PHRASES) {
      expect(phrase.source.trim().startsWith("/"), phrase.source).toBe(false)
      expect(reservedKeys.has(normalizePhrase(phrase.source)), phrase.source).toBe(false)
    }
  })

  it("exposes curated quick-menu groups across all 4 categories with valid local phrases", () => {
    const groups = getCommonPhraseMenuGroups()
    expect(groups).toHaveLength(COMMON_PHRASE_MENU_CATEGORIES.length)
    expect(groups.map((g) => g.category)).toEqual(
      COMMON_PHRASE_MENU_CATEGORIES.map((meta) => meta.category)
    )

    const seenKeys = new Set<string>()
    for (const group of groups) {
      expect(group.zhPhrases.length, `${group.category} zh`).toBeGreaterThanOrEqual(1)
      expect(group.idPhrases.length, `${group.category} id`).toBeGreaterThanOrEqual(1)

      for (const phrase of [...group.zhPhrases, ...group.idPhrases]) {
        const key = normalizePhrase(phrase.source)
        expect(seenKeys.has(key), `duplicate quickMenu key: ${key}`).toBe(false)
        seenKeys.add(key)
        expect(translateCommonPhrase(phrase.source), phrase.source).not.toBeNull()
        expect(detectDangerSignals(phrase.source), phrase.source).toEqual([])
      }
    }
  })
})
