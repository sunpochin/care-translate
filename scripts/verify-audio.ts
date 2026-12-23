// 檔案用途：手動驗證真實 Gemini API 對真實語音檔的辨識與翻譯行為（Issue #47，規格見 TODO.md）。
// 所在層：scripts，獨立可執行腳本；不屬於 src/ 執行期程式碼，也不進 npm test。
// 主要關聯：直接 import src/gemini/prompt.ts、src/gemini/client.ts、src/translate/languageDetect.ts、
// src/translate/audioReply.ts 的既有函式，音檔取自 scripts/fixtures/audio/（README 有生成方式與實測記錄）。

// 單元測試（test/webhook/audioHandler.test.ts）全部用假位元組加 mock 過的 Gemini 回應，抓不到「真實 API
// 對真實音檔的行為退化」——2026-07-02 就發生過轉錄卡進重複輸出、翻譯段落被 MAX_TOKENS 截斷的事故，
// 只有打真實 API 才看得見。這支腳本補上那層手動驗證，因此故意不進 CI：打真實 API 慢、不穩定（會遇到
// 503、模型輸出非決定性），CI 也不該持有真實金鑰。

import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { buildAudioTranscriptionPrompt, buildTranslationPrompt } from "../src/gemini/prompt"
import { callGemini } from "../src/gemini/client"
import { detectLanguageMode, type LanguageMode } from "../src/translate/languageDetect"
import { formatAudioReply } from "../src/translate/audioReply"
import { OUTPUT_TOKEN_BUDGET, resolveTextTranslationBudget } from "../src/translate/provider"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES_DIR = path.join(__dirname, "fixtures", "audio")

// 跟 src/translate/providers/gemini.ts 的 getAudioModel／getTextModel 同一套 fallback 規則：
// 逐字稿用 GEMINI_AUDIO_MODEL，翻譯步驟（即使任務是 audio）用 GEMINI_TEXT_MODEL，兩者都退回 GEMINI_MODEL。
// Codex review：這裡曾經沒帶模型設定，callGemini 會靜默退回它自己的預設值，等於沒驗證到正式環境
// 實際指定的模型（wrangler.jsonc 的 GEMINI_AUDIO_MODEL）。
const audioModel = process.env.GEMINI_AUDIO_MODEL ?? process.env.GEMINI_MODEL
const textModel = process.env.GEMINI_TEXT_MODEL ?? process.env.GEMINI_MODEL

interface AudioFixture {
  file: string
  // 沿用 src/line/contentClient.ts 把 LINE 的 m4a 正規化成 audio/aac 的行為，跟正式流程送給 Gemini 的格式一致。
  mimeType: string
  expectedMode: LanguageMode
  // README.md 記錄的合成語音實際內容，拿掉標點與空白後的穩定核心片段（README 也記錄過尾音偶爾被漏掉，
  // 所以只挑會穩定辨識到的前段，不要求逐字稿一字不差）。
  expectedCore: string
  // 正常逐字稿長度不會超過核心片段的這個倍數；超過就視為疑似重複輸出（2026-07-02 事故的樣子）。
  maxLengthMultiplier: number
}

const FIXTURES: AudioFixture[] = [
  {
    file: "zh.m4a",
    mimeType: "audio/aac",
    expectedMode: "zh",
    expectedCore: "早安午安你好嗎",
    maxLengthMultiplier: 3
  },
  {
    file: "id.m4a",
    mimeType: "audio/aac",
    expectedMode: "id",
    expectedCore: "Selamat pagi apa kabar",
    maxLengthMultiplier: 3
  }
]

// NFKC 統一全形/半形，小寫化，拿掉空白與常見標點，只留下拿來比對內容的字元。
const normalizeForComparison = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s,.!?，。！？、；;：:'"“”]/g, "")

const containsExpectedCore = (transcript: string, expectedCore: string): boolean =>
  normalizeForComparison(transcript).includes(normalizeForComparison(expectedCore))

const looksRepeated = (transcript: string, expectedCore: string, maxMultiplier: number): boolean =>
  normalizeForComparison(transcript).length >
  normalizeForComparison(expectedCore).length * maxMultiplier

interface FixtureResult {
  file: string
  transcribed: boolean
  transcript: string | null
  contentValid: boolean
  modeMatched: boolean
  detectedMode: LanguageMode
  translated: boolean
  reply: string | null
}

const runFixture = async (fixture: AudioFixture, apiKey: string): Promise<FixtureResult> => {
  const filePath = path.join(FIXTURES_DIR, fixture.file)
  const base64Data = (await readFile(filePath)).toString("base64")

  const transcriptionPrompt = buildAudioTranscriptionPrompt()
  const transcript = await callGemini(
    transcriptionPrompt,
    apiKey,
    audioModel,
    { mimeType: fixture.mimeType, base64Data },
    { maxOutputTokens: OUTPUT_TOKEN_BUDGET.audioTranscript, logLabel: "verify_audio_transcript" }
  )

  const failEarly = (contentValid: boolean): FixtureResult => ({
    file: fixture.file,
    transcribed: transcript !== null,
    transcript,
    contentValid,
    modeMatched: false,
    detectedMode: "unknown",
    translated: false,
    reply: null
  })

  if (!transcript) return failEarly(false)

  // 內容檢查排在語言判斷之前：重複輸出或答非所問的逐字稿，就算語言猜對了也不該算通過。
  const contentValid =
    containsExpectedCore(transcript, fixture.expectedCore) &&
    !looksRepeated(transcript, fixture.expectedCore, fixture.maxLengthMultiplier)
  if (!contentValid) return failEarly(false)

  const detectedMode = detectLanguageMode(transcript)
  const modeMatched = detectedMode === fixture.expectedMode

  if (detectedMode === "unknown") {
    return {
      file: fixture.file,
      transcribed: true,
      transcript,
      contentValid,
      modeMatched,
      detectedMode,
      translated: false,
      reply: null
    }
  }

  const translationPrompt = buildTranslationPrompt(detectedMode, transcript.trim())
  const translation = await callGemini(translationPrompt, apiKey, textModel, undefined, {
    maxOutputTokens: resolveTextTranslationBudget(transcript),
    logLabel: "verify_audio_translation"
  })
  const reply = formatAudioReply(detectedMode, transcript.trim(), translation)

  return {
    file: fixture.file,
    transcribed: true,
    transcript,
    contentValid,
    modeMatched,
    detectedMode,
    translated: translation !== null,
    reply
  }
}

const printResult = (fixture: AudioFixture, result: FixtureResult): boolean => {
  console.log(`\n=== ${fixture.file}（預期語言：${fixture.expectedMode}）===`)

  if (!result.transcribed) {
    console.log("❌ 轉錄失敗：callGemini 回傳 null（逾時、API 錯誤或被截斷）")
    return false
  }

  if (!result.contentValid) {
    console.log(`❌ 逐字稿內容可疑（可能重複輸出或答非所問）：${result.transcript}`)
    return false
  }
  console.log(`✅ 轉錄成功：${result.transcript}`)

  if (!result.modeMatched) {
    console.log(`❌ 語言判斷錯誤：detectLanguageMode 判成 ${result.detectedMode}`)
    return false
  }
  console.log(`✅ 語言判斷正確：${result.detectedMode}`)

  if (!result.translated) {
    console.log("❌ 翻譯失敗：callGemini 回傳 null")
    return false
  }
  console.log(`✅ 翻譯成功，最終回覆：\n${result.reply}`)
  return true
}

const main = async (): Promise<void> => {
  const apiKey = process.env.GEMINI_API_KEY

  if (!apiKey) {
    console.error(
      "缺少 GEMINI_API_KEY，這支腳本需要顯式帶真實金鑰才會執行（不會靜默跳過）。\n" +
        "用法：GEMINI_API_KEY=xxx npm run verify:audio"
    )
    process.exitCode = 1
    return
  }

  let allPassed = true
  for (const fixture of FIXTURES) {
    const result = await runFixture(fixture, apiKey)
    const passed = printResult(fixture, result)
    allPassed = allPassed && passed
  }

  console.log(`\n=== 總結：${allPassed ? "✅ 全部通過" : "❌ 有項目失敗"} ===`)
  process.exitCode = allPassed ? 0 : 1
}

main()
