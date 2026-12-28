// 檔案用途：集中存放 webhook 三條流程共用的雙語提示文案與語音長度上限。
// 所在層：src/webhook，只放常數，不含任何流程邏輯，供文字／語音／照片 handler 共用。
// 主要關聯：被 src/webhook/textHandler.ts、audioHandler.ts、photoHandler.ts、textCommands.ts 與 groupOnlyHint.ts 匯入。

// 為了顧及印尼籍看護與台灣雇主雙方的使用體驗，所有系統產生的錯誤/提示訊息皆應採用中印雙語，確保雙方皆能讀懂。
export const AUDIO_UNAVAILABLE_MESSAGE =
  "Maaf, saat ini tidak dapat memproses pesan suara. Silakan gunakan pesan teks.\n抱歉，目前無法處理語音訊息，請改用文字傳送。"
export const AUDIO_UNRECOGNIZABLE_MESSAGE =
  "Maaf, tidak dapat mengenali isi pesan suara ini. Silakan coba lagi, atau kirim pesan teks.\n抱歉，無法辨識這段語音內容，請再說一次，或改用文字傳送。"
// 語音逐字稿只有數字（例如「500」「2 x 1」）時的回覆前綴：數字不分語言，直接原樣回覆比交給模型「翻譯」安全，
// 模型可能自作主張補上單位或改寫數字；以前這種逐字稿被判成 unknown 後直接回「無法辨識」，劑量資訊就默默消失了。
export const AUDIO_NUMERIC_ONLY_PREFIX =
  "Pesan suara hanya berisi angka (angka tidak diterjemahkan, harap periksa langsung):\n語音內容只有數字（數字不翻譯，請直接確認）："
export const AUDIO_TOO_LONG_MESSAGE =
  "Maaf, pesan suara terlalu panjang. Silakan kirim pesan suara di bawah 60 detik, atau kirim pesan teks langsung.\n抱歉，語音訊息太長，請改傳 60 秒以內的語音，或直接用文字傳送。"
export const PHOTO_UNAVAILABLE_MESSAGE =
  "Maaf, saat ini tidak dapat memproses foto ini. Silakan gunakan pesan teks atau coba lagi nanti.\n抱歉，目前無法處理這張照片，請改用文字傳送，或稍後再試一次。"
export const PHOTO_UNCLEAR_FALLBACK =
  "Maaf, saat ini tidak dapat mengenali foto ini. Silakan ambil foto yang lebih jelas dan fokus, lalu kirim kembali.\n抱歉，目前無法辨識這張照片，請重新拍攝更清楚、對焦正確的照片再傳一次。"
export const PHOTO_NOT_FOUND_MESSAGE =
  "Tidak dapat menemukan foto yang baru saja dikirim, silakan kirim foto kembali.\n找不到最近傳送的照片，請重新傳送照片。"
export const PHOTO_KV_UNAVAILABLE_MESSAGE =
  "Fungsi penyimpanan sementara sistem tidak diatur, tidak dapat membaca foto riwayat.\n系統未設定暫存功能，無法讀取歷史照片。"

// 推廣期付費入口關閉時，/加值、/訂閱、/線上付款 三個指令共用的回覆（Issue #89）。
// 文案必須寫明「推廣期」與結束後會調回 100 units：現在就把限時講清楚，之後降額才不是收回承諾。
// 這裡刻意不提任何付款連結或方案價格——藍新特店審核未過前，對外曝光付款頁屬於合規風險。
export const PROMO_PAYMENTS_DISABLED_MESSAGE =
  "🎁 Masa promosi: penerjemahan gratis\n" +
  "Saat ini belum dibuka pembelian kuota, jadi tidak perlu membayar apa pun.\n" +
  "Kuota gratis masa promosi: 300 unit per bulan (sekitar 300 pesan teks), direset otomatis setiap awal bulan.\n" +
  "Setelah masa promosi berakhir, kuota bulanan kembali menjadi 100 unit dan isi ulang akan dibuka.\n\n" +
  "🎁 推廣期免費使用中\n" +
  "目前尚未開放購買，不需要付任何費用。\n" +
  "推廣期免費額度：每月 300 units（約 300 則文字訊息），每月初自動重置。\n" +
  "推廣期結束後會調回每月 100 units，屆時才會開放加值。"

// 管理者 /後台 查不到資料（沒有 D1 或查詢失敗）時的回覆；只有管理者本人看得到，仍照雙語規則寫。
export const ADMIN_STATS_UNAVAILABLE_MESSAGE =
  "Statistik admin tidak dapat dimuat saat ini (database tidak tersedia atau kueri gagal).\n" +
  "後台統計暫時讀不到（資料庫未連線或查詢失敗）。"

// 付費入口已開啟、但加值連結簽章密鑰（CHECKOUT_LINK_SECRET）沒設定時的 /加值 回覆。
// 這是部署設定錯誤，不是使用者的問題：講「暫時無法使用、沒有扣款」就好，不提密鑰等內部細節；
// 同時會另外告警給管理者，所以不必叫使用者回報。
export const TOP_UP_LINK_UNAVAILABLE_MESSAGE =
  "Fitur isi ulang untuk sementara belum bisa digunakan, silakan coba lagi nanti. Kuota Anda saat ini tidak berubah dan tidak ada uang yang terpotong.\n" +
  "加值功能目前暫時無法使用，請稍後再試。您現有的額度不受影響，也沒有任何扣款。"

// 「群組開放、私訊關閉」時，陌生人一對一私訊 bot 收到的說明（Issue #115）。
// 原本這種私訊完全沒有回應，推廣期的新使用者會以為 bot 壞了，就不會再把它拉進群組。
// 刻意不寫推廣期或額度數字：這則是「怎麼用」的說明，推廣結束後不該跟著改。
export const GROUP_ONLY_HINT_MESSAGE =
  "Bot penerjemah ini dipakai di grup LINE, bukan di chat pribadi.\n" +
  "1. Buat grup LINE berisi majikan dan perawat.\n" +
  "2. Undang bot ini ke grup tersebut.\n" +
  "3. Kirim pesan dalam bahasa Mandarin atau Indonesia, bot akan menerjemahkan otomatis.\n\n" +
  "這個翻譯機器人要在 LINE 群組裡使用，一對一私訊不提供翻譯。\n" +
  "1. 建立一個有雇主和看護的 LINE 群組。\n" +
  "2. 把這個機器人邀請進群組。\n" +
  "3. 在群組裡直接用中文或印尼文傳訊息，機器人會自動翻譯。"

// 語音是最貴的路徑，長度上限直接寫在共用常數，避免三條流程各自抄一份而漂移。
export const MAX_AUDIO_DURATION_MS = 60_000
