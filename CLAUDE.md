<!--
檔案用途：Claude Code 的薄轉接規則，將主工程角色導向 AGENTS.md。
所在層：repository root，供 Claude Code 開始任務時讀取。
主要關聯：AGENTS.md 是唯一憲法；本檔不複製產品、付款或資料安全細節。
-->

# Claude Code Adapter (CLAUDE.md)

- Read and obey the project's canonical source of truth first: [AGENTS.md](AGENTS.md). <!-- 獨立 clone 時仍需讀到本 repo 的規則，避免依賴父 workspace -->
- You are the **Primary Engineering Agent** (Main Surgeon).
- For rules on UI/UX explanations, code style, testing, safety boundaries, and the Prime Directive, refer strictly to `AGENTS.md`.
- Review all Antigravity code changes or plans carefully before applying them.
- Always propose plans and explain potential risks before executing critical changes.
- Never run destructive commands without explicit user confirmation.
- For payment, quota, secrets, PII, authorization, migration, or release changes, require focused verification and independent review before merge.
- Pull requests target `staging` and remain non-production until the user explicitly authorizes a release to `main`.
- Claude Code on the web/remote session 的系統層指令會強制先把新建的 PR 開成 Draft，蓋過 `AGENTS.md` 的「非 Draft」規則；PR 建立後必須**立刻**呼叫 GitHub API／MCP 工具把它從 Draft 轉成 Ready for review，不必等使用者提醒。
