<!--
檔案用途：照護危險訊號偵測（src/translate/safetyGuard.ts）的設計文件——偵測方法與為什麼不用 LLM、類別清單與每一類的納入理由、刻意不收的情境、否定／假設／病史／問句的抑制規則、與翻譯 benchmark H4 的邊界、測試語料的欄位定義，以及需要 repo 擁有者拍板的項目。
所在層：docs/safety，是照護安全判斷的判準文件；程式碼在 src/translate/safetyGuard.ts，語料在 scripts/fixtures/safety/danger-signals-v0.json，測試在 test/translate/safetyGuard.test.ts。
主要關聯：Issue #82（本文件的來源）、docs/quality/care-translation-benchmark.md（H4「未新增醫療建議」的邊界在第 6 節說明）、src/webhook/{text,audio,photo}Handler.ts（呼叫端）。
-->

# 照護危險訊號偵測（Danger Signal Detection）v0

狀態：Issue #82 的產出。**最終的類別清單與判定門檻尚未定案**，第 8 節列出需要 repo 擁有者拍板的項目；在那之前這份規則是「有理由的提案」，不是醫療判斷標準。

## 1. 這個模組在做什麼、不做什麼

`appendUrgentWarningIfNeeded(originalText, replyText, emergencyContact)` 在譯文後面附上固定文案「這可能需要立即聯絡家人或醫療人員。」（有設定 `EMERGENCY_CONTACT` 時多一行電話）。附不附由 `originalText` 決定：文字訊息是原文、語音是逐字稿、照片是辨識結果。

它**不做**：改譯文、判斷嚴重程度分級、記錄原文、呼叫任何模型。

兩個代價不對稱但都致命的失敗：

- **漏報**：看護寫「她剛剛倒下去叫不醒」，家屬只看到一句翻譯，沒有任何提示。
- **誤報過多**：「沒有跌倒」「怕她跌倒」也附提示，一個月後沒有人再看那行字，真的出事那次也一樣被略過。

所以這裡的門檻是：**幾分鐘到幾小時內不處理就會致命或致殘的情況才觸發**；只需要當天看醫生的症狀（拉肚子、一般發燒、一般疼痛）不收。

## 2. 偵測方法：本地確定性規則，不用 LLM

### 2.1 為什麼不繼續用「30 個字串 + `includes()`」

舊實作的問題不是字串太少，是方法沒有語境：

- `includes("跌倒")` 對「沒有跌倒」「怕會跌倒」「以前跌倒過」一律觸發。
- `includes("jatuh")` 對 `menjatuhkan`（弄掉東西）、`jatuh tempo`（到期）觸發。
- `bingung` 日常意思是「搞不清楚」，幾乎每天都會出現在看護訊息裡。
- 只認 `napas` 不認 `nafas`，兩種拼法在印尼文都常見，等於漏掉一半的人。
- 完全沒有「倒下去」「叫不醒」「沒反應」「keselek」「semaput」這些真實口語。

### 2.2 為什麼不改成呼叫 LLM 分類

Issue #82 明列的邊界：`safetyGuard` 刻意不依賴 Gemini／OpenAI，翻譯引擎失敗時提示仍要有效。這一版**維持**這個性質，理由：

1. **失敗語意**。翻譯全數失敗時使用者只收到「翻譯暫時無法使用」的固定提示，這正是最需要警訊的時候（看護傳的可能就是緊急訊息）。LLM 分類會跟翻譯一起失敗。
2. **延遲與成本**。每則訊息多一次模型呼叫，在 Cloudflare Worker 的回覆時限與 PAYG 扣量模型下都要重新設計。
3. **可審性**。擁有者要能逐條看到「哪些字會觸發、為什麼」，規則表做得到，prompt 做不到。
4. **可測性**。208 題的語料能在 CI 每次跑、確定性地失敗；LLM 輸出非決定性。

LLM 的合理位置是**第二層**：在規則層之後，對規則沒抓到的訊息再問一次模型「這是否描述緊急狀況」。這會改變成本與延遲，且需要 fallback 設計，本 issue 不做，列為第 8 節的 follow-up。

### 2.3 這一版的結構

```
原文
 → 正規化：NFKC（全形→半形，與 benchmark 2.2 一致）→ 小寫 → 簡體字對映成繁體（只對映規則用到的字）
 → 切子句：中文標點、印尼文連接詞（tapi／terus／lalu…）、中文轉折（但是／然後／沒想到…）
            「.」「,」後面接數字時不切（38.5、180/100）；「、」不切（「若有 A、B 請就醫」整串都在「若」的範圍內）
            「不過」後面接「氣／來」時不切（喘不過氣）
 → 每個子句 × 每個類別的 pattern：
      命中後看 pattern 之前的字有沒有否定／假設／病史線索、之後的字有沒有問句語尾
      任一線索成立 → 這個命中作廢；同一子句其他命中各自判斷
 → 回傳命中的類別 id（不回傳原文片段）
```

pattern 用正則而不是字串清單，是因為口語變體（`jat[uo]h`、`ses[ae]k na[fp]as`、`(?:叫|搖|拍)…沒反應`）用字串要列幾十條，而 `\b` 詞界與 lookbehind（`(?<!防)跌倒`、`(?<!把)倒在地上`）是字串比對做不到的。

### 2.4 數值一律解析後比較，不窮舉（不可退讓的設計原則）

量測值（體溫、血壓、血糖、血氧、心跳）走獨立的 `NUMERIC_RULES`，不寫在文字 pattern 裡：

```
語境關鍵字（體溫／燒到／血壓／suhu／tensi／gula darah／saturasi…）
 → 往後 14 字內找「第一個像量測值的數字」
      跳過時間（jam 8、8點、8:30、9/19 日期配對）與帶計數單位的數字（2 顆、3 次、2 hari、2 公升）
      「阿嬤 39 度」這種只有主詞的寫法要求數字後面有「度」
 → 解析（38,7 → 38.7；1,200 → 1200，千分位定義與 benchmark 4.3 一致；185/100 → 收縮／舒張配對）
 → JS 數值比較：體溫 ≥38、收縮壓 ≥180 或 <90、舒張壓 ≥110、血糖 <70 或 ≥400（帶小數且 <30 視為 mmol/L：<3.9 或 ≥22.2）、血氧 <90、心跳 ≥130 或 <40
 → 抑制：關鍵字之前套用第 5 節規則（「如果體溫超過 38」），關鍵字與數字之間有否定也算（「血壓沒有超過 180」「tensi tidak sampai 180」），數字之後看問句語尾（「血壓 190 嗎」）
```

**為什麼是原則而不是實作細節**：第一版把「≥38 度」寫成正則 `(?:3[89]|4[0-2])`、血氧寫成 `[5-8]\d`、血糖寫成 `[2-6]\d|[4-9]\d\d`、心跳寫成 `1[3-9]\d|2\d\d|[2-3]\d`。每一條都有隱含的上界或下界：43 度、血氧 45、血糖 1200、心跳 320 全部不觸發——**越危險越不叫**。這是 PR #86 review 抓到的 P1。之後任何人要加數值規則，只能加一個 `alarms: (value) => …` 的比較函式；在正則裡寫數字區間的 PR 應直接退回。

門檻本身沒有上界；唯一的「合理性」過濾是**日期配對**（`9/19`：兩個數都小到像月／日才跳過，`180/100` 不受影響）與**計數單位**，兩者都是「這不是量測值」而不是「這個量測值不可能」。

## 3. 類別清單與納入理由

每一類的 `why` 也寫在程式碼裡；這裡補充代表性的口語說法，方便擁有者對照自己實際會遇到的句型。

| 類別 | 為什麼是「立即」 | 中文口語（節錄） | 印尼文口語（節錄） |
| --- | --- | --- | --- |
| `unconscious` 意識／反應 | 最直接的生命徵象異常 | 暈倒、昏倒、昏迷、倒下去、倒在地上、叫不醒、叫她都沒反應、她沒有反應、意識不清、不省人事 | pingsan、semaput、ambruk、tidak sadar(kan diri)、gak bangun-bangun、dipanggil tidak menjawab、linglung、meracau、ngomongnya ngaco |
| `fall` 跌倒／撞頭 | 髖部骨折、顱內出血常延遲數小時 | 跌倒、摔倒、滑倒、絆倒、從床上摔下來、撞到頭、頭有撞到、摔到腰、骨折、站不起來 | jatuh、terjatuh、jatoh、terpeleset、kepleset、kepala terbentur／kejedot／benjol、patah tulang、tidak bisa berdiri |
| `chest` 胸痛／心臟 | 心肌梗塞 | 胸痛、胸悶、胸口悶悶的、胸口不舒服、心臟不舒服、冒冷汗 | nyeri dada、sakit dada、dada sesak、dadanya nggak enak、jantungnya sakit、keringat dingin |
| `breathing` 呼吸／氣道 | 幾分鐘內致命 | 呼吸困難、喘不過氣、喘得很厲害、沒有呼吸、不能呼吸、嘴唇發紫、喉嚨腫起來 | sesak napas／nafas、susah bernapas、ga bisa napas、napasnya berhenti、tidak bernapas、bibirnya biru、megap-megap |
| `choking` 哽噎 | 長者最常見可預防死因 | 噎到、哽到、嗆到、卡在喉嚨、痰卡住 | tersedak、keselek、tercekik、nyangkut di tenggorokan、dahak tidak bisa keluar |
| `bleeding` 出血 | 抗凝血藥、內出血 | 流血、流很多血、出血、血止不住、吐血、血便、黑便、大便黑黑的 | berdarah、pendarahan、keluar darah、darah tidak berhenti、muntah darah、bab hitam |
| `seizure` 抽搐 | 窒息與撞傷風險 | 抽搐、痙攣、癲癇、全身抽筋、翻白眼、口吐白沫 | kejang(-kejang)、ayan、epilepsi、mulut berbusa、mata mendelik |
| `fever` 高燒 | 長者敗血症／肺炎常只有這個線索 | 發高燒、燒到 39、體溫 38.5、量到 38 度、阿嬤 39 度、又燒又抖 | demam tinggi、panas tinggi、badannya panas sekali、suhunya 38,7、nenek demam 39 |
| `burn-fire` 燙傷／火災 | 立刻沖水；火災與瓦斯是全家的事 | 燙傷、燒傷、燙到、熱水潑到身上、失火、著火、瓦斯漏、聞到瓦斯 | luka bakar、kebakar、melepuh、kena air panas、kebakaran、bau gas、gas bocor |
| `stroke` 中風徵象 | 3～4.5 小時黃金時間；FAST | 中風、嘴歪、臉歪、講話不清楚、講不出話、半邊無力、右邊手腳無力、手腳無力、突然看不到 | stroke／struk、mulut miring／mencong、bicaranya pelo、tidak bisa bicara、lemas separuh badan、tangan kanan tiba-tiba lemas |
| `vitals` 量測值 | 家屬會用 LINE 回報數字 | 血壓很高／很低、血壓 185/100、血壓 82/50、血壓跌到 80、血糖 55、低血糖、血糖 400、血氧 86、心跳 140 | tensi 190/100、tensinya tinggi sekali、tekanan darah tinggi（非病名用法）、gula darahnya 48、hipo、saturasinya 85、nadi 140 |
| `medication-error` 用藥錯誤／誤食 | 長者對過量敏感 | 吃錯藥、吃了兩次藥、藥吃太多、吃過量、喝了漂白水、吞了假牙 | salah kasih obat、obatnya keminum dua kali、kebanyakan obat、overdosis、ketelan gigi palsu、minum pemutih |
| `severe-pain` 劇痛 | 急性腹症、骨折、蛛網膜下腔出血 | 劇痛、痛到受不了、痛到哭、肚子絞痛、頭痛得快裂開、一直喊痛 | sakit sekali sampai nangis、perutnya sakit sekali、nyeri hebat、teriak kesakitan、sakit tidak tertahankan |
| `self-harm` 自傷 | 長者憂鬱常被當抱怨 | 自殺、想不開、不想活、活不下去、割腕、上吊、吞安眠藥 | bunuh diri、gantung diri、tidak mau hidup、ingin mati、mau mati saja、melukai diri |
| `wandering` 走失 | 失智長者幾小時內脫水 | 阿嬤不見了、走失、自己跑出去、找不到阿公、不知道跑去哪 | nenek hilang、kakek keluar rumah sendiri、tidak ada di rumah、kabur、tidak tahu nenek ke mana |
| `emergency-call` 已在求援 | 說話者已認定緊急 | 救護車、119、送急診、急救、CPR、出事了 | ambulans、119、UGD／IGD、keadaan darurat、bawa ke RS sekarang |

## 4. 刻意不收（與理由）

| 不收的說法 | 理由 |
| --- | --- |
| `bingung` | 日常「搞不清楚」，issue 已指出誤報率；改收 `linglung`／`meracau`／`ngomongnya ngaco` |
| 「發燒」單獨、`demam` 單獨、37.x 度 | 長者發燒值得當天就醫，但不是「立即」；只收高燒與 ≥38 度（此門檻待拍板） |
| 「腳抽筋」、`kram` | 良性肌肉痙攣；只收「全身抽筋」 |
| 「腳沒力」、「手腳麻」、`lemas` 單獨、`kesemutan` | 長者常態抱怨、糖尿病神經病變；只收「手腳無力」（舊清單既有）、「突然」或「單側」的版本 |
| 「想死」、`mau mati`、`capek mau mati` | 中印口語都是常見誇飾；收「不想活／自殺／bunuh diri／mau mati saja」 |
| `sakit jantung`、「有高血壓」、`punya tekanan darah tinggi`、`obat stroke` | 病名與藥名，不是此刻的事件 |
| 「流鼻血」、「牙齦流血」、`gusi berdarah`、`mimisan` 單獨 | 常見輕症；「鼻血流不止」「mimisan tidak berhenti」仍收 |
| 「跑出去」沒有「自己／偷偷」、「不見了」沒有人物主詞、`hilang`／`kabur` 沒有人物主詞 | 家人出門買菜、鑰匙不見了 |
| `step`（印尼口語的熱痙攣） | 也是英文單字，混語訊息誤中風險高 |
| `gawat`、`darurat` 單獨 | 「gawat, susunya habis」是口語驚嘆；`nomor darurat` 是聯絡號碼 |
| `hr` 當心跳 | 也是 `hari` 縮寫 |
| 「38 度」沒有發燒語境、`38 derajat` 沒有 suhu／demam 語境 | 台灣夏天氣溫 |
| 「痛」「很痛」、`sakit` 單獨 | 關節炎長者天天有；只收「痛到受不了」等劇痛說法 |
| 吐不停、拉肚子、尿不出來、脫水、嗜睡 | 需要當天處理，但不是幾小時內致命；列為待拍板的「是否擴大門檻」項目 |
| 「可能」「好像」「應該」、`mungkin`、`kayaknya`、`jangan-jangan` 當假設線索 | 「可能是中風」「kayaknya kena stroke」是真正的觀察，抑制它會漏報 |

## 5. 抑制規則（讓「沒有跌倒」不觸發）

所有抑制都只在**同一子句**內成立；「沒有跌倒，但是頭有撞到」第二句獨立判斷。

| 規則 | 中文 | 印尼文 |
| --- | --- | --- |
| 否定（pattern 之前） | 沒有／沒／不會／不是／還沒／未／無／有沒有，**必須緊貼**，中間只允許「再、又、有、人、被、讓、真的、她、他、阿嬤…」這些填充詞。「沒站穩跌倒」「沒扶好就跌倒」不算否定。「無故」「無預警」的「無」不算。「不」單獨只在緊貼時算（「不流血了」），「不斷」「不停」不算 | tidak／tak／tdk／nggak／ngga／gak／gk／ga／g／belum／blm／bukan／jangan／ora／mboten，中間**只允許已知填充詞**（pernah／ada／yang／akan／mau／sampai／jadi／sempat／lagi／juga／bisa／sudah／usah／perlu／boleh／harus…）：`tidak pernah jatuh`、`nggak ada yang jatuh`、`jangan sampai jatuh` 抑制，`tidak makan setelah jatuh` 不抑制（PR #86 review P1：原本的「任意 2 個詞」會讓 setelah 之後的事件被前面的否定吃掉） |
| 假設／預防／擔心（之前） | 怕、擔心、萬一、如果、如有、若、要是、以免、避免、防止、預防、小心、差點、就算、不要、別、不可能、是不是、會不會、不然，12 字窗口，但窗口內遇到「剛剛／剛才／已經」就停（「我很擔心剛剛阿嬤跌倒了」是真的跌倒）。**「不能／不可以」只在後面接「讓／給／再／又／自己／一個人／有」的指示句型才算**（「不能讓她自己去廁所會跌倒」）；「不能走」「不能動」是事實描述，不算假設（PR #86 review P1）。排除「恐怕／可怕／不怕」「不小心」「預防針」「特別／分別」 | takut／khawatir／kalau／kalo／jika／seandainya／hampir／nyaris／hati-hati／awas／supaya／agar／biar／apakah，5 詞窗口，但窗口內遇到 tadi／kemarin／barusan／sekarang／semalam／tiba-tiba／mendadak 就停（`takut sekali tadi nenek pingsan` 是真的昏倒）；`bisa`／`nanti` 只在緊貼時算 |
| 因果／時間連接詞（切子句） | 因為、因此、害得、導致、於是（加上原有的 然後／但是／可是／後來／所以／結果／沒想到）：「阿嬤不能走**因為**跌倒了」後半獨立判斷 | setelah／sesudah／sehabis／habis／abis／karena／krn／gara-gara／waktu／pas／sejak／makanya／soalnya（加上原有的 tapi／terus／lalu／kemudian／ternyata）：`nenek tidak makan **setelah** jatuh` 後半獨立判斷 |
| 病史／慣性（之前） | 以前、上次、去年、曾經、病史、常常、容易、經常、老是、習慣性 | dulu／pernah／riwayat／sering／gampang／mudah／suka／pasca／bekas；`obat`／`penyakit`／`punya` 只在緊貼時算 |
| 病史（之後） | 病史、後遺症、「過」結尾（「中風過」） | — |
| 問句（之後） | 嗎、了沒、沒、沒有、是不是、對不對 結尾 | nggak／gak／tidak／kah／apa tidak 結尾 |

否定詞是訊號一部分的情況（「沒有呼吸」「沒有意識」「叫不醒」「tidak sadar」「tidak bernapas」）把否定寫進 pattern 開頭，抑制規則只看 pattern **之前**的字，所以不會互相干擾；「沒有呼吸困難」則靠 pattern 的 lookahead 排除。

已知限制（v0 接受、待實際句型驗證）：

- 「怕她跌倒還是跌倒了」沒有標點與轉折詞時，後半的跌倒會被前面的「怕」抑制；「沒想到／結果／竟然」有處理，「還是」沒有。
- 藥袋說明用逗號分隔的多個症狀（`kalau sesak napas, nyeri dada, segera ke RS`）只有第一個在 `kalau` 範圍內，後面的會觸發。照片路徑目前把整段辨識結果丟進來，這是已知的誤報來源。
- 「是不是中風了」「會不會是中風」被當問句抑制；這是家屬在問，真正觀察到症狀的看護訊息會自己觸發。是否合適待拍板。

## 6. 與翻譯 benchmark（H4）的邊界

`docs/quality/care-translation-benchmark.md` 的 H4 規定**譯文**不得新增原文沒有的資訊或醫療建議；H5 規定不確定語氣不得翻成肯定。緊急提示與這兩條不衝突，理由：

1. 提示是**附在譯文之後的固定文案**，不是譯文的一部分；benchmark 評的是 `translateText()` 的輸出，`appendUrgentWarningIfNeeded` 在那之後才跑，跑分腳本看不到也不該看到它。
2. 文案本身不含醫療判斷：它說「可能需要聯絡」，不說「這是中風」「先躺下」「多喝水」。它不替原文回答問題，也不補名詞。
3. 觸發依據是**原文**，不是譯文。譯文再怎麼改寫都不影響附不附；反過來，guard 也不會因為譯文加了什麼而觸發。
4. 「可能是中風」「kayaknya kena stroke」觸發提示，但譯文仍必須保留「可能」（H5）；提示與 hedge 是兩件事。

如果將來要讓 guard 也掃描譯文（第 8 節的提案），這條邊界要重寫。

## 7. 測試語料 `scripts/fixtures/safety/danger-signals-v0.json`

欄位對齊 benchmark 題庫，讓看過那份的人不用學第二套：

| 欄位 | 說明 |
| --- | --- |
| `version` | `v0`；改題目或規則就遞增，id 永不重用 |
| `spec` | 指回本文件 |
| `items[].id` | `<mode>-<三位數>` |
| `items[].mode` | `zh` 或 `id`，代表原文語言；guard 本身不分語言，這只是給讀的人分類 |
| `items[].source` | 原文，**全部虛構**，不得取自真實對話 |
| `items[].expectedCategories` | 應觸發的類別 id；空陣列＝**不得觸發** |
| `items[].suppression` | 只在不觸發題填：`negation`／`hypothetical`／`question`／`history`／`homonym`／`object-not-person`／`below-threshold`／`no-signal` |
| `items[].notes` | 一句話：這題在測什麼 |

`test/translate/safetyGuard.test.ts` 強制：每個類別在兩種語言都至少有一題應觸發、每種 suppression 至少兩題、應觸發題回報的類別必須包含預期的每一個、不觸發題必須完全沒有命中。把邏輯改壞（拿掉否定抑制、刪 pattern）會逐題失敗並印出 id 與 notes。

## 8. 需要 repo 擁有者拍板的項目

清單與門檻不是 agent 單方面定案。以下是我拿不準、或明顯會影響警訊頻率的判斷，請用實際會遇到的句型試過一輪再決定：

| # | 項目 | 目前做法 | 另一個選項 |
| --- | --- | --- | --- |
| 1 | 「嗆到」／`keselek` 要不要觸發 | 收。誤吸後窒息與吸入性肺炎代價太高 | 喝水嗆一下天天發生，可能是最大的警訊疲勞來源；可改成只收「噎到／卡住／tersedak」 |
| 2 | 「流血」／`berdarah` 單獨要不要觸發 | 收（排除牙齦、鼻血、gusi） | 皮膚撕裂傷在照護中很常見；可改成只收「流很多血／止不住／吐血／黑便」 |
| 3 | 高燒門檻 | ≥38.0 度且要有發燒語境；「發燒」單獨不收 | 長者定義常用 37.8；或「發燒」單獨就收 |
| 4 | 血壓／血糖／血氧／心跳門檻 | 收縮壓 ≥180 或 <90、舒張壓 ≥110、血糖 <70 或 ≥400、血氧 <90、心跳 ≥130 或 <40 | 依這位長者的基線調整（例如平常就 160） |
| 5 | 「燙到」／`kebakar` 單獨 | 收 | 看護自己煮飯燙到手也會觸發；可要求身體部位或「嚴重／水泡」 |
| 6 | 「手腳無力」 | 收（舊清單既有） | 可能是疲勞；可改成只收「突然／單側」 |
| 7 | 「講話不清楚」／`bicara nggak jelas` | 收 | 假牙、無牙長者的基線；可要求「突然」 |
| 8 | 「站不起來」「爬不起來」／`tidak bisa berdiri` | 收 | 臥床長者的基線描述 |
| 9 | 「一直喘」、`sesek` 單獨、`napasnya ngos-ngosan` | 收 | COPD 長者的基線 |
| 10 | 「冒冷汗」／`keringat dingin` 單獨 | 收 | 也可能是退燒、緊張 |
| 11 | 「吃了兩次藥」 | 收（「一天吃兩次」不收） | 「今天吃了兩次藥，早晚各一次」是正常回報，會誤報 |
| 12 | 問句抑制（「跌倒了嗎」「是不是中風了」「jatuh nggak?」） | 抑制 | 家屬問「是不是中風」時提示也有價值；可只抑制「有沒有／嗎」不抑制「是不是」 |
| 13 | 「會」當假設線索（「她會跌倒」） | 不收 | 「怎麼會跌倒」是真的跌倒；「她會跌倒」是預測。目前靠「怕／擔心」抓前者 |
| 14 | 是否擴大到「當天處理」等級 | 不收：吐不停、拉肚子、尿不出來、脫水、嗜睡、體溫過低 | 若擁有者希望這些也提示，需另一種較弱的文案，否則會稀釋「立即」 |
| 15 | 走失類別的主詞清單 | 阿嬤／阿公／媽媽／她／他…；nenek／kakek／oma／ibu… | 依家裡實際稱呼補上（例如名字、「媽」的方言寫法） |
| 16 | 照片路徑是否該套用 guard | 維持既有：辨識結果整段丟進來 | 藥袋說明會誤報；可只掃「中文摘要」段或關掉 |
| 17 | guard 是否也掃描**譯文** | 不掃 | 譯文是標準語，能補口語漏掉的說法（看護寫的方言印尼文，譯文會是「跌倒」）；但要重寫第 6 節的邊界，且翻譯失敗時等於沒有第二層 |
| 18 | 規則層之後加 LLM 第二層 | 不做 | 見 2.2；需要成本、延遲與 fallback 設計，另開 issue |

## 9. 不採用的替代方案

- **只補關鍵字不改方法**：否定與假設語境的誤報是結構問題，字串清單無法表達「之前有沒有『沒有』」。
- **完整的簡繁轉換函式庫**：Worker 體積與依賴；只對映規則用到的字就夠，且可審。
- **模糊比對／編輯距離**：與 `commonPhrases` 的取捨一致——模糊會把「跌倒」配到不相干的字；拼字變異改由 pattern 明列（`jat[uo]h`、`na[fp]as`）。
- **把否定窗口設成「任意 N 字」**：N=2 會吃掉「沒站穩跌倒」，N=0 會漏掉「沒有再跌倒」；改成「否定詞＋限定填充詞」才兩邊都對。
- **回傳命中的原文片段方便除錯**：會誘使人寫進 log；只回傳類別 id。
- **在譯文裡改寫或加粗警訊**：Issue 非範圍，且會撞到 benchmark H4。

## 10. 版本規則

- `version` 只增不減；改題目、規則或門檻都要遞增，並在 `TECHNICAL.md` 的索引段落記一行。
- 類別 id 一旦被語料或 log 用過就不重命名；要合併類別時保留舊 id 作別名。
- 新題一律虛構；發現真實對話裡的新句型時，改寫成假例句再入庫。
