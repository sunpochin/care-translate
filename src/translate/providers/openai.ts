// 檔案用途：把既有 OpenAI Responses API client 包成 TranslationProvider，只負責文字翻譯。
// 所在層：src/translate/providers，是文字任務的品質優先選項；語音與照片不支援，router 不會派給它。
// 主要關聯：HTTP 細節仍在 src/openai/client.ts，照護 prompt 與 Gemini 共用 src/gemini/prompt.ts；由 src/translate/providerRouter.ts 選用。

import { buildTranslationPrompt } from "../../gemini/prompt"
import { callOpenAI } from "../../openai/client"
import { resolveTextTranslationBudget, type TranslationProvider } from "../provider"

export const openaiProvider: TranslationProvider = {
  id: "openai",
  // 走同一份照護 prompt，語氣規則一樣有套用。
  capabilities: { caregiverTone: true },
  // 只標文字價格（3 units，見 docs/product/payg-pricing-mvp.md）：沒標價的任務等於宣告不支援。
  pricing: { text: 3 },
  isConfigured: (env) => Boolean(env.OPENAI_API_KEY),
  translateText: (request, env) => {
    // router 已用 isConfigured 擋掉沒 key 的情況；這裡再守一次，是讓比較腳本直接呼叫 adapter 時也不會送出空 Bearer。
    if (!env.OPENAI_API_KEY) return Promise.resolve(null)

    return callOpenAI(
      buildTranslationPrompt(request.mode, request.text),
      env.OPENAI_API_KEY,
      env.OPENAI_TEXT_MODEL,
      // 額度依原文長度換算，不再是固定 512：reasoning token 跟譯文共用這個額度，
      // 固定值會讓長訊息的推理先吃光額度、回傳截斷結果（見 src/translate/provider.ts 的事故註解）。
      {
        maxOutputTokens: resolveTextTranslationBudget(request.text),
        logLabel: request.logLabel,
        // 只在呼叫端需要觀測失敗原因（例如金絲雀）時轉接，補上 providerId。
        onFailure: request.onFailure
          ? (failure) => request.onFailure?.({ providerId: "openai", ...failure })
          : undefined
      }
    )
  }
}
