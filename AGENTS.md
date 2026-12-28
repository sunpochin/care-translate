<!--
檔案用途：本檔是本 repository 的 AI 協作憲法，定義所有 Agent 的工作流程、資料安全與介面規範。
所在層：repository root；所有程式碼、migration、文件與審查工作都必須以本檔為唯一規則來源。
主要關聯：CLAUDE.md、GEMINI.md 等工具轉接檔只能引用本檔，不能複製或改寫這裡的規則。
-->

# Project Rules & Constitution (核心憲法)

All AI agents must strictly follow this canonical source of truth. Do not invent or follow conflicting rules.
所有 AI Agent 必須嚴格遵守此規則。請勿自行發明或遵循相衝突之規則。

---

## 1. Tool Hierarchy (工具定位)

* **Primary Engineer (Claude Code)**: 
  - Main Surgeon (主刀醫師). Handles architecture decisions, production code changes, database migrations, security policies, and final reviews of other agents' work.
* **Secondary Assistant (Antigravity)**: 
  - Intern/Scout (實習生/探路員). Handles implementation planning, UI prototyping, browser verification, low-risk patches, and task screenshots. Important changes must be reviewed by Claude Code or the User.

---

## 2. Prime Directive (最高原則)

Every code modification, regardless of size, must execute these 4 steps:
每次修改，不論大小，都必須執行以下四個步驟：

1. **ELI5 Explanation (小朋友解說)**: 
   - Provide a extremely simple, non-technical explanation of the changes in the final chat response.
   - 在回應裡用最簡單的語言說明這個改動做了什麼，讓完全不懂技術的人也看得懂。
2. **Why-Not-What Comments (程式碼註解)**: 
   - Add concise Traditional Chinese comments in the modified code explaining "why" a change was made (not just "what" the code does). Highlight traps, non-obvious decisions, or execution orders.
   - 在修改的程式碼裡加上繁體中文註解，說明「為什麼這樣做」。特別標明有坑、非直覺決策與重要執行順序。
3. **Technical Docs (技術文件)**: 
   - Read `TECHNICAL.md` as the index first, then read only the docs under `docs/` that match the current change. Update the relevant technical docs and keep the index navigable; do not preload the entire `docs/` tree.
   - 先讀 `TECHNICAL.md` 索引，再只讀 `docs/` 中與本次修改面向相關的文件；更新對應技術文件並維持索引可導航，不要預設載入整個 `docs/`。
4. **Commit, Push & PR (自動推送與開立 PR)**: 
   - Before creating a branch for a new feature or fix, start from a clean worktree, run `git fetch origin main`（`main` 是目前唯一的遠端基線分支；`staging` 分支已在 PR #87 合併後刪除，不要嘗試切換到不存在的分支），切換到基線分支後執行 `git pull --ff-only`；只有本機基線分支與遠端一致後，才能建立新分支。這是為了讓每個任務從同一個最新的測試基線開始，及早避免日後合併衝突；不得用 force、reset 或 rebase 覆蓋既有工作。
   - Every task must use an isolated Git worktree or task branch, created from the up-to-date baseline branch (`main`). Never implement parallel tasks in the same worktree, because uncommitted files and local tooling state can leak between tasks.
   - 每個任務都必須使用獨立的 Git worktree 或分支（各自獨立的工作目錄）；平行任務不得共用同一個 worktree，避免未提交檔案與本機工具狀態互相污染。
   - Work on the new branch. Commit and push immediately after completing a single task. Do not accumulate commits.
   - 所有修正都必須在新分支進行。每做好一件事立刻 commit 且 push，不累積。
   - Commit Message Format: `type: Title\n\nDetailed why-explanation`
   - **Git Workflow Strict Rule**: If committing on a branch other than `main`, automatically and directly push the changes to the remote Git repository without waiting for user instructions. Do not push directly to the `main` branch.
   - **Auto PR Creation (自動開立 PR 省使用者時間，參考 Jia-Jian Log 憲法規範)**:
     - 功能或修正完成、驗證、提交並推送到遠端分支後，必須**立即**使用 `gh pr create` 自動開立**非 Draft（Ready for review）** 的 Pull Request（目標分支為 `main`；遠端目前沒有 `staging` 分支）。不得等待使用者額外提醒，也不得讓遠端分支推上去卻沒有 PR。
     - PR 內容須包含：變更摘要、動機原因、受影響範圍與驗證結果。若有對應 Issue 須在 PR 內文標註關聯。
     - PR 內文要關閉多個 issue 時，closing keyword 必須在每個 issue 編號前各自重複一次（例如 `Closes #123, closes #124`）。
   - **Git Workflow & Branching Strategy**:
     - **Staging 流水線與隔離原則**: 開發部署頻率不應等於第一線看護被迫更新的頻率。所有功能與修正都必須從最新基線分支建立獨立 worktree 與任務分支（`feature/*` 或 `fix/*`），實機與流程驗證在任務分支與其 preview 部署上完成；合併進 `main` 屬於正式發布，依下方 Production Release Policy 批次進行，功能完成本身不構成合併理由（遠端目前沒有 `staging` 分支；若日後重建，整合驗證再改回以 staging 為基線）。
     - **正式發布與批次管理**: 正式版 (`main` 分支) 以「完整可驗證的版本批次」（如 `v1.1.0`）為發布單位，普通改善約每 1～2 週合併至 `main`；緊急照護安全修復 (Hotfix) 可立即合併；純文案或微小 UI 調整則隨批次靜默發布。
   - **Git Author & Sandbox Config Rule**: In sandbox environments, always configure repo-local git identity (`git config --local user.email "<your-email>"` & `git config --local user.name "<your-name>"`) so GitHub/CI can match the commit author to your GitHub account. Prepend `GIT_CONFIG_GLOBAL=/dev/null` for git commands when needed (e.g. `GIT_CONFIG_GLOBAL=/dev/null git status`) to prevent `fatal: unable to access '~/.gitconfig': Operation not permitted` global config permission errors.
   - **GitHub CLI Keychain Sandbox Rule**: In Codex sandbox execution, `gh auth status` may fail because the process cannot access the macOS Keychain even when the user's normal Terminal session is authenticated. Do not conclude that the token is expired from that error alone. First check only whether `GH_TOKEN` or `GITHUB_TOKEN` is set (never print their values), then rerun the read-only `gh` command with a Keychain-capable / approved execution context and `env -u GH_TOKEN -u GITHUB_TOKEN`. Request `gh auth login` only if that check still fails; otherwise use the GitHub connector as the fallback.
   - **GitHub CLI Config Rule**: When a sandboxed non-interactive command has a token available, prepend `GH_CONFIG_DIR=/tmp` so `gh` does not try to read the user's home-directory config. For interactive or keychain-backed operations, use an approved execution context instead of weakening filesystem permissions.

### Continuation、Issue 與交接規則

- `AGENTS.md` 是 Codex、Claude 與 Gemini/Antigravity 共用的唯一規則來源；`CLAUDE.md` 與 `GEMINI.md` 只保留薄轉接說明，不複製整份憲法。
- 新功能、修正、文件、測試、付款、配額、部署或安全工作，先搜尋並沿用代表成果的 GitHub Issue；Issue 至少要寫 why、scope、非範圍、依賴、驗收、驗證、資料／隱私與發布風險。
- 若使用者明確要求延續同一個 Issue／PR 或 same branch，且目前 worktree 乾淨，視為既有工作的 continuation exception：沿用該 branch，不重建巢狀 worktree；仍要記錄 branch、HEAD 與最後驗證結果。
- Issue 用來追蹤狀態，技術設計以 repo 文件與程式碼為準；發現延伸工作時先記錄不在本次範圍，再另開 follow-up，不靜默擴大變更。

### 資料治理與付款邊界

- 新增或修改的 Git-tracked 程式碼、migration、Issue、PR、fixture、文件與 log 不得放入真實 email、電話、姓名、LINE ID、健康資料、token、金鑰或其他 operational identifier；範例一律使用假 identifier。既有私有不變量不得複製到新檔案。
- 付款、entitlement、配額與白名單是執行期狀態；migration 與文件只描述規則，不硬編特定真人的付款或權限結果。
- 付款 callback、provider adapter 與配額扣除必須保留冪等邊界；失敗、重試或重送不應重複扣款／扣量，且 log 只記 token／狀態等 metadata，不記原始照護內容。

### 驗證與審查閘門

- 只跑受影響的精確測試、typecheck 與 lint；不要用 glob 或 pipeline 掩蓋原指令 exit code。非平凡的金錢、配額、解析或安全邏輯必須留下至少一個會失敗的 focused test。
- 審查意見先驗證技術正確性、任務相關性與憲法一致性，再採用最小修正；未驗證或不同意的意見不得直接標記結案。
- 付款、secrets、個資、認證／授權、資料模型與正式發布屬高風險變更，完成後需要獨立複審；同一方向連續兩次有意義的修正仍失敗時，停止堆 patch，重新檢查 root cause 並升級推理能力。


### File Orientation Header Rule（檔案開頭用途說明）

所有 Agent 新建或修改**可寫註解的人工維護檔案**時，若檔案開頭尚未有說明，必須先補上一段簡短的繁體中文檔案導覽。這是讓家人與維護者先看懂檔案用途，而不是只能交給 LLM 猜測。

- 說明必須放在檔案第一個有效內容之前，並依該格式使用合法註解：例如 TypeScript/JavaScript 用 `//` 或 `/* */`、CSS 用 `/* */`、SQL 用 `--`、Markdown 用 `<!-- -->`。
- 至少交代三件事：**檔案用途**、**所在層或目錄角色**（例如 `src/components` 的畫面元件）、**主要關聯**（主要被誰使用／依賴哪些共享元件或資料層）。不要描述每一行，也不要把容易過期的實作細節寫成承諾。
- 適用於應用程式碼、元件、hooks、lib、測試、腳本、migration、樣式與 Markdown 文件；既有檔案只要這次被 Agent 修改且缺少導覽，就必須一併補上。
- JSON、lockfile、二進位、產生檔、第三方檔或其他無合法註解語法的格式不得硬塞假欄位；維持格式有效，並在最靠近的可註解文件或程式入口補充其用途。
- 每次 review 也要檢查本次異動檔是否符合本規則。導覽是給人快速定位的地圖，不能取代必要的「為什麼」程式碼註解。

---

## 3. Safety Boundaries & Destructive Commands (安全政策)

Never run destructive commands without explicit user approval.
未經使用者明確同意，絕對不可執行破壞性指令。

* **Forbidden Commands**: `rm -rf` (mass deletion), `git reset --hard`, `git clean -fd`, `drop table`, `truncate table`, overwriting `.env` / `.dev.vars` files.
* **Cloudflare D1 Remote Migration Approval Rule (D1 遠端 Migration 預先詢問與詳細說明規範)**:
  - 任何遠端 D1 schema 變更（`wrangler d1 execute ... --remote` 或 `wrangler d1 migrations apply ... --remote`）執行前，**必須先向使用者說明詳細變更內容**（包含 SQL 內容、新增或修改哪些資料表／欄位／額度規則、為什麼需要此變更以及潛在影響），並取得使用者**明確同意後方可執行**。嚴禁未經詢問逕自對遠端 D1 執行寫入或 schema 變更。
* **Protected Resources**: `.env*` / `.dev.vars*` files, Cloudflare/LINE/OpenAI/Gemini/NewebPay secrets, private certificates, production D1/KV.

---

## Production Release Policy (正式環境發布與 Agent 行為限制)

Production users must not be exposed to the project's development cadence.
正式使用者（如第一線看護）不得承受工程開發與測試的發布頻率。

- Feature work must be developed and validated in feature branches and/or the staging environment.
- Completing a feature does not automatically justify merging it into `main`.
- Normal UI improvements, copy changes, refactors, and non-urgent features should be batched into intentional releases.
- As a default, production releases should occur no more frequently than once every 1–2 weeks.
- `staging` is an integration and validation environment **only while that branch exists**; it currently does not (deleted after PR #87 was merged). Until it is recreated, `main` is both the baseline branch and the production release branch. Merging into `staging` is not a production release and does not require bundling unrelated changes. Merging into `main` must represent an intentional, user-facing release.
- `.github/workflows/deploy-staging.yml` 會在 push 到 `staging` 時，從 `wrangler.jsonc.example` 注入 secrets 產生 `wrangler.jsonc`，再用 `wrangler deploy --env staging` 部署到獨立的 `bahasa-tw-bot-staging` Cloudflare Worker（設定見 `wrangler.jsonc.example` 的 `env.staging`）。這個 workflow 需要 repo secret `CLOUDFLARE_API_TOKEN`、`STAGING_KV_NAMESPACE_ID`、`STAGING_D1_DATABASE_ID` 與 `STAGING_PUBLIC_APP_ORIGIN`；若尚未設定，部署 job 會直接失敗，不會悄悄跳過，Agent 看到失敗時應先確認這些 secrets 是否存在，而不是假設 staging 環境已經可用。這四個 secrets 目前**尚未設定**，只能由使用者本人新增（Agent 不得代填或把值寫進任何檔案）；正式 Worker 名稱為 `bahasa-tw-bot`，範本與 workflow 的名稱必須與 Cloudflare 上實際 Worker 一致，否則部署不會更新真正在跑的 Worker（可能另建一個未設定的 Worker，見 `TECHNICAL.md`「Worker 命名對齊」）。
- ⚠️ **staging 的資料層隔離必須由使用者在 Cloudflare 建立獨立資源。** 本機或 CI 使用的 `wrangler.jsonc` 不納入 Git 版控（已加入 `.gitignore`），只保留 `wrangler.jsonc.example` 的 `<YOUR_STAGING_D1_DATABASE_ID>`／`<YOUR_STAGING_KV_NAMESPACE_ID>` placeholder。在填寫真實 ID 之前，任何 `wrangler deploy --env staging` 都會直接失敗（fail-loud），避免把 staging 的寫入動作導去正式資料庫。LINE channel 應維持獨立（staging bot 應有自己的 `LINE_CHANNEL_SECRET`／`LINE_CHANNEL_ACCESS_TOKEN`；其 runtime identifier 不寫進 Git-tracked 文件）。
  - **⚠️ 這不會回頭處理「已經部署在 Cloudflare 上」的既有 staging Worker**：部署失敗時 Cloudflare 會繼續跑上一次成功部署的版本。換句話說，在使用者真的用獨立 ID 成功重新部署之前，應先確認既有 staging Worker 沒有綁到正式 D1／KV；操作步驟見 [`docs/ops/staging-data-isolation.md`](docs/ops/staging-data-isolation.md) 的「立即行動」段落。
  - **現況**：staging **暫時無法部署新版本**，直到使用者依 [`docs/ops/staging-data-isolation.md`](docs/ops/staging-data-isolation.md) 建立獨立的 D1／KV 並把兩個 placeholder 換成真實 `database_id`／KV `id`（agent 沒有 Cloudflare 帳號權限，這步驟必須由使用者本人執行）。
  - **在真實 ID 填入、成功重新部署，且完成該文件「步驟 5」的隔離驗證之前**，staging 仍然**不得**用來驗證 migration、額度補發 SQL 或任何會寫入 D1／KV 的資料變更；資料變更只能用 `wrangler d1 execute --local` 或另開拋棄式 D1 驗證。
  - **完成隔離驗證之後**，staging 才能作為可信的資料變更驗證環境：部署到 `--env staging`、對 staging bot 實際操作、直接查 staging 自己的 D1／KV 確認結果，不必再繞去 `--local` 或拋棄式資源。
- Immediate production releases are allowed only for:
  - medication or health-safety correctness issues;
  - data loss or data corruption risks;
  - security, privacy, authentication, or authorization issues;
  - failures that prevent caregivers from completing core tasks;
  - materially misleading information in an active care workflow.
- Before proposing or performing a merge into `main`, the agent must state:
  1. why the release is worth interrupting production users;
  2. what was tested in staging;
  3. whether D1 database migrations, payment/quota boundaries, and rollback risks are involved.
- Agents must not merge into `main`, deploy production, or recommend doing so merely because implementation is complete.
- Production deployment requires explicit user approval unless the user has specifically delegated that release.

---

## 4. Coding & Testing Workflow (開發與測試流程)

### Review Feedback Gate (審查意見處理閘門)

Before applying any code review suggestion from bots, tools, or humans, the agent must first evaluate whether the suggestion is technically correct, relevant to the current task, and aligned with this constitution.
處理任何 bot、工具或人工 code review 建議前，Agent 必須先判斷該建議是否技術上正確、與目前任務相關，且符合本憲法。

* **Only fix review feedback the agent agrees with after verification.**
  - If the agent agrees, implement the smallest safe fix, explain why, test it, then commit and push.
  - If the agent disagrees, do **not** change code just to satisfy the review. Reply with a clear reason, evidence, or ask the User / Claude Code to decide.
  - If uncertain, gather more evidence first (read source docs, inspect code paths, reproduce locally, or add a focused test) before changing code.
* **不得盲修 review。**
  - 只有在 Agent 驗證後同意該 review 時才修。
  - 若不同意，不可為了消除 review 而改程式；必須說明不同意原因、證據，或交由使用者 / Claude Code 決策。
  - 若不確定，先查證、重現或補最小測試，再決定是否修改。
* **Resolved 狀態必須代表已結案。**
  - GitHub review thread 只有在意見已確認技術上相關，且已完成最小安全修正（例如：單元測試通過、靜態代碼分析無警告、手動測試覆蓋關鍵路徑）並通過驗證，或現行程式已被證明提供等效處理時，才能標記為 `resolved`；這是為了讓 review 清單真的反映可合併狀態，而不是只把畫面整理乾淨。
  - **使用者已授權自動結案。** 只要 Agent 已完成上述判斷、修正與驗證，就可以直接把該 review thread 標記為 `resolved`，不必再次向使用者詢問；回報時仍須列出 thread、採取的修正與驗證證據。
  - 尚未驗證、仍有待辦、意見模糊，或不同意但尚未留下證據與決策紀錄的 thread，必須維持未解決；不得為了讓 PR 看起來可以 merge 而關閉。

### Codex Worktree 與驗證範圍

- 一般功能修改只執行受影響的 unit tests 與相關 E2E；完整測試套件交由 CI 執行，除非修改範圍跨越多個核心模組。
- 只更新直接受影響的文件；不要例行同步所有技術文件。
- 開始工作前確認目前已位於 Codex-managed worktree，不要另外建立巢狀 worktree。

### Scoped-change Fast Path（小範圍任務捷徑）

- 開始廣泛搜尋前先讀 [`docs/AGENT_MAP.md`](docs/AGENT_MAP.md)；它是定位索引，不取代本憲法或領域文件。
- 只有在任務明確、範圍小，且不涉及 auth／權限、D1 migration／資料模型、付款／配額、健康安全、PII、發布、依賴或跨 feature 架構時才走此捷徑。
- 先用地圖定位 entry point、資料轉接層與最近的測試；以最多五個針對性搜尋／讀檔作為開始編輯的目標。必要的安全檢查、既有 worktree 確認與使用者要求不計入上限。
- 不做 branch／worktree 清理、repo-wide audit、無關文件考古或順手 refactor；找到相關檔案後直接做最小修改。
- 先跑受影響的 unit／E2E 與必要的 typecheck；只有風險矩陣要求、針對測試不存在／失敗，或使用者要求時才擴大驗證。
- Optional skill 只有在其能力與任務相關時才載入；使用者明確指定或系統要求的 skill 仍優先適用。
- 同一 thread／PR 的後續修改若已有對應且乾淨的 worktree，沿用原 branch 與 context，不重建 branch／worktree；新的獨立任務仍遵守上方 Git 基線規則。

---

1. Claude Code reads `AGENTS.md` and implements the primary feature/fix.
2. Antigravity can be called to draft plans, prototype UI, and perform browser-based verification.
3. Verify the narrowest relevant unit／E2E plus lint／typecheck; broaden checks according to the scoped fast path and risk boundary.
4. Inspect `git diff` carefully before preparing the commit.
5. Create a clean commit on a feature branch, and push immediately.
6. Automatically create a non-draft Pull Request using `gh pr create` (自動開立非 Draft PR).

### Code Review Graph（CRG）使用規則

- 每次 PR review 先呼叫 `get_minimal_context_tool`，並明確傳入目前這個 repository 的根目錄作為 `repo_root`；不可指向任何父 workspace，同時傳入 PR 的 `<PR_BASE>` 與 `<PR_HEAD>`。只有在需要依賴追蹤、影響分析或大型／跨檔審查時，才接著呼叫 `detect_changes_tool`。
- 初次查詢採最小資訊；呼叫 `detect_changes_tool` 時使用 `detail_level="minimal"`、`include_source=false`。工作樹、PR base/head 或比較檔案清單改變後，使用同一組 base/head 重新取得增量結果。
- 將 CRG 回傳的 `changed_files` 與 `git diff --name-only <PR_BASE>...<PR_HEAD>` 核對；PR review 不得以當前工作樹的 `HEAD` 代替明確的 PR head，避免 checkout 在 main 或其他分支時誤審。
- 若 CRG 未設定、不可用、索引失敗、回傳檔案不一致，或 metadata 顯示索引不是目前 PR head（例如 `head_matches_build=false`），必須明確回報；結果只能作參考，並改用 `rg`、`git diff`、LSP 與直接讀檔，不得自行安裝 server，也不得因此阻塞工作。
- **CRG 只用於探索與排序**，不能把 risk score、test gap 或建議直接當成缺陷結論；最終仍須由 typecheck／build、lint、相關測試與人工 diff review 驗證。進度回報必須列出實際呼叫的 CRG tool 與使用的 `repo_root`，不得只聲稱已使用。

---

## 5. Task Completion Report (任務完成回報規範)

When finishing implementation or git-related work, the final response must end with a structured summary:

### Done
- Bulleted list of key changes made.

### Validation
- Tests/linters/typechecks executed and their pass/fail results (e.g. `npm test ✅`).

### Git
- **Branch**: `<branch-name>`
- **Commit**: `<short-sha>` (if a commit was created)
- **PR**: Query via `gh pr view --json url --jq '.url'`
  - Pull Request URL: `https://github.com/<owner>/<repo>/pull/<number>`

