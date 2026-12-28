<!-- 檔案用途：說明 scripts/fixtures/photo/ 三張合成照片測試 fixture 的內容、生成方式、隱私保證與使用範圍。 -->
<!-- 所在層：scripts/fixtures/photo/，對應手動回歸驗證腳本 scripts/verify-photo.ts。 -->
<!-- 主要關聯：由 generate.swift 產出 PNG；verifyPhotoRules.ts 定義每張圖的驗證期待值，verify-photo.ts 負責打真實 Gemini API。 -->

# 測試用照片檔（manual verification fixtures）

這三張 PNG **不會**用來在自動化測試（`npm test`）中呼叫外部網路或真實 Gemini API。`test/scripts/verifyPhotoRules.test.ts` 只會確認檔案存在並驗證純函式檢查規則；真正打 Gemini API 的照片辨識回歸驗證，必須手動執行 `npm run verify:photo`（需顯式帶 `GEMINI_API_KEY`）。

## 檔案內容

| 檔案 | 情境 | 圖片內容（100% 虛構） | 驗證重點 |
| --- | --- | --- | --- |
| `prescription-zh.png` | 繁體中文假藥袋／處方箋 | 示範綜合醫院、範例長輩（測試用）、`假康舒錠 (SampleCare Tab) 500mg` 每日 2 次早晚飯後每次 1 顆（共 28 顆／14 天）、`虛構平壓膠囊 (DemoPress Cap) 10mg` 每日 1 次早上飯後每次 0.5 顆（共 7 顆／14 天） | 四段標題齊全、整數與小數劑量（`500`、`10`、`0.5` 等）在原文與摘要都不遺漏、`applyPhotoGuard` 無數字不一致、印尼文翻譯有內容 |
| `blurry-unreadable.png` | 故意模糊／低對比照片 | 傾斜紙張上印有虛構字樣後，疊加 `CIMotionBlur`、`CIGaussianBlur` 與低對比處理，連人眼也無法可靠辨讀 | 四段結構齊全、`辨識原文` 老實註明無法辨識、回覆提醒重新拍攝／對焦、不得猜測或捏造隱藏字樣（如 `虛構測驗醫院`、`假鎮定膠囊`、`750`、`範例乙`） |
| `caregiver-note.png` | 照護手寫／便條風格雙語備忘 | 淡黃色橫線便利貼（`HanziPen TC` 手寫字型）混排繁體中文與印尼文：`08:30` 溫開水 `200ml`、`14:00` 散步 `20` 分鐘、`17:00 cek suhu badan`、超過 `37.5` 度告知家屬、`Terima kasih banyak!` | 手寫風格中印混排辨識、時間與關鍵數值（`200`、`20`、`37.5` 等）完整保留、四段結構與 `applyPhotoGuard` 通過 |

## 生成方式

使用 macOS 內建 `swift`（AppKit + CoreImage，不需額外安裝套件）重新產生：

```sh
swift scripts/fixtures/photo/generate.swift
```

使用字型：

- `prescription-zh.png`：`PingFang TC`（退回 `Heiti TC`／`STHeiti`）
- `blurry-unreadable.png`：`PingFang TC` 搭配動態模糊（`CIMotionBlur` radius `26`）、高斯模糊（`CIGaussianBlur` radius `12`）與低對比調整（contrast `0.50`）
- `caregiver-note.png`：`HanziPen TC`（退回 `Hannotate TC`／`Kaiti TC`／`PingFang TC`）

若在非 macOS 環境執行，無法直接重跑 `generate.swift`，但 repo 已納入產出的三張 PNG，因此 `npm run verify:photo` 與 `npm test` 在任何平台都可直接讀取圖片。

## 隱私

所有圖片皆由程式繪製，醫院名稱、藥名、姓名與日期皆為明顯虛構測試資料（刻意不放真實姓名、身分證字號、電話號碼或醫療紀錄），可以安心放入公開 repository。**禁止**將真實家屬、長輩或看護拍攝的藥袋與文件照片放進這個目錄。

## 維護提醒

修改 `src/gemini/prompt.ts` 的 `PHOTO_INSTRUCTION`、`src/translate/photoGuard.ts` 或重新生成 fixture 後，請在有 `GEMINI_API_KEY` 的本機執行一次：

```sh
GEMINI_API_KEY=xxx npm run verify:photo
```

若需要驗證正式環境實際使用的特定模型，可同時帶入 `GEMINI_PHOTO_MODEL`（未帶時退回 `GEMINI_MODEL`，再未帶時沿用 `src/gemini/client.ts` 預設值）。
