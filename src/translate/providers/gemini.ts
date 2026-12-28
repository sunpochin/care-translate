// 檔案用途：把既有 Gemini client 與照護 prompt 包成 TranslationProvider，提供文字翻譯、語音逐字稿與照片辨識。
// 所在層：src/translate/providers，是所有任務的基準 provider，也是目前唯一支援語音與照片的 provider。
// 主要關聯：HTTP 細節仍在 src/gemini/client.ts，prompt 仍在 src/gemini/prompt.ts；由 src/translate/providerRouter.ts 選用。

import type { Env } from "../../config/env"
import { callGemini } from "../../gemini/client"
import {
  buildAudioTranscriptionPrompt,
  buildPhotoTranslationPrompt,
  buildTranslationPrompt
} from "../../gemini/prompt"
import {
  OUTPUT_TOKEN_BUDGET,
  resolveTextTranslationBudget,
  type TranslationProvider
} from "../provider"

// 模型可依任務分開設定，GEMINI_MODEL 是共用退路。這張對照表以前散在 webhook.ts，現在只住這裡。
const getTextModel = (env: Env): string | undefined => env.GEMINI_TEXT_MODEL ?? env.GEMINI_MODEL
const getAudioModel = (env: Env): string | undefined => env.GEMINI_AUDIO_MODEL ?? env.GEMINI_MODEL
const getPhotoModel = (env: Env): string | undefined => env.GEMINI_PHOTO_MODEL ?? env.GEMINI_MODEL

export const geminiProvider: TranslationProvider = {
  id: "gemini",
  // prompt 帶有溫暖、不命令的照護語氣規則，輸出可直接回給使用者。
  capabilities: { caregiverTone: true },
  // 數字沿用 docs/product/payg-pricing-mvp.md：文字 1、照片 5、音訊每 30 秒 5 最多 10。本次只搬家不改價。
  pricing: {
    text: 1,
    photo: 5,
    audio: { segmentMs: 30_000, unitsPerSegment: 5, maxUnits: 10 }
  },
  isConfigured: (env) => Boolean(env.GEMINI_API_KEY),
  translateText: (request, env) =>
    callGemini(
      buildTranslationPrompt(request.mode, request.text),
      env.GEMINI_API_KEY,
      getTextModel(env),
      undefined,
      // 與 OpenAI 同一套額度規則：Gemini 的 thinking token 同樣跟譯文共用 maxOutputTokens，
      // fallback 若沿用固定值，第一家爆掉時第二家必然一起爆（見 src/translate/provider.ts 的事故註解）。
      {
        maxOutputTokens: resolveTextTranslationBudget(request.text),
        logLabel: request.logLabel,
        // 只在呼叫端需要觀測失敗原因（例如金絲雀）時轉接，補上 providerId。
        onFailure: request.onFailure
          ? (failure) => request.onFailure?.({ providerId: "gemini", ...failure })
          : undefined
      }
    ),
  transcribeAudio: (request, env) =>
    callGemini(
      buildAudioTranscriptionPrompt(),
      env.GEMINI_API_KEY,
      getAudioModel(env),
      request.audio,
      {
        maxOutputTokens: OUTPUT_TOKEN_BUDGET.audioTranscript,
        logLabel: "audio_transcript"
      }
    ),
  recognizePhoto: (request, env) =>
    callGemini(
      buildPhotoTranslationPrompt(),
      env.GEMINI_API_KEY,
      getPhotoModel(env),
      request.photo,
      {
        maxOutputTokens: OUTPUT_TOKEN_BUDGET.photo,
        logLabel: "photo"
      }
    )
}
