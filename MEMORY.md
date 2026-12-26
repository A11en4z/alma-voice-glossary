# Memory

Update this after major decisions, completed phases, or bugs that future agents need to know about. Keep it short. This shared project handoff is separate from a coding tool's private automatic memory.

## Current State

- Current task: Alma 语音术语库插件。需求、技术设计与三条实测已完成，实现尚未开始。
- Current phase: Foundation
- Next step: 进入 `vibe-build`，在 `~/.config/alma/plugins/voice-glossary/` 实现插件源码。
- Blocked by: 无。桌面客户端 5 项与上游 2 项待实测可与实现并行。

## Decisions

- 2026-12-26 热词走本地术语库加即时热词，不同步预编译词表，因为改动即时生效且不占每账号 50 张词表的配额。
- 2026-12-26 中间层定为插件内本地转写服务，固定 `127.0.0.1:23901`，因为设置里存着 `baseUrl`。
- 2026-12-26 链路分两档，增强主链路加 `qwen3-asr-flash` 直连降级一次，降级不是省钱路径。
- 2026-12-26 状态栏只显示四种固定文本，原因进 tooltip 与日志，便于验收直接断言。

## AI / Tooling Decisions

- 2026-12-26 识别模型定为百炼 `qwen-audio-3.1-asr-flash`（主链路）与 `qwen3-asr-flash`（降级）。
- 2026-12-26 测试接缝只认环境变量 `ALMA_VOICE_GLOSSARY_UPSTREAM`，不进清单、插件设置与面板。
- 2026-12-26 不使用任何 OpenAI/GPT/Codex 相关服务与工具。

## Known Issues

- 桌面客户端 5 项待实测：`PUT /api/settings` 后的生效延迟、是否强制 `apiKey` 非空、单次转写超时、真实录音格式与请求头、正常退出是否调 `dispose`。
- 上游对 base64 音频的体积上限未测；上游 token 在 500 条热词后封顶的机制未确认。
- 未启用时不监听端口，`/healthz` 只在启用后可用。

## Completed

- [x] Initial scaffold（vibeworkflow 0.4.0 生成 `AGENTS.md`、`agent_docs/` 与工具配置）
- [x] 研究文档与 PRD
- [x] 技术设计
- [x] 实测 1/2/3 与回填
- [ ] 术语库与词条校验
- [ ] 本地转写服务、启用停用与面板
- [ ] 验收标准 1～11
