// 檔案用途：手動驗證真實 Gemini API 對合成照片 fixture（假藥袋、模糊圖、手寫雙語便條）的辨識與輸出守門行為。
// 所在層：scripts，獨立可執行腳本；不屬於 src/ 執行期程式碼，也不進 npm test 或 CI。
// 主要關聯：直接匯入 src/gemini/prompt.ts、src/gemini/client.ts、src/translate/provider.ts 與 scripts/verifyPhotoRules.ts，
// 圖片取自 scripts/fixtures/photo/（生成方式與隱私保證見該目錄 README.md）。

// 單元測試（test/webhook/photoHandler.test.ts、test/translate/photoGuard.test.ts）使用假圖片位元組與 mock 回應，
// 抓不到真實視覺模型漏讀劑量、破壞四段格式或對模糊照片瞎編藥名的退化。因此比照 scripts/verify-audio.ts
// 補上這層手動回歸驗證，且刻意不放進 CI：打真實 API 慢、非決定性，CI 也不該持有真實金鑰。

import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { callGemini } from "../src/gemini/client"
import { buildPhotoTranslationPrompt } from "../src/gemini/prompt"
import { OUTPUT_TOKEN_BUDGET } from "../src/translate/provider"
import {
  PHOTO_FIXTURES,
  evaluatePhotoOutput,
  type PhotoFixture,
  type PhotoValidationResult
} from "./verifyPhotoRules"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES_DIR = path.join(__dirname, "fixtures", "photo")

// 對齊 src/translate/providers/gemini.ts 的 getPhotoModel：優先讀 GEMINI_PHOTO_MODEL，否則退回 GEMINI_MODEL，
// 兩者都未設時交由 callGemini 預設值處理，避免驗證不到正式環境實際指定的視覺模型。
const photoModel = process.env.GEMINI_PHOTO_MODEL ?? process.env.GEMINI_MODEL

const runFixture = async (
  fixture: PhotoFixture,
  apiKey: string
): Promise<{ rawOutput: string | null; result: PhotoValidationResult }> => {
  const filePath = path.join(FIXTURES_DIR, fixture.file)
  const base64Data = (await readFile(filePath)).toString("base64")
  const prompt = buildPhotoTranslationPrompt()

  const rawOutput = await callGemini(
    prompt,
    apiKey,
    photoModel,
    { mimeType: fixture.mimeType, base64Data },
    { maxOutputTokens: OUTPUT_TOKEN_BUDGET.photo, logLabel: "verify_photo" }
  )

  return { rawOutput, result: evaluatePhotoOutput(fixture, rawOutput) }
}

const printResult = (
  fixture: PhotoFixture,
  rawOutput: string | null,
  result: PhotoValidationResult
): boolean => {
  console.log(`\n=== ${fixture.file}（${fixture.description}）===`)
  if (result.passed) {
    console.log("✅ 通過所有結構與內容檢查")
    if (rawOutput) {
      console.log(`--- 模型輸出 ---\n${rawOutput.trim()}`)
    }
    return true
  }

  console.log("❌ 驗證失敗：")
  for (const reason of result.reasons) {
    console.log(`  - ${reason}`)
  }
  if (rawOutput) {
    console.log(`--- 模型輸出 ---\n${rawOutput.trim()}`)
  }
  return false
}

const main = async (): Promise<void> => {
  const apiKey = process.env.GEMINI_API_KEY

  if (!apiKey) {
    console.error(
      "缺少 GEMINI_API_KEY，這支腳本需要顯式帶真實金鑰才會執行（不會靜默跳過或呼叫外部 API）。\n" +
        "用法：GEMINI_API_KEY=xxx npm run verify:photo\n" +
        "可選：GEMINI_PHOTO_MODEL=gemini-3.6-flash 或 GEMINI_MODEL=..."
    )
    process.exitCode = 1
    return
  }

  console.log(`開始執行照片回歸驗證（模型：${photoModel ?? "client 預設模型"}）`)

  let allPassed = true
  for (const fixture of PHOTO_FIXTURES) {
    const { rawOutput, result } = await runFixture(fixture, apiKey)
    const passed = printResult(fixture, rawOutput, result)
    allPassed = allPassed && passed
  }

  console.log(`\n=== 總結：${allPassed ? "✅ 全部通過" : "❌ 有項目失敗"} ===`)
  process.exitCode = allPassed ? 0 : 1
}

main()
