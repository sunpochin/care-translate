# 測試用語音檔(manual verification fixtures)

這兩個音檔**不會**被自動化測試(`npm test`)使用。單元測試裡的語音訊息用的是假位元組(`new Uint8Array([1, 2, 3])`)加上 mock 掉的 Gemini 回應,完全不打網路,所以測試才能在 ~2 秒內跑完且穩定。

這裡的音檔是給**手動驗證真實 Gemini API 行為**用的:當語音相關的 prompt(`src/gemini/prompt.ts` 的 `AUDIO_INSTRUCTION`)或處理流程(`src/routes/webhook.ts` 的 `processAudioEvent`)有改動時,拿這些音檔實際打一次 Gemini API,確認轉錄與語言偵測行為沒有退化。未來計畫包成 `npm run verify:audio` 腳本(需要顯式帶 `GEMINI_API_KEY` 才會執行,詳見 [TODO.md](../../../TODO.md))。

## 檔案內容

| 檔案 | 語言 | 語音內容 | 生成聲音 |
|---|---|---|---|
| `zh.m4a` | 中文 | 早安午安你好嗎多謝你了 | macOS `say -v "Shelley (Chinese (Taiwan))"` |
| `id.m4a` | 印尼文 | Selamat pagi, apa kabar? Terima kasih banyak. | macOS `say -v Damayanti` |

## 生成方式

macOS 內建工具生成(合成語音,非真人錄音),再轉成 LINE 語音訊息實際使用的 AAC 格式:

```sh
say -v "Shelley (Chinese (Taiwan))" "早安午安你好嗎多謝你了" -o zh.aiff
say -v Damayanti "Selamat pagi, apa kabar? Terima kasih banyak." -o id.aiff
ffmpeg -i zh.aiff -c:a aac -b:a 128k -ar 44100 zh.m4a
ffmpeg -i id.aiff -c:a aac -b:a 128k -ar 44100 id.m4a
```

備註:Shelley 是 macOS「角色型」語音的角色名(英文名字),但 `Shelley (Chinese (Taiwan))` 這個變體講的是台灣中文(`zh_TW`)。

## 為什麼指定 Shelley 這個聲音(2026-07-02 實測記錄)

合成語音的品質會直接影響 Gemini 的語言辨識:

- 同一句中文用系統預設 fallback 聲音生成時,真實 Gemini API(`gemini-2.5-flash-lite`)曾把它**誤判成印尼文**並亂翻譯
- 換成明確指定的 `Shelley (Chinese (Taiwan))` 後才正確辨識為中文(轉錄結果「早安午安，你好嗎？」,尾巴的「多謝你了」仍被漏掉,可見合成語音對 Gemini 而言並非完全清晰)
- `id.m4a`(Damayanti)辨識完全正確

所以如果要重新生成或新增音檔,務必先用真實 API 驗證過辨識結果再收進來;更接近真人的做法是下載 macOS 加值語音(如美佳 Meijia)或直接用真人錄音。

## 隱私

內容是為測試撰寫的通用問候語,由合成語音產生,不含任何個人資料或醫療資訊,可以安心放在 repo。不要把真人(家屬或看護)的實際語音訊息放進來。
