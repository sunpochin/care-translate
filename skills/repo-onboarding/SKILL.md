---
name: repo-onboarding
description: Reusable workflow for onboarding and understanding new codebases quickly and safely.
---

# Repository Onboarding Workflow (專案探索流程)

Follow these steps when entering a new workspace or repository:

1. **Read Core Docs**: Always read `README.md` first.
2. **Identify Configs**: Inspect `package.json`, `Cargo.toml`, `go.mod`, `requirements.txt`, or other dependency config files to identify the framework and runtime.
3. **Locate Commands**: Find development, build, test, and deployment commands.
4. **Identify Safety Risks**: Locate protected config files (e.g. `.env`, `.env.local`), database settings, and deployment targets.
5. **Summarize First**: Before making any code modifications, summarize your understanding of the architecture and get verification if needed.
