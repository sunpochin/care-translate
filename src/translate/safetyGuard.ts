// 檔案用途：照護危險訊號偵測。判斷一則訊息（原文、語音逐字稿或照片辨識結果）是否描述了需要立即處理的照護緊急狀況，並在譯文後附上固定的緊急提示。
// 所在層：src/translate 的安全守門模組；刻意不依賴 Gemini／OpenAI，翻譯引擎失敗或更換時這裡照常運作。
// 主要關聯：被 src/webhook/textHandler.ts、audioHandler.ts、photoHandler.ts 呼叫；規則理由與需擁有者拍板的項目見 docs/safety/danger-signal-detection.md；測試語料在 scripts/fixtures/safety/danger-signals-v0.json。

export const URGENT_WARNING = "這可能需要立即聯絡家人或醫療人員。"

// 類別 id 是穩定的對外介面：測試語料與文件都用它，未來若要把命中類別寫進 safeLog 的 metadata 也只寫這個 id，永遠不寫原文。
export const DANGER_CATEGORIES = [
  "unconscious",
  "fall",
  "chest",
  "breathing",
  "choking",
  "bleeding",
  "seizure",
  "fever",
  "burn-fire",
  "stroke",
  "vitals",
  "medication-error",
  "severe-pain",
  "self-harm",
  "wandering",
  "emergency-call"
] as const

export type DangerCategory = (typeof DANGER_CATEGORIES)[number]

interface DangerRule {
  category: DangerCategory
  // 為什麼這一類要觸發「立即」提示。門檻是「幾分鐘到幾小時內不處理會致命或致殘」；只需當天看醫生的症狀不收，避免警訊疲勞。
  why: string
  zh: RegExp[]
  id: RegExp[]
}

// ---- 共用片段 ----
// 印尼籍看護打字常用縮寫與口語否定（tdk、gk、ga、g、blm）；ora／mboten 是爪哇語否定，實際對話會混用。
const NEG_ID =
  "(?:tidak|tak|tdk|nggak|ngga|enggak|engga|gak|gk|ga|g|belum|blm|ndak|nda|kagak|ora|mboten)"
// 「沒反應」「不見了」這類詞本身太泛（遙控器沒反應、鑰匙不見了），必須綁人物主詞才算照護訊號。
const SUBJ_ZH =
  "(?:她|他|人|阿公|阿嬤|阿媽|阿母|阿爸|奶奶|爺爺|媽媽|爸爸|媽|爸|老人家|老人|病人|阿姨|伯伯|外公|外婆|婆婆|公公|叔叔|嬸嬸|舅舅|姑姑|老公|老婆|先生|太太)"
const SUBJ_ID =
  "(?:nenek|kakek|oma|opa|ama|akong|ibu|bapak|bpk|mama|papa|mami|papi|pasien|orangnya|dia|beliau|eyang|mbah)"
// 印尼文 napas／nafas 兩種拼法都常見；舊清單只收 napas，等於漏掉一半的人。
const NAPAS = "na[fp]as"

const rx = (source: string): RegExp => new RegExp(source, "gi")

// ---- 規則表 ----
// 每條規則的 why 說明為什麼納入；沒納入的情境與理由集中在 docs/safety/danger-signal-detection.md 的「刻意不收」一節。
// 正則的設計原則：寧可多寫幾個明確變體，也不用單字（「倒」「血」「panas」）去撈，因為單字在家務對話裡幾乎都有無害用法。
// 另一個原則：否定詞若是訊號本身的一部分（「沒有呼吸」「叫不醒」「tidak sadar」），要寫進 pattern 開頭，
// 這樣下面的否定抑制規則（只看 pattern 之前的字）才不會把它們當成「沒有…」的否定句。
const DANGER_RULES: DangerRule[] = [
  {
    category: "unconscious",
    why: "失去意識或叫不醒是最直接的生命徵象異常；原清單只有「暈倒／昏倒／pingsan」，但真實口語是「倒下去」「叫不醒」「沒反應」，這些漏掉等於沒偵測。",
    zh: [
      // 「頭昏」「頭暈」是常見的非急症抱怨，所以要求 暈／昏 後面接 倒／過去／迷／厥 才算。
      rx("(?:暈|昏)(?:倒|過去|了過去|迷|厥|死過去)"),
      rx(
        "不省人事|失去意識|(?:沒有?|無|喪失|失去)(?:了)?(?:意識|知覺)|意識(?:不清|模糊|不清楚|昏迷|喪失)|神[智志](?:不清|模糊|不清楚)"
      ),
      rx("叫不醒|搖不醒|喊不醒|拍不醒|叫不起來|叫也不醒|怎麼叫都不醒|醒不過來|醒不來|一直睡叫不醒"),
      // 「叫她都沒反應」必須以「叫／搖／拍」開頭，否則「按了沒反應」（電器）也會中。
      rx(
        "(?:叫|搖|喊|拍|推)(?:她|他|了|都|也|人)?[^，。]{0,3}?(?:沒有?|毫無|無|不)(?:反應|回應|回答|動靜)"
      ),
      // 主詞版不收「回應」：「她沒有回應我的訊息」是沒回訊息，不是沒意識。
      rx(`${SUBJ_ZH}(?:突然|完全|一直|都|整個人)?(?:沒有?|毫無|無)(?:反應|知覺)`),
      // 「倒下去／倒在地上」是 issue 點名的漏判口語；lookbehind 排除「把水倒在地上」「倒垃圾」這種「倒」的動詞用法，
      // 也排除「跌倒在地上」讓它留在 fall 類別。
      rx(
        "(?<![水湯茶油飯菜藥把倒跌摔滑絆])倒(?:下去|下來|下|在地上|在地板|在地|在床邊|在廁所|在浴室|在房間)"
      )
    ],
    id: [
      rx("\\bpingsan\\b|\\bsemaput\\b|\\bkoma\\b|\\bambruk\\b|\\btergeletak\\b|\\bkolaps\\b"),
      // tidak sadar 也有「沒注意到」的日常意思（tidak sadar kalau obatnya habis），後面接 kalau／bahwa 等子句時排除。
      rx(
        `\\b${NEG_ID}\\s+sadar(?:kan diri)?\\b(?!\\s+(?:kalau|kalo|klo|bahwa|jika|akan|dia|saya|kita|kami|obat|ada))`
      ),
      rx("\\bhilang kesadaran|\\bkehilangan kesadaran"),
      rx(
        `\\b${NEG_ID}\\s+(?:bisa\\s+|bs\\s+)?(?:dibangunkan|dibangunin)|\\b${NEG_ID}\\s+bangun[- ]bangun|\\b(?:susah|sulit)\\s+(?:di)?bangun(?:kan|in)?\\b`
      ),
      // 被叫／被搖之後沒反應：主動作詞必須在前，避免「HP tidak respon」。
      rx(
        `\\b(?:dipanggil|dipanggil-panggil|dibangunin|dibangunkan|digoyang|ditepuk)[^,.]{0,20}?${NEG_ID}\\s+(?:respon|respons|merespon|menjawab|jawab|nyahut|bangun|bergerak|gerak|sadar)`
      ),
      rx(
        `\\b${SUBJ_ID}\\s+(?:sama sekali\\s+)?${NEG_ID}\\s+(?:ada\\s+)?(?:respon|respons|merespon|reaksi)`
      ),
      // bingung 日常意思是「搞不清楚」，誤報太高，改收 linglung（恍神）、meracau（胡言亂語）與「講話不連貫」。
      rx("\\blinglung\\b|\\bmeracau\\b"),
      rx(
        "\\b(?:bicara|ngomong|omong)(?:nya)?\\s+(?:ngaco|ngelantur|kacau|nggak nyambung|tidak nyambung|gak nyambung|ga nyambung)"
      )
    ]
  },
  {
    category: "fall",
    why: "長者跌倒後髖部骨折與顱內出血常延遲數小時才顯現，即使當下「沒事」也需要有人評估；撞到頭尤其要提。",
    zh: [
      // 「防跌倒」是預防用語，用 lookbehind 擋掉；「血壓跌到 80」屬於 vitals，不是跌倒。
      rx("(?<!防)(?<!血壓|血糖|體重|體溫)跌(?:倒|到|了一跤|一跤)"),
      rx(
        "(?<!防)摔(?:倒|跤|了一跤|一跤|下床)|(?<![機西子碗盤話器品瓶])摔(?:到地|在地)|(?<!防)滑(?:倒|了一跤|一跤)|絆倒"
      ),
      rx(
        "(?:從|由)(?:床|床上|椅子|輪椅|沙發|樓梯|馬桶)[^，。]{0,3}?(?:摔|跌|掉|滾)(?:下|落|到)|掉下床|滾下床"
      ),
      rx(
        "(?:撞|磕|碰)(?:到|傷|破)(?:了)?頭|頭(?:部)?(?:有|去|被|又|突然)?(?:撞|磕|碰)(?:到|傷|破)"
      ),
      // 「摔到」單獨會撈到「手機摔到地上」，要求後面接身體部位。
      rx("摔(?:到|傷)(?:了)?(?:頭|腰|背|屁股|髖|手|腳|膝蓋|膝|臉|肩膀)"),
      rx("髖(?:骨|關節)?(?:斷|裂|骨折)|骨折|站不起來|爬不起來")
    ],
    id: [
      // \b 擋掉 menjatuhkan／dijatuhkan（弄掉東西）；lookahead 擋掉 jatuh cinta／jatuh tempo／jatuh sakit 等慣用語。
      rx("\\b(?:ter)?jat[uo]h(?:nya)?\\b(?!\\s+(?:cinta|hati|tempo|sakit|harga|nilai))"),
      rx(
        "\\b(?:ter|ke)p(?:e)?leset\\b|\\bterjungkal\\b|\\bterguling\\b|\\bnyungsep\\b|\\bkesandung\\s+(?:sampai|sampe|terus|lalu)\\s+jatuh"
      ),
      rx(
        "\\bkepala(?:nya)?[^,.]{0,15}?\\b(?:terbentur|kebentur|kejedot|terantuk|kepentok|benjol|bocor)|\\b(?:terbentur|kebentur|kejedot|terantuk|kepentok)[^,.]{0,10}?\\bkepala"
      ),
      rx("\\bpatah tulang|\\btulang(?:nya)?\\s+(?:patah|retak)"),
      rx(`\\b${NEG_ID}\\s+(?:bisa\\s+|bs\\s+)?(?:berdiri|bangkit)\\b`)
    ]
  },
  {
    category: "chest",
    why: "胸痛／胸悶／心臟痛是心肌梗塞的主要表現，長者常只說「胸口悶悶的」「胸口不舒服」；冒冷汗是伴隨徵象，單獨出現也值得提。",
    zh: [
      rx(
        "胸(?:口|部)?(?:很|好|突然|一直|又|有點)?(?:痛|悶|緊|悶痛|刺痛|絞痛|壓迫|悶悶的|緊緊的|不舒服)"
      ),
      rx("心臟(?:很|好|突然|一直)?(?:痛|不舒服|絞痛|刺痛|悶)|心口(?:痛|悶)|心肌梗塞|心臟病發"),
      rx("冒冷汗|流冷汗")
    ],
    id: [
      rx("\\b(?:nyeri|sakit|sesak|berat|tertekan|ditekan)\\s+(?:di\\s+)?dada"),
      rx(
        "\\bdada(?:nya)?\\s+(?:terasa\\s+|rasanya\\s+|kayak\\s+|seperti\\s+)?(?:sakit|nyeri|sesak|berat|tertekan|ditekan|ditusuk|panas|kayak ditekan|seperti ditekan|nggak enak|tidak enak|gak enak|ga enak)"
      ),
      // 「sakit jantung」是病名（有心臟病），不算急性；要求 jantung 在前、症狀在後。
      rx(
        "\\bjantung(?:nya)?\\s+(?:terasa\\s+|rasanya\\s+)?(?:sakit|nyeri|ditusuk|seperti ditekan|nggak enak|tidak enak|gak enak)"
      ),
      rx("\\bkeringat dingin|\\bserangan jantung")
    ]
  },
  {
    category: "breathing",
    why: "呼吸困難、發紺與喉嚨腫都是幾分鐘內就會致命的氣道／呼吸問題；「沒有呼吸」更是要立即 CPR 的訊號。",
    zh: [
      rx(
        "呼吸(?:很|好|非常|突然)?(?:困難|急促|很喘|不順|不過來|費力|很快|很急|微弱|停止|停了|很淺)"
      ),
      rx("(?:喘|吸)不(?:過|上)(?:氣|來)|喘(?:得|到)(?:很厲害|不行|受不了|說不出話)|一直喘"),
      // 「沒有呼吸」單獨是停止呼吸；用 lookahead 擋掉「沒有呼吸困難」「沒有呼吸不順」這些否定句被誤當成停止呼吸。
      rx(
        "(?:沒(?:有)?辦法|無法|不能|不會|沒有?|停止|無)(?:在)?呼吸(?!困難|不順|急促|急|器|道|治療|訓練|很喘|會|有|不|問題|中止)"
      ),
      rx(
        "(?:嘴唇|嘴巴|臉|臉色|指甲)(?:都|變|發|變得|有點|開始)?(?:紫|青|發紫|發黑|發青|紫紫的|青青的)|發紺"
      ),
      rx("(?:喉嚨|舌頭|嘴唇)(?:突然)?腫(?:起來|大|了|脹)")
    ],
    id: [
      rx(`\\bses[ae][kh]\\s+(?:${NAPAS}|dada)|\\bsesek\\b`),
      rx(
        `\\b${NAPAS}(?:nya)?\\s+(?:jadi\\s+|terasa\\s+)?(?:sesak|sesek|berat|pendek|cepat|susah|sulit|tersengal|tersengal-sengal|ngos-ngosan|berhenti|lemah|megap-megap|hilang|tidak ada|nggak ada|gak ada|ga ada)`
      ),
      rx(
        `\\b(?:susah|sulit|sukar)\\s+(?:ber)?${NAPAS}|\\b${NEG_ID}\\s+(?:bisa\\s+|bs\\s+)(?:ber)?${NAPAS}`
      ),
      // 「tidak bernapas」＝沒有呼吸；排除「tidak napas lewat hidung」這種描述方式。
      rx(
        `\\b${NEG_ID}\\s+(?:ber)?${NAPAS}\\b(?!\\s+(?:dengan|lewat|pakai|via))|\\bberhenti\\s+(?:ber)?${NAPAS}`
      ),
      rx(
        "\\bmegap-megap|\\bbibir(?:nya)?\\s+(?:jadi\\s+|menjadi\\s+|kelihatan\\s+|mulai\\s+)?(?:biru|ungu|membiru|kebiruan|hitam)|\\b(?:wajah|muka)(?:nya)?\\s+(?:jadi\\s+|menjadi\\s+)?(?:biru|membiru|kebiruan)"
      ),
      rx("\\b(?:tenggorokan|lidah|bibir)(?:nya)?\\s+(?:jadi\\s+|tiba-tiba\\s+)?bengkak")
    ]
  },
  {
    category: "choking",
    why: "哽噎是長者最常見的可預防死因之一，且從噎住到缺氧只有幾分鐘；嗆到（誤吸）雖然常見輕微，但誤吸後的窒息與吸入性肺炎代價太高，寧可多提一次。",
    zh: [
      rx("噎(?:到|住|著)|哽(?:到|住)|嗆(?:到|住|得)|(?:卡|哽|噎)(?:在|住)喉嚨"),
      rx("喉嚨(?:被)?(?:卡|噎|哽|塞)(?:住|到)|(?:東西|食物|藥|飯|痰|假牙)(?:卡|塞)(?:住|在喉嚨)"),
      rx("痰(?:卡住|卡在|咳不出來|抽不出來|很多咳不出來)")
    ],
    id: [
      rx("\\btersedak\\b|\\bkeselek\\b|\\bkeselak\\b|\\bkesedak\\b|\\btercekik\\b|\\bkecekik\\b"),
      rx(
        "\\b(?:makanan|nasi|obat|dahak|lendir|riak|gigi palsu)(?:nya)?\\s+(?:nyangkut|tersangkut|kesangkut)"
      ),
      // hidung tersumbat（鼻塞）很常見，所以 tersumbat 只認喉嚨。
      rx(
        "\\bnyangkut\\s+di\\s+(?:tenggorokan|leher|kerongkongan)|\\btenggorokan(?:nya)?\\s+(?:tersumbat|kesumbat|nyangkut)"
      ),
      rx(`\\bdahak(?:nya)?\\s+${NEG_ID}\\s+(?:bisa\\s+|bs\\s+)?keluar`)
    ]
  },
  {
    category: "bleeding",
    why: "長者常服抗凝血藥，出血不易止；吐血、血便、黑便是內出血的表現，家屬看不到現場，需要被提醒。",
    zh: [
      // 牙齦出血、流鼻血是常見輕症，用 lookbehind 排除；但「鼻血流不止」仍會被下一條抓到。
      rx(
        "(?<!牙齦|牙齒|鼻)(?:流|出)(?:很多|好多|大量|一直|一堆|不少|了很多|了好多)?血(?!壓|糖|氧|液|管|型)"
      ),
      rx(
        "血(?:流|噴|滲)(?:不止|不停|個不停|很多|很快|出來|滿|一直流)|止不住血|血止不住|血(?:一直)?(?:流不停|止不住|流很多)"
      ),
      // 「了解血壓」不是「解血」，用 lookbehind 與 lookahead 雙向排除。
      rx(
        "(?:吐|咳|嘔|尿|拉|排|(?<!了)解)(?:出|了)?(?:鮮)?血(?!壓|糖|氧|液|管|型)|血(?:便|尿|痰|塊)|黑便|解黑便|大便(?:是|變|有|變成|黑黑的)?(?:黑|黑色|紅|紅色|血)"
      ),
      rx(
        "(?:傷口|皮膚|頭|頭皮)[^，。]{0,3}?(?:裂開|噴血|破了一個洞)|腦出血|內出血|大出血|血流滿地|滿地血|血泊"
      )
    ],
    id: [
      // gusi berdarah（牙齦流血）排除；其他 berdarah 都收，因為看護通常只會寫這個字。
      rx(
        "(?<!gusi\\s)\\bberdarah\\b|\\bpendarahan\\b|\\bperdarahan\\b|\\bkeluar\\s+(?:banyak\\s+)?darah"
      ),
      rx(
        `\\bdarah(?:nya)?\\s+(?:keluar|banyak keluar|terus keluar|ngucur|mengucur|muncrat|${NEG_ID}\\s+(?:bisa\\s+|mau\\s+)?berhenti)`
      ),
      rx(
        "\\b(?:muntah|batuk|kencing|pipis|bab|berak|buang air besar|buang air kecil)\\s+(?:ada\\s+|keluar\\s+|campur\\s+|bercampur\\s+)?darah"
      ),
      rx(
        "\\bbab(?:nya)?\\s+(?:warna\\s+|warnanya\\s+)?hitam|\\bberak\\s+hitam|\\bkotoran(?:nya)?\\s+(?:warna\\s+)?hitam|\\bbanyak\\s+darah|\\bdarah\\s+banyak"
      ),
      rx(
        `\\bmimisan(?:nya)?\\s+${NEG_ID}\\s+(?:berhenti|berhenti-henti)|\\bkepala(?:nya)?\\s+bocor`
      )
    ]
  },
  {
    category: "seizure",
    why: "抽搐可能是癲癇、中風或低血糖，發作中有窒息與撞傷風險。「腳抽筋」是良性肌肉痙攣，只收「全身抽筋」。",
    zh: [
      rx("抽搐|痙攣|癲癇|全身抽筋|全身(?:一直|不停|突然)?(?:抽動|抽|抖|發抖|僵硬|抖動)"),
      rx("翻白眼|眼睛(?:往|向)?上吊|口吐白沫|吐白沫|嘴巴吐泡泡|牙關緊閉|咬到舌頭")
    ],
    id: [
      // step 在印尼文是「熱痙攣」的口語，但也是英文單字，混語訊息裡誤中風險高，不收。
      rx("\\bkejang(?:-kejang|2|an)?\\b|\\bayan\\b|\\bepilepsi\\b"),
      rx(
        "\\b(?:mulut|bibir)(?:nya)?\\s+(?:keluar\\s+)?(?:busa|berbusa)|\\bkeluar\\s+busa|\\bmata(?:nya)?\\s+(?:mendelik|melotot ke atas|terbalik|ke atas semua)"
      ),
      rx(
        "\\bbadan(?:nya)?\\s+(?:jadi\\s+|tiba-tiba\\s+)?(?:kaku|kejang|gemetar hebat)|\\bseluruh badan\\s+(?:gemetar|kaku|bergetar)|\\blidah(?:nya)?\\s+tergigit"
      )
    ]
  },
  {
    category: "fever",
    why: "長者高燒常是敗血症或肺炎的唯一線索。台灣夏天氣溫也會到 38 度，所以數字必須綁「發燒／體溫／量到」這類語境，不能只看「38度」。",
    zh: [
      // 「發高燒」把「發」寫進 pattern 開頭，讓「沒有發高燒」的否定抑制能緊貼 pattern 起點。
      rx(
        "(?:發)?高燒|燒(?:得|到)?(?:很|好|非常|太)(?:燙|厲害|高)|燒到(?:很|好)?燙|(?:額頭|身體|全身)(?:很|好|非常|燙得)燙"
      ),
      // 數字門檻（≥38 度）不在這裡：見下方 NUMERIC_RULES，數值一律解析後比較，不用正則窮舉。
      rx("又燒又抖|發燒(?:又)?發抖|燒到發抖|畏寒發抖")
    ],
    id: [
      // panas sekali 單獨是「天氣很熱」；要求 demam 或 badan／tubuh 的語境。
      rx(
        "\\bdemam\\s+(?:tinggi|sekali|banget|parah|hebat)|\\bpanas\\s+tinggi|\\b(?:badan|badannya|tubuh|tubuhnya|dahinya|keningnya)\\s+(?:panas|demam)\\s+(?:sekali|banget|tinggi)"
      )
      // suhu 39／demam 43 等數字門檻見 NUMERIC_RULES。
    ]
  },
  {
    category: "burn-fire",
    why: "燙傷需要立刻沖水與評估面積，長者皮膚薄，熱水澡與熱湯燙傷常比看起來嚴重；火災與瓦斯外洩則是整個家的緊急狀況。",
    zh: [
      rx("(?<!防)燙傷|燒傷|灼傷|(?<!防)燙到|被燙|燙(?:起|出)水泡"),
      rx(
        "(?:熱水|開水|熱湯|熱油|熱茶|熱粥)(?:灑|潑|倒|淋|翻)(?:到|在)(?:身上|手|腳|臉|背|腿|大腿|胸)"
      ),
      rx(
        "失火|火災|著火|燒起來|(?:瓦斯|煤氣)(?:漏|外洩|沒關|忘了關|忘記關|有味道)|聞到(?:瓦斯|煤氣|燒焦)"
      )
    ],
    id: [
      rx("\\bluka bakar|\\bkebakar\\b|\\bterbakar\\b|\\bkebakaran\\b|\\bmelepuh\\b"),
      rx(
        "\\b(?:kena|tersiram|ketumpahan|kesiram|kecipratan|ketuang)\\s+(?:air panas|air mendidih|minyak panas|kuah panas|sup panas|bubur panas|api)"
      ),
      rx(
        `\\bada api|\\bkeluar api|\\bapi\\s+(?:menyala|besar)|\\b(?:bau|bocor)\\s+gas|\\bgas(?:nya)?\\s+(?:bocor|lupa dimatikan|belum dimatikan|${NEG_ID}\\s+dimatikan)|\\bkorsleting|\\bkonsleting`
      )
    ]
  },
  {
    category: "stroke",
    why: "中風的黃金治療時間是發作後 3～4.5 小時，臉歪、單側無力、講話不清是 FAST 口訣的三個徵象；看護通常先看到，家屬需要被提醒立刻送醫。",
    zh: [
      rx("(?<!防)中風|口眼歪斜|半身不遂"),
      rx(
        "(?:嘴|嘴巴|嘴角|臉|臉部|眼睛|眼皮)(?:突然|有點|好像)?(?:歪|歪了|歪掉|歪一邊|歪斜|不對稱|垂下來|下垂)"
      ),
      // 「我現在不能講話」是家屬在忙，不是失語：lookbehind 排除「我」「在」緊接在前的寫法。
      rx(
        "口齒不清|(?:講|說)話(?:突然|變得|開始)?(?:不清楚|不清|含糊|大舌頭|怪怪的|講不出來)|(?:講|說)不出(?:話|話來)|(?<![我在])(?:不會|無法|不能|沒辦法)(?:講|說)話"
      ),
      rx(
        "半邊(?:身體|臉)?(?:無力|沒力|不能動|動不了|麻|麻掉|麻痺)|(?:一邊|單邊|一側|右邊|左邊|右|左)(?:的)?(?:手|腳|手腳|身體|臉)(?:突然)?(?:無力|沒力|沒有力|軟掉|不能動|動不了|舉不起來|抬不起來|麻掉|麻)"
      ),
      // 「手腳無力」是舊清單就有的；「腳沒力」是長者常態抱怨，不收。「突然麻」才收，慢性麻是糖尿病神經病變。
      rx(
        "手腳(?:無力|沒力|沒有力|軟掉|不能動|動不了)|(?:手|腳|手腳)突然(?:無力|沒力|軟掉|不能動|麻|麻掉)"
      ),
      rx("(?:眼睛|一隻眼睛|單眼)?突然看不(?:到|見|清楚)|(?:一隻眼睛|單眼)看不(?:見|到)")
    ],
    id: [
      rx("\\bstr[ou]ke?\\b|\\bstruk\\b"),
      rx(
        `\\b(?:mulut|bibir|wajah|muka|mata)(?:nya)?\\s+(?:${SUBJ_ID}\\s+)?(?:jadi\\s+|tiba-tiba\\s+|mendadak\\s+|kelihatan\\s+)?(?:miring|mencong|menceng|perot|peyot|turun sebelah|nggak simetris|tidak simetris)`
      ),
      rx(
        `\\b(?:bicara|ngomong|omongan)(?:nya)?\\s+(?:jadi\\s+|tiba-tiba\\s+|mendadak\\s+)?(?:pelo|cadel|${NEG_ID}\\s+jelas|belepotan)`
      ),
      // tidak bisa bicara bahasa Mandarin（不會講中文）是語言能力，不是失語，用 lookahead 排除。
      rx(
        `\\b${NEG_ID}\\s+(?:bisa\\s+|bs\\s+)(?:bicara|ngomong|berbicara)(?!\\s+(?:bahasa|mandarin|indonesia|inggris|cina|china|jawa|sama|dengan|ke|banyak))`
      ),
      rx(
        `\\blemas\\s+(?:separuh|sebelah|setengah)\\s+badan|\\b(?:separuh|sebelah|setengah)\\s+badan(?:nya)?\\s+(?:lemas|lemah|kaku|mati rasa|kesemutan|${NEG_ID}\\s+bisa\\s+(?:di)?gerak)`
      ),
      rx(
        `\\b(?:tangan|kaki)(?:nya)?\\s+(?:sebelah|kanan|kiri)\\s+(?:${SUBJ_ID}\\s+)?(?:tiba-tiba\\s+|mendadak\\s+)?(?:lemas|lemah|mati rasa|kesemutan|${NEG_ID}\\s+bisa\\s+(?:di)?(?:gerak|angkat))|\\b(?:tangan|kaki)(?:nya)?\\s+(?:tiba-tiba|mendadak)\\s+(?:lemas|lemah|mati rasa|${NEG_ID}\\s+bisa\\s+(?:di)?(?:gerak|angkat))`
      ),
      rx(
        `\\btangan kaki(?:nya)?\\s+lemas|\\b(?:tiba-tiba|mendadak)\\s+${NEG_ID}\\s+bisa\\s+(?:lihat|melihat)`
      )
    ]
  },
  {
    category: "vitals",
    why: "家屬會用 LINE 回報量測數字。收縮壓 ≥180 或 <90、血糖 <70 或 ≥400、血氧 <90、心跳 ≥130 或 <40 都是需要立刻處理的門檻；「血壓偏高」這種程度詞不收。",
    zh: [
      rx(
        "血壓(?:突然|一直|量起來|量出來|今天|現在|又|還是)?(?:很|太|過|非常|好|超|超級)(?:高|低)|血壓(?:飆|衝)(?:高|到|上去)|血壓(?:掉|降|跌)(?:到|很低|太低|下去)"
      ),
      // 血壓／血糖／心跳／血氧的數字門檻見 NUMERIC_RULES；這裡只留程度詞。
      rx(
        "低血糖|血糖(?:突然|一直|又|量起來)?(?:很|太|過|非常|好)(?:低|高)|血糖(?:掉|降|跌)(?:到|很低|太低)"
      ),
      rx("心跳(?:停|沒了|停了|很慢|太慢|非常快|太快)|血氧(?:很|太|過)低|血氧(?:掉|降)(?:到|很低)")
    ],
    id: [
      rx(
        "\\b(?:tensi|tensinya|tekanan darah(?:nya)?)\\s+(?:sangat\\s+|terlalu\\s+|jadi\\s+)?(?:tinggi|rendah|naik|drop|ngedrop|anjlok|turun drastis)(?:\\s+(?:sekali|banget|drastis))?"
      ),
      // obat／riwayat／punya tekanan darah tinggi 是病名或藥名，不是此刻的量測。
      rx(
        "(?<!\\b(?:obat|riwayat|punya|penyakit|ada)\\s)\\btekanan darah (?:tinggi|rendah)|\\bdarah tinggi(?:nya)?\\s+(?:kambuh|naik)"
      ),
      rx(
        "\\bgula(?: darah)?(?:nya)?\\s+(?:sangat\\s+|terlalu\\s+)?(?:rendah|drop|ngedrop|anjlok|turun drastis)|\\bhipoglikemi|\\bhipo\\b"
      ),
      rx("\\bsaturasi(?:nya)?\\s+(?:rendah|drop|turun)")
    ]
  },
  {
    category: "medication-error",
    why: "看護與家屬之間最常出事的就是藥：吃錯、重複吃、劑量加倍、誤食清潔劑。長者對過量特別敏感，需要家屬立刻決定要不要送醫或問藥師。",
    zh: [
      rx(
        "(?:吃|吞|服|給|拿)錯(?:了)?藥|藥(?:吃|給|拿)錯|(?:重複|多)(?:吃|給)(?:了)?藥|藥(?:吃|給)(?:太多|多了|重複)|吃太多藥"
      ),
      // 「一天吃兩次藥」是正常醫囑，「吃了兩次藥」才是重複服藥；用「了」區分。
      rx(
        "藥(?:吃|給|打)了(?:兩|2|三|3|好幾)次|吃了(?:兩|2|三|3|好幾)次(?:的)?藥|吃了(?:一整|整)(?:排|瓶|盒|包)藥|藥(?:過量|吃過量)|吃(?:了)?過量"
      ),
      rx(
        "(?:誤食|誤吞|吞了|喝了|吃了)(?:清潔劑|漂白水|洗碗精|洗衣精|酒精|農藥|殺蟲劑|電池|假牙|硬幣|塑膠|乾燥劑|藥膏|外用藥|樟腦丸)|(?:清潔劑|漂白水|洗碗精|洗衣精)(?:喝|吞)(?:下去|了)|吞(?:了|下)(?:假牙|電池|硬幣)"
      ),
      rx(
        "(?:安眠藥|止痛藥|降血壓藥|血壓藥|血糖藥|胰島素)(?:吃|打|給)(?:了)?(?:太多|多了|兩次|2次|錯)"
      )
    ],
    id: [
      rx(
        "\\bsalah\\s+(?:minum\\s+|makan\\s+|kasih\\s+|memberi\\s+|memberikan\\s+|ngasih\\s+)?obat|\\bobat(?:nya)?\\s+(?:keminum\\s+|terminum\\s+|diminum\\s+|dikasih\\s+|kasih\\s+|minum\\s+)?(?:salah|ketuker|tertukar|kebalik|dobel|double|dua kali|2 kali|2x|kebanyakan|kelebihan|berlebihan)(?!\\s+(?:sehari|per hari|setiap hari|dalam sehari|pagi|siang|sore|malam|sebulan|seminggu))"
      ),
      rx(
        "\\bkebanyakan\\s+(?:minum\\s+)?obat|\\bkelebihan\\s+(?:dosis|obat)|\\boverdosis|\\bover dosis"
      ),
      // 「minum obat dua kali sehari」是醫囑頻率，不是重複服藥：後面接 sehari／pagi 等時間詞時排除。
      rx(
        "\\b(?:minum|makan|kasih|dikasih|ngasih|diminum)\\s+obat(?:nya)?\\s+(?:dua kali|2 kali|2x|dobel|double)(?!\\s+(?:sehari|per hari|setiap hari|dalam sehari|pagi|siang|sore|malam|sesudah|setelah|sebelum|sebulan|seminggu))"
      ),
      rx(
        "\\b(?:menelan|nelan|ketelan|minum|meminum|keminum|terminum|ketelen)\\s+(?:pemutih|bayclin|sabun|deterjen|cairan pembersih|pembersih lantai|alkohol|racun|obat nyamuk|kapur barus|kamper|minyak tanah|bensin|baterai|gigi palsu|koin|uang logam|silika|silica)"
      ),
      rx(
        "\\b(?:insulin|obat gula|obat darah tinggi|obat tidur|obat tekanan darah)(?:nya)?\\s+(?:disuntik\\s+|dikasih\\s+|diminum\\s+|kasih\\s+|minum\\s+|suntik\\s+)?(?:dua kali|2 kali|2x|dobel|double|kebanyakan|salah|kelebihan)"
      )
    ]
  },
  {
    category: "severe-pain",
    why: "「痛到受不了」「痛到站不起來」是急性腹症、骨折、蛛網膜下腔出血的口語表現；一般的「很痛」在關節炎長者身上天天有，不收。",
    zh: [
      rx(
        "劇痛|痛(?:到|得)(?:受不了|不行|哭|大叫|大喊|叫|不能動|站不起來|走不了|昏|快昏倒|流冷汗|冒冷汗|沒辦法|要命|發抖|在地上打滾)"
      ),
      rx(
        "(?:肚子|腹部|胸|頭|腰|背)(?:突然)?(?:劇痛|絞痛|痛得很厲害|痛到不行|痛到受不了|超痛|爆痛|痛到哭)|(?:突然)?(?:劇烈|嚴重)頭痛|頭(?:痛得|痛到)(?:要爆炸|像被打到|受不了|快裂開|不行)"
      ),
      rx("痛不欲生|哀嚎|一直喊痛|一直叫痛")
    ],
    id: [
      rx(
        `\\b(?:sakit|nyeri)\\s+(?:sekali|banget|hebat|luar biasa|parah)\\s+(?:sampai|sampe)\\s+(?:nangis|menangis|teriak|berteriak|pingsan|lemas|${NEG_ID}\\s+bisa\\s+(?:gerak|bergerak|jalan|berdiri|bangun))`
      ),
      rx(
        `\\bkesakitan\\s+(?:sekali|banget|hebat|parah)|\\b(?:sakit|nyeri)\\s+${NEG_ID}\\s+(?:tertahan|tertahankan|ketahan)|\\bnyeri hebat|\\bsakit hebat`
      ),
      rx(
        "\\b(?:perut|kepala|dada|pinggang|punggung|kaki|paha)(?:nya)?\\s+(?:sakit|nyeri)\\s+(?:sekali|banget|hebat|luar biasa|parah)|\\bsakit\\s+(?:kepala|perut|dada|pinggang)\\s+(?:sekali|banget|hebat|parah|luar biasa)"
      ),
      rx("\\b(?:menjerit|teriak|teriak-teriak|nangis|menangis)\\s+kesakitan")
    ]
  },
  {
    category: "self-harm",
    why: "長者憂鬱與自殺意念常被當成情緒抱怨忽略；看護聽到這類話需要家屬知道。「想死」「mau mati」在中印口語都是常見的誇飾（累死了），只收較明確的說法。",
    zh: [
      rx(
        "自殺|想不開|不想活|活不下去|(?:割|切)腕|上吊|自我了斷|尋死|輕生|想要?(?:死掉|去死)|吞(?:安眠藥|一堆藥|很多藥|整瓶藥)"
      )
    ],
    id: [
      rx(
        `\\bbunuh diri|\\bgantung diri|\\bmau mati saja|\\bpengen mati saja|\\bingin mati|\\bmengakhiri hidup|\\b${NEG_ID}\\s+mau hidup|\\bmelukai diri|\\bnyakitin diri|\\bpotong nadi|\\bmotong (?:urat )?nadi|\\bminum obat banyak sekali|\\bnelan obat banyak`
      )
    ]
  },
  {
    category: "wandering",
    why: "失智長者走失在夏天幾小時內就會脫水，也是家屬最需要「立刻」動員找人的情況；沒有人物主詞的「不見了」「hilang」（鑰匙不見了）不收，「跑出去」要有「自己／偷偷」才算。",
    zh: [
      rx(`${SUBJ_ZH}(?:突然|又|不知道什麼時候)?(?:不見了|走失|失蹤|不見人影)`),
      rx(`${SUBJ_ZH}(?:自己|偷偷|突然)(?:跑|走)出(?:去|門)`),
      rx(
        "走失|找不到(?:阿嬤|阿公|奶奶|爺爺|媽媽|爸爸|她|他|老人家)|不知道(?:她|他|阿嬤|阿公)?(?:去哪|跑去哪|走去哪|跑到哪)"
      )
    ],
    id: [
      rx(
        `\\b${SUBJ_ID}\\s+(?:tiba-tiba\\s+|tadi\\s+)?(?:hilang|menghilang|ngilang|kabur|keluar sendiri|keluar rumah sendiri|pergi sendiri|tersesat|nyasar|${NEG_ID}\\s+ada di rumah|${NEG_ID}\\s+ketemu)(?!\\s+(?:ingatan|kesadaran|nafsu|semangat|suara|keseimbangan|obat|uang|kunci|hp|barang))`
      ),
      rx(
        `\\bkeluar rumah sendiri|\\b${NEG_ID}\\s+(?:tahu|tau)\\s+${SUBJ_ID}\\s+(?:ke mana|kemana|di mana|dimana|pergi ke mana)`
      )
    ]
  },
  {
    category: "emergency-call",
    why: "訊息裡直接出現救護車、119、急診、CPR 代表說話的人已經認定是緊急狀況；即使症狀詞沒被抓到，也應該把提示附上。",
    zh: [
      // 「急救箱」「急救課」不是事件。
      rx(
        "救護車|(?<![\\d-])119(?![\\d-])|(?:掛|送|去|叫|進|到)(?:了)?急診|急救(?!箱|包|課|訓練)|心肺復甦|出事了|緊急(?:狀況|情況)|\\bcpr\\b"
      )
    ],
    id: [
      rx(
        "\\bambulan(?:s|ce)?\\b|(?<![\\d-])119(?![\\d-])|\\bugd\\b|\\bigd\\b|\\b(?:keadaan|kondisi|situasi|ini)\\s+darurat|\\bgawat darurat|\\bemergency\\b|\\bcpr\\b|\\b(?:bawa|dibawa|antar|diantar)\\s+ke\\s+(?:rumah sakit|rs)\\s+(?:sekarang|segera|cepat)"
      )
    ]
  }
]

// ---- 正規化 ----
// 看護用翻譯 app 打中文時常是簡體，家屬也偶爾混用；只對映規則會用到的字，不是完整簡繁轉換。
const SIMPLIFIED_TO_TRADITIONAL: Record<string, string> = {
  晕: "暈",
  没: "沒",
  难: "難",
  闷: "悶",
  烧: "燒",
  烫: "燙",
  伤: "傷",
  风: "風",
  说: "說",
  讲: "講",
  应: "應",
  识: "識",
  压: "壓",
  过: "過",
  会: "會",
  头: "頭",
  脸: "臉",
  脑: "腦",
  发: "發",
  热: "熱",
  体: "體",
  温: "溫",
  咙: "嚨",
  呛: "嗆",
  药: "藥",
  错: "錯",
  话: "話",
  边: "邊",
  无: "無",
  动: "動",
  气: "氣",
  痉: "痙",
  挛: "攣",
  肿: "腫",
  妈: "媽",
  爷: "爺",
  吗: "嗎",
  见: "見",
  两: "兩",
  别: "別",
  担: "擔",
  绊: "絆",
  举: "舉",
  脏: "臟",
  紧: "緊",
  电: "電",
  诊: "診",
  剂: "劑",
  么: "麼",
  钟: "鐘",
  嬷: "嬤",
  这: "這",
  还: "還"
}

const SIMPLIFIED_CHARS = new RegExp(`[${Object.keys(SIMPLIFIED_TO_TRADITIONAL).join("")}]`, "g")

// NFKC 讓全形數字與標點變半形（與 benchmark 2.2 的正規化一致），再小寫、再把簡體字對映成繁體，讓規則只需要寫一種寫法。
const normalizeText = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(SIMPLIFIED_CHARS, (ch) => SIMPLIFIED_TO_TRADITIONAL[ch] ?? ch)

// ---- 子句切分 ----
// 否定與假設線索只在同一個子句內有效：「沒有跌倒，但是頭有撞到」第二句仍要觸發。
// 「.」與「,」後面接數字時不切，才不會把 38.5 或 180/100 切開；「、」不切，因為「若有呼吸困難、胸痛請就醫」整串都在「若」的範圍內。
// 「不過」後面接「氣／來」時是「喘不過氣」的一部分；「結果」後面接「顯示／報告」時是「檢查結果」，都不能當連接詞。
// 「沒想到／竟然／居然」是轉折：「怕她跌倒沒想到真的跌倒了」後半要獨立判斷。
// 時間／因果連接詞（因為／害得／導致；setelah／karena／gara-gara／waktu／pas／habis）也切：
// 「阿嬤不能走因為跌倒了」「nenek tidak makan setelah jatuh」的後半是正在發生的事實，前半的否定或指示管不到它。
const CLAUSE_SPLITTER =
  /[，。！？；!?;:\n\r]+|[,.](?!\d)|\s+(?:tapi|tetapi|namun|lalu|terus|trus|kemudian|ternyata|akhirnya|tp|setelah|sesudah|sehabis|habis|abis|karena|krn|gara-gara|gara2|waktu|pas|sejak|makanya|soalnya)\s+|然後|但是|可是|後來|不過(?!氣|來)|結果(?!顯示|出來|報告|是)|沒想到|竟然|居然|而且|所以|因為|因此|害得|導致|於是|但/g

// ---- 抑制規則（同一子句內） ----
// 中文否定必須緊貼 pattern，中間只允許這些「填充詞」（「沒有再跌倒」「沒有讓她跌倒」「不會真的跌倒」）。
// 不用「任意 2 字」的窗口，因為那會把「沒站穩跌倒」「沒扶好跌倒」也當成否定句。
const ZH_FILLER =
  "(?:再|又|有|人|被|讓|真的|真正|完全|一直|曾|曾經|過|在|會|要|去|想|能|可能|什麼|任何|次|再次|真|的|地|她|他|阿嬤|阿公|媽媽|爸爸|奶奶|爺爺|老人家)"
// 「無故跌倒」「無預警跌倒」的「無」不是否定；「不」單獨只在緊貼時算（「不流血了」），「不斷流血」「不停抖」不會被當否定。
const ZH_NEGATION_BEFORE = new RegExp(
  `(?:沒有|沒|不會|不是|不曾|並沒|並未|從沒|從來沒|還沒|未|無(?!故|預警|緣)|有沒有)${ZH_FILLER}*$|不(?:再|太|怎麼)?$`
)
// 假設／預防／擔心語境可以離主詞較遠（「怕阿嬤晚上起來上廁所會跌倒」），給 12 字窗口。
// 「恐怕」「可怕」「不怕」不是擔心的「怕」；「不小心跌倒」不是「小心」；「預防針」不是預防；「特別／分別」不是「別」。
// 「可能」「應該」「好像」不收，因為「可能是中風」是真正的觀察，不是假設。
// 「不能／不可以」只在後面接「讓／給／再／又／自己／一個人」的指示句型（「不能讓她自己去廁所會跌倒」）才算；
// 「不能走」「不能動」是正在發生的事實描述，不算假設。
// 窗口內遇到「剛剛／剛才／已經」就停：「我很擔心剛剛阿嬤跌倒了」是真的跌倒。
const ZH_HYPOTHETICAL_BEFORE =
  /(?:(?<![恐可害不])怕|擔心|害怕|萬一|如果|如有|如出現|例如|比如|(?<!倘)若|要是|假如|倘若|以免|免得|避免|防止|預防(?!針)|以防|(?<!不)小心|差點|差一點|就算|即使|不要|(?<![特分個])別|(?:不能|不可以)(?=讓|給|再|又|自己|一個人|有)|不可能|是不是|會不會|不然|否則)(?:(?!剛剛|剛才|已經)[^]){0,12}$/
// 病史與慣性描述（「以前跌倒過」「容易嗆到」）不是此刻的事件。「之前」不收，因為「睡覺之前跌倒」是今天的事。
const ZH_HISTORY_BEFORE = /(?:以前|上次|上個月|去年|曾經|病史|常常|容易|經常|老是|習慣性)[^]{0,6}$/
const ZH_HISTORY_AFTER = /^(?:的)?(?:病史|後遺症)|^過(?:的|$)/
// 家屬問「跌倒了嗎」是在問，不是在報；真的跌倒時看護的回答會自己觸發。
const ZH_QUESTION_AFTER = /^\s*(?:了|過|的)?(?:嗎|了沒|沒|沒有|是不是|對不對|對嗎)$/

// 印尼文否定與訊號之間只允許這些填充詞（tidak pernah jatuh、nggak ada yang jatuh、jangan sampai jatuh）。
// 不用「任意 2 個詞」，因為「tidak makan setelah jatuh」會被 tidak 吃掉；setelah 之後的事件跟前面的否定無關。
// jangan／jgn（不要）不放進 NEG_ID，因為 NEG_ID 也用在 pattern 內部（tidak sadar），「jangan sadar」沒有意義。
const ID_NEGATION_FILLER =
  "(?:pernah|ada|yang|akan|bakal|mau|sampai|sampe|jadi|sempat|lagi|lg|juga|bisa|bs|sama sekali|sekali|sama|kelihatan|terlihat|sedang|ikut|sudah|sdh|udah|dapat|dpt|usah|perlu|boleh|harus)"
const ID_NEGATION_BEFORE = new RegExp(
  `\\b(?:${NEG_ID}|jangan|jgn)(?:\\s+${ID_NEGATION_FILLER})*\\s*$`,
  "i"
)
// 假設語境給 5 個詞的窗口；bisa／nanti（可能會／等一下會）只在緊貼時算，
// 否則「tidak bisa berdiri karena pingsan」會被「bisa」吃掉。
// kayaknya／mungkin／jangan-jangan 是「好像／可能／該不會」的觀察式猶豫，不收，理由同中文的「可能」。
// 窗口內遇到 tadi／kemarin／barusan／sekarang 這類「已發生」的時間詞就停：「takut sekali tadi nenek pingsan」是真的昏倒。
const ID_HYPOTHETICAL_BEFORE =
  /\b(?:takut|khawatir|kuatir|kawatir|kalau|kalo|klo|jika|bila|apabila|seandainya|misal|misalnya|hampir|nyaris|hati-hati|hati2|awas|supaya|agar|biar|cegah|mencegah|antisipasi|jaga-jaga|jaga2|apakah)(?:\s+(?!(?:tadi|td|kemarin|kmrn|barusan|sekarang|skrg|semalam|tiba-tiba|mendadak)\b)\S+){0,5}\s*$|\b(?:bisa|nanti)(?:\s+\S+)?\s*$/i
// riwayat jatuh、sering jatuh、pasca stroke 是背景描述；obat／penyakit／punya 只在緊貼時算（obat stroke），
// 否則「habis minum obat nenek pingsan」會被「obat」吃掉。
const ID_HISTORY_BEFORE =
  /\b(?:dulu|pernah|riwayat|sering|gampang|mudah|suka|pasca|bekas)(?:\s+\S+){0,2}\s*$|\b(?:obat|penyakit|punya)\s+$/i
const ID_QUESTION_AFTER =
  /^\s*(?:nggak|ngga|gak|ga|enggak|tidak|tak|kah|nda|ndak|apa tidak|atau tidak|atau nggak|apa nggak)\s*$/i

const isSuppressed = (before: string, after: string): boolean =>
  ZH_NEGATION_BEFORE.test(before) ||
  ZH_HYPOTHETICAL_BEFORE.test(before) ||
  ZH_HISTORY_BEFORE.test(before) ||
  ZH_HISTORY_AFTER.test(after) ||
  ZH_QUESTION_AFTER.test(after) ||
  ID_NEGATION_BEFORE.test(before) ||
  ID_HYPOTHETICAL_BEFORE.test(before) ||
  ID_HISTORY_BEFORE.test(before) ||
  ID_QUESTION_AFTER.test(after)

const splitClauses = (text: string): string[] =>
  text
    .split(CLAUSE_SPLITTER)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0)

const ruleHitsClause = (rule: DangerRule, clause: string): boolean => {
  for (const pattern of [...rule.zh, ...rule.id]) {
    for (const match of clause.matchAll(pattern)) {
      const index = match.index ?? 0
      const before = clause.slice(0, index)
      const after = clause.slice(index + match[0].length)
      if (!isSuppressed(before, after)) return true
    }
  }
  return false
}

// ---- 數值規則 ----
// 設計原則（不可退讓）：數值一律「抓出數字 → 解析 → 與門檻做數值比較」，絕不用正則窮舉可能的數值區間。
// 第一版把「≥38 度」寫成 (?:3[89]|4[0-2])，結果 43 度不觸發；血氧 45、血糖 1200、心跳 320 也一樣——越危險越不叫。
// 這裡只保留「語境限定」（數字必須跟在 體溫／血壓／suhu／tensi 這類詞後面）；門檻本身只能是 JS 的數值比較，且不設上界。
interface NumericRule {
  category: DangerCategory
  why: string
  // 語境關鍵字；數字要在它後面 NUMBER_WINDOW 字內出現。沒有語境時「今天 38 度好熱」「3 hr lagi」都不算。
  context: RegExp
  // 數字後面必須接的單位（可選）：「阿嬤 39」沒有「度」不算體溫，「阿嬤 39 度」才算。
  unit?: RegExp
  // 超過門檻回傳 true；second 是「180/100」這種配對的第二個數（舒張壓）。
  alarms: (value: number, second?: number) => boolean
}

// 收縮壓 ≥180 或 <90、舒張壓 ≥110。單一數字視為收縮壓。
const bloodPressureAlarms = (value: number, second?: number): boolean =>
  value >= 180 || value < 90 || (second !== undefined && second >= 110)
// 血糖 <70 或 ≥400（mg/dL，台灣通用）。帶小數且 <30 的值幾乎一定是 mmol/L 寫法（5.5），改用 <3.9 或 ≥22.2。
const bloodSugarAlarms = (value: number): boolean =>
  !Number.isInteger(value) && value < 30 ? value < 3.9 || value >= 22.2 : value < 70 || value >= 400
const heartRateAlarms = (value: number): boolean => value >= 130 || value < 40
const oxygenAlarms = (value: number): boolean => value < 90
const feverAlarms = (value: number): boolean => value >= 38

const NUMERIC_RULES: NumericRule[] = [
  {
    category: "fever",
    why: "長者 ≥38 度就要當敗血症的線索看；沒有上界，43 度比 39 度更急。",
    context: rx("(?:發燒|燒到|燒|體溫|量到|量了|量出來|量起來)"),
    alarms: feverAlarms
  },
  {
    category: "fever",
    why: "「阿嬤 39 度」這種只有主詞的寫法，要有「度」才算體溫。",
    context: rx(SUBJ_ZH),
    unit: /^\s*(?:度|°)/,
    alarms: feverAlarms
  },
  {
    category: "fever",
    why: "印尼文的體溫語境；demam 2 hari 的 2 會因為後面接 hari 被跳過。",
    context: rx(
      "\\b(?:suhu badan|suhunya|suhu|demamnya|demam|panasnya|badannya|termometernya|termometer)\\b"
    ),
    alarms: feverAlarms
  },
  {
    category: "fever",
    why: "nenek demam 39／kakek panas 40。",
    context: rx(`\\b${SUBJ_ID}\\s+(?:demam|panas)\\b`),
    alarms: feverAlarms
  },
  {
    category: "vitals",
    why: "血壓 185/100、血壓 82/50、血壓 150/115、血壓 200。",
    context: rx("血壓"),
    alarms: bloodPressureAlarms
  },
  {
    category: "vitals",
    why: "tensi 190/100、tekanan darah 80/50。td 是看護常用的縮寫。",
    context: rx("\\b(?:tekanan darahnya|tekanan darah|tensinya|tensi|td)\\b"),
    alarms: bloodPressureAlarms
  },
  {
    category: "vitals",
    why: "血糖 55、血糖 1200；血糖 5.5 是 mmol/L 寫法，不報警。",
    context: rx("血糖"),
    alarms: bloodSugarAlarms
  },
  {
    category: "vitals",
    why: "gula darahnya 48、gds 450。",
    context: rx("\\b(?:gula darahnya|gula darah|gulanya|gds)\\b"),
    alarms: bloodSugarAlarms
  },
  {
    category: "vitals",
    why: "心跳 ≥130 或 <40；心跳 320 沒有上界問題。",
    context: rx("(?:心跳|脈搏)"),
    alarms: heartRateAlarms
  },
  {
    category: "vitals",
    why: "hr 也是 hari 的縮寫，所以心跳只認 nadi／denyut／detak jantung。",
    context: rx("\\b(?:detak jantungnya|detak jantung|denyut nadi|nadinya|nadi|denyut)\\b"),
    alarms: heartRateAlarms
  },
  {
    category: "vitals",
    why: "血氧 <90；血氧 45 比 86 更急。",
    context: rx("(?:血氧|氧氣|飽和度)"),
    alarms: oxygenAlarms
  },
  {
    category: "vitals",
    why: "saturasi 85、spo2 70。",
    context: rx("\\b(?:saturasinya|saturasi|oksigen|spo2|spo 2)\\b"),
    alarms: oxygenAlarms
  }
]

// 語境關鍵字之後最多往後看這麼多字找數字；子句已經在標點切開，所以不會跨到下一句。
const NUMBER_WINDOW = 14
// 「185/100」「38,7」「1,200」都在這裡抓；千分位在 parseMeasurement 處理。
const NUMBER_TOKEN = /(\d+(?:[.,]\d+)?)(?:\s*[/／]\s*(\d+(?:[.,]\d+)?))?/g
// 時間寫法：jam 8、8點、8:30、9/19（日期配對）——不是量測值，跳過去找下一個數字。
const TIME_BEFORE = /(?:jam|pukul|tanggal|tgl|jm|pk|[:：])\s*$/i
const TIME_AFTER = /^\s*(?:點|時|分|秒|月|日|號|[:：]|pagi|siang|sore|malam|wib|am|pm)(?![a-z])/i
// 計數單位：「血壓藥 2 顆」「量了 3 次」「demam 2 hari」的數字不是量測值。「度／derajat／%」刻意不在這裡。
const COUNT_UNIT_AFTER =
  /^\s*(?:次|天|顆|錠|片|粒|包|盒|瓶|種|台|條|杯|碗|個|位|cc|ml|mg|g|kg|公斤|公升|升|l|lpm|元|塊|歲|分鐘|小時|週|星期|個月|年|樓|kali|hari|butir|tablet|kapsul|bungkus|botol|buah|liter|ribu|rb|jt|juta|tahun|bulan|minggu|menit|jam|orang|sendok|gelas|mangkok|x)(?![a-z一-鿿])/i

// 「1,200」「1.500」（小數點後剛好三位）是千分位；「38,7」「38.5」是小數。與 benchmark 4.3 的千分位定義一致。
const parseMeasurement = (raw: string): number => {
  const parts = raw.match(/^(\d+)(?:[.,](\d+))?$/)
  if (!parts) return Number.NaN
  const [, whole, fraction] = parts
  if (fraction !== undefined && fraction.length === 3) return Number(whole + fraction)
  return Number(fraction === undefined ? whole : `${whole}.${fraction}`)
}

interface Measurement {
  value: number
  second?: number
  end: number
}

// 從語境關鍵字之後找「第一個像量測值的數字」：跳過時間、日期與帶計數單位的數字，其餘的第一個就是答案。
// 只看第一個，是因為「血壓 120/80 體溫 38」沒有逗號時，血壓語境不能撈到後面的 38。
const firstMeasurement = (rest: string, unit?: RegExp): Measurement | undefined => {
  for (const match of rest.matchAll(NUMBER_TOKEN)) {
    const index = match.index ?? 0
    if (index >= NUMBER_WINDOW) return undefined
    const end = index + match[0].length
    const before = rest.slice(0, index)
    const after = rest.slice(end)
    if (TIME_BEFORE.test(before) || TIME_AFTER.test(after) || COUNT_UNIT_AFTER.test(after)) continue
    if (unit && !unit.test(after)) continue
    const value = parseMeasurement(match[1] ?? "")
    const second = match[2] === undefined ? undefined : parseMeasurement(match[2])
    if (Number.isNaN(value)) continue
    // 9/19 這種「月/日」配對不是血壓；只有兩個數都小到像日期時才跳過，180/100 不受影響。
    if (second !== undefined && value <= 12 && second <= 31) continue
    return { value, second, end }
  }
  return undefined
}

// 「不到 90」「低於 90」是比較句，不是否定，所以不在這裡；它們的數值會照常比較。
const GAP_NEGATION = new RegExp(`沒有|沒|不會|未|無|\\b(?:${NEG_ID})\\b`, "i")

const numericRuleHitsClause = (rule: NumericRule, clause: string): boolean => {
  for (const match of clause.matchAll(rule.context)) {
    const contextStart = match.index ?? 0
    const contextEnd = contextStart + match[0].length
    const measurement = firstMeasurement(clause.slice(contextEnd), rule.unit)
    if (!measurement) continue
    if (!rule.alarms(measurement.value, measurement.second)) continue
    // 抑制規則看語境關鍵字之前（「如果體溫超過 38」）與數字之後（「血壓 190 嗎」）；
    // 關鍵字與數字之間出現否定（「血壓沒有超過 180」「tensi tidak sampai 180」）也算否定。
    const before = clause.slice(0, contextStart)
    const gap = clause.slice(contextEnd, contextEnd + measurement.end)
    const after = clause.slice(contextEnd + measurement.end)
    if (GAP_NEGATION.test(gap)) continue
    if (!isSuppressed(before, after)) return true
  }
  return false
}

// 回傳命中的類別（去重、依 DANGER_CATEGORIES 的固定順序）。刻意不回傳命中的原文片段，避免有人順手把它寫進 log。
export const detectDangerSignals = (text: string): DangerCategory[] => {
  if (!text) return []
  const clauses = splitClauses(normalizeText(text))
  const hits = new Set<DangerCategory>()
  for (const rule of DANGER_RULES) {
    if (clauses.some((clause) => ruleHitsClause(rule, clause))) hits.add(rule.category)
  }
  for (const rule of NUMERIC_RULES) {
    if (clauses.some((clause) => numericRuleHitsClause(rule, clause))) hits.add(rule.category)
  }
  return DANGER_CATEGORIES.filter((category) => hits.has(category))
}

export const containsDangerSignal = (text: string): boolean => detectDangerSignals(text).length > 0

// 對外行為維持不變：只看原文決定要不要附加、不重複附加、緊急聯絡電話有設定才加一行。
// 判斷依據是原文而不是譯文，所以翻譯失敗（replyText 是固定提示語）時警訊仍會附上。
// 對齊 src/translate/formatter.ts 的 LINE 文字訊息上限；這裡刻意不 import 該檔，維持本模組零依賴以便外部展示面板共用。
const LINE_MAX_MESSAGE_LENGTH = 5000

export const appendUrgentWarningIfNeeded = (
  originalText: string,
  replyText: string,
  emergencyContact?: string
): string => {
  if (!containsDangerSignal(originalText)) return replyText
  if (replyText.includes(URGENT_WARNING)) return replyText

  const contactLine = emergencyContact ? `\n若情況緊急請撥打：${emergencyContact}` : ""
  const rawSuffix = `\n\n${URGENT_WARNING}${contactLine}`
  // 若 EMERGENCY_CONTACT 設定異常過長，優先保護緊急警語主體並維持總長不超過 LINE 5,000 字上限。
  const suffix =
    rawSuffix.length > LINE_MAX_MESSAGE_LENGTH
      ? rawSuffix.slice(0, LINE_MAX_MESSAGE_LENGTH).replace(/[\uD800-\uDBFF]$/, "")
      : rawSuffix
  // 確保緊急警語附加後仍不超過 LINE 5,000 字上限，寧可裁切前方譯文也不讓尾端警語被截斷或整則拒送。
  const maxBodyLength = Math.max(0, LINE_MAX_MESSAGE_LENGTH - suffix.length)
  const body =
    replyText.length > maxBodyLength
      ? replyText.slice(0, maxBodyLength).replace(/[\uD800-\uDBFF]$/, "")
      : replyText
  return `${body}${suffix}`
}
