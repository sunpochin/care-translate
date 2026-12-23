---
name: prime-directive
description: Enforce the Prime Directive (最高原則) and the Single Source of Truth + Thin Adapters strategy for all workspace AI agents.
---

# Prime Directive & Rule Adapters (最高原則與規則轉接器)

Whenever you (the AI agent) perform any code modifications, rule definitions, or skill updates, you MUST strictly adhere to the project constitution.

## 1. The Prime Directive (最高原則)

1. **ELI5 Explanation (小朋友解說)**:
   - Provide a simplified, non-technical explanation of the changes in the final chat response. It must be understandable by a non-developer.
   - 在回應裡用最簡單的語言說明這個改動做了什麼。
2. **Why-Not-What Comments (程式碼註解)**:
   - Comment the code in Traditional Chinese to explain the reasoning and context (explain "why", not just "what").
   - 在修改的程式碼裡加上繁體中文註解，說明「為什麼這樣做」。
3. **Technical Docs (技術文件)**:
   - Update `TECHNICAL.md` for any architecture-level or feature-level changes.
4. **Commit & Push (自動推送)**:
   - Work on a new branch. Commit and push immediately after completing each task.
   - **Git Workflow Strict Rule**: If committing on a branch other than `main`, automatically and directly push the changes to the remote Git repository without waiting for user instructions. Do not push directly to `main`.

---

## 2. Rule Architecture: Single Source of Truth + Thin Adapters

To prevent rule drift across multiple AI tools, follow this adapter pattern:

1. **Source of Truth**: `AGENTS.md` is the canonical rulebook. Keep it brief (80-150 lines).
2. **Thin Adapters**:
   - `CLAUDE.md`, `GEMINI.md`, `.cursor/rules/project.mdc`, and `.github/copilot-instructions.md` must remain short (20-40 lines).
   - They must ONLY point to `AGENTS.md` and contain minimal agent-specific instructions.
   - DO NOT copy the core constitution into these adapters.
3. **Skills**:
   - Put reusable, platform-agnostic workflows under `skills/` (e.g. `eli5-teacher`, `repo-onboarding`, `caregiver-translator-rules`).
   - Do not create tool-specific setup files like `MANUS.md` or `DEVIN.md`. Use `docs/ai/` for portable documentation instead.
