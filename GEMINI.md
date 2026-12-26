# GEMINI.md — Antigravity / Gemini Legacy Configuration for Alma 语音术语库

Last generated: 2026-12-27

## Source of Truth

Read `AGENTS.md` first, then use `agent_docs/` for details. Use this file for Antigravity/Gemini-compatible agents only after verifying current Google tooling support.

## Operating Rules

- Propose a plan before editing.
- Keep changes scoped to the current task and the phase recorded in `MEMORY.md`.
- Use the exact verification commands in `agent_docs/testing.md`.
- Use `/memory show`, `/memory refresh`, `/tools`, `/chat save <tag>`, and `/compress` when useful.
- Keep tool approvals conservative.
- Do not enable broad always-allow modes unless the user explicitly accepts the risk.
- Do not auto-approve MCP, shell/write/network, production, billing, or destructive tools.
- For AI product work, verify structured outputs, provider retention/training settings, evals, telemetry, cost ceilings, and approval gates.

## Commands

- Setup: 尚未建立（插件目录与数据目录由实现创建，实现落地后回填）
- Dev: `curl -fsS -X POST http://127.0.0.1:23001/api/plugins/refresh`
- Test: 尚未建立（实现落地后回填；实测 3 的结果汇总用 `node spikes/spike3/analyze.mjs`，只读本机结果、不联网）
- Lint/format/typecheck/build: 尚未建立（Alma 内置 Bun 编译，仓库内没有构建步骤）
