---
name: caregiver-translator-rules
description: Product rules for the LINE Gemini Care Translator. Use when changing translation behavior, common phrase caching, Gemini cost controls, LINE reply formatting, audio/photo translation, or related tests/docs.
---

# Caregiver Translator Product Rules

Before modifying translation behavior, read `AGENTS.md` as the canonical source of truth.

## Local Common Phrase Markers

- Exact-match local phrase cache replies must visibly mark that they came from the local table, because this private deployment uses the marker to confirm fixed phrases avoided Gemini API calls.
- Use the output language for the marker:
  - Indonesian output: append ` (Lokal)`
  - Traditional Chinese output: append ` (本地)`
- Do not remove these markers as debug noise.
- Tests for `translateCommonPhrase`, text webhook replies, and audio translation paths that use local common phrases must assert the marker.

## Translation Guardrails

- Keep local phrase matching exact after normalization; do not add fuzzy matching unless the user explicitly accepts the meaning-change risk.
- Never cache arbitrary Gemini outputs or user messages, because they may contain private care or medical details.
- Preserve Taiwan Traditional Chinese for Chinese output.
