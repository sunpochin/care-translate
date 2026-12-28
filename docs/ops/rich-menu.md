<!--
檔案用途：LINE 雙語圖文選單（Rich Menu）的規格說明、部署／清理操作手冊與已知限制。
所在層：docs/ops，供維護者在 LINE Official Account 設定與驗證圖文選單時查閱。
主要關聯：對應 src/line/richMenu.ts、scripts/setup-rich-menu.ts 與 src/webhook/textCommands.ts。
-->

# LINE 雙語圖文選單（Rich Menu）部署說明

## 設計規格

- 尺寸：`2500 × 843`（LINE compact 版面，減少手機聊天室遮蔽範圍）
- 選單列文字（`chatBarText`）：`選單 / Menu`（9 字元，低於 LINE 14 字元上限）
- 預設展開：`selected: true`
- 選單名稱（`name`）：`care-translate-bilingual-v1`

| 位置 | 座標 (`x, y, w, h`) | 中文 / 印尼文標題 | 送出指令 (`message.text`) | 對應行為 |
| --- | --- | --- | --- | --- |
| 左上 | `0, 0, 1250, 421` | 查詢用量 / Cek Kuota | `/用量` | 回覆用量 Flex 卡片 |
| 右上 | `1250, 0, 1250, 421` | 加值用量 / Isi Ulang | `/加值` | 回覆價目卡（推廣期）或加值卡 |
| 左下 | `0, 421, 1250, 422` | 讀取照片 / Baca Teks | `讀取文字` | 讀取 KV 中最新照片並辨識 |
| 右下 | `1250, 421, 1250, 422` | 使用說明 / Bantuan | `/說明` | 回覆指令說明 Flex 卡片 |

### 刻意未放入的按鈕

- **`/訂閱`**：推廣期與 `/加值` 回傳相同價目卡，且付費開啟後仍含舊版月費文案，並排會混淆使用者。
- **`/緊急聯絡`**：目前 `src/webhook/textCommands.ts` 尚未實作該指令；放上選單會被當成一般文字送進翻譯模型，浪費額度。緊急狀況目前由 `src/translate/safetyGuard.ts` 自動偵測危險訊號並附加 `EMERGENCY_CONTACT`；待指令實作後再評估新增。
- **`/後台` / `/admin`**：管理者專用 1:1 指令，不可放在共用圖文選單。

## 重要平台限制（1:1 vs 群組）

- LINE 官方的 Rich Menu **只會顯示在與官方帳號的 1:1 聊天室**，不會出現在群組聊天室。
- 本機器人在「群組開放、私訊關閉」設定下，非白名單的陌生人在 1:1 點擊選單按鈕時，會先被 `src/routes/webhook.ts` 的 `isEventAllowed` 擋下並收到「請到群組使用」提示（`src/webhook/groupOnlyHint.ts`）；白名單內的 1:1 使用者與 owner 則可直接觸發上述指令。

## 常用指令

### 1. 離線驗證 JSON payload（不需 token）

```bash
npm run rich-menu:setup -- --dry-run
```

### 2. 產出雙語 SVG 底圖（不需 token）

```bash
npm run rich-menu:setup -- --write-svg=scripts/out/rich-menu.svg
```

> LINE Messaging API 只接受 **PNG 或 JPEG**（上限 **1 MB**，像素須完全符合 `2500 × 843`），不接受 SVG。
> 建議使用 `rsvg-convert`、ImageMagick（`magick`）或設計工具匯出成 PNG/JPEG；`scripts/out/` 不需納入版控。

### 3. 建立、上傳並設為預設 Rich Menu

```bash
# 指定已準備好的 PNG/JPEG（建議）
LINE_CHANNEL_ACCESS_TOKEN=xxx npm run rich-menu:setup -- --apply --image=scripts/out/rich-menu.png

# 或在本機裝有 rsvg-convert / magick 時由腳本自動轉檔
LINE_CHANNEL_ACCESS_TOKEN=xxx npm run rich-menu:setup -- --apply

# 上線並順便清理舊版同名選單（非預設）
LINE_CHANNEL_ACCESS_TOKEN=xxx npm run rich-menu:setup -- --apply --image=scripts/out/rich-menu.png --cleanup-old
```

> 上傳圖片若失敗，腳本會自動嘗試刪除剛建立的無圖 Rich Menu，避免留下半殘資源。

### 4. 列出與清理舊選單

```bash
# 列出現有選單與目前預設 ID
LINE_CHANNEL_ACCESS_TOKEN=xxx npm run rich-menu:setup -- --list

# 預覽符合清理條件的同名舊選單（不會刪除）
LINE_CHANNEL_ACCESS_TOKEN=xxx npm run rich-menu:setup -- --cleanup --dry-run

# 實際清理同名且非預設的舊選單
LINE_CHANNEL_ACCESS_TOKEN=xxx npm run rich-menu:setup -- --cleanup

# 刪除指定 Rich Menu ID
LINE_CHANNEL_ACCESS_TOKEN=xxx npm run rich-menu:setup -- --delete=<richMenuId>
```

## 常見問題

- **圖片驗證失敗（尺寸不符 / 超過 1 MB）**：確認匯出尺寸為精準的 `2500 × 843`，且檔案小於 `1,048,576` bytes（若 PNG 過大可改匯出 JPEG 品質 85）。
- **HTTP 401**：確認 `LINE_CHANNEL_ACCESS_TOKEN` 對應正確的 LINE Messaging API Channel（staging 與 production 請分開操作，不要混用 token）。
- **找不到 SVG 轉 PNG 工具**：先用 `--write-svg` 產出 SVG，手動轉檔後再加 `--image=<path>`。
