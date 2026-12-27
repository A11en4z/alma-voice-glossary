# Memory

Update this after major decisions, completed phases, or bugs that future agents need to know about. Keep it short. This shared project handoff is separate from a coding tool's private automatic memory.

## Current State

- Current task: Alma 语音术语库插件。需求、技术设计、三条实测与实现都已完成；`plugin/`（9 个文件）、`scripts/install.mjs`、`tests/` 已落库，单测 `node --test tests/` 77 项全绿。
- Current phase: Implementation complete，待独立审查与验收（AC 1～11）。
- Next step: 独立审查与验收。本机冒烟已跑通「安装 → refresh → 启用 → T1 真实转写一次 5/5 命中 → 停用恢复」，结束状态是插件已安装（`~/.config/alma/plugins/voice-glossary/`，Alma 里 enabled）但 `featureEnabled=false`、`whisper.provider=dashscope`、`openai-compatible=null`、23901 不监听。AC1 的停用后基线复测、AC2/3/4/6/8/9/10/11 与桌面端面板人工核对仍待验收。
- Blocked by: 无。桌面客户端 5 项与上游 2 项待实测。

## Decisions

- 2026-12-26 热词走本地术语库加即时热词，不同步预编译词表，因为改动即时生效且不占每账号 50 张词表的配额。
- 2026-12-26 中间层定为插件内本地转写服务，固定 `127.0.0.1:23901`，因为设置里存着 `baseUrl`。
- 2026-12-26 链路分两档，增强主链路加 `qwen3-asr-flash` 直连降级一次，降级不是省钱路径。
- 2026-12-26 状态栏只显示四种固定文本，原因进 tooltip 与日志，便于验收直接断言。
- 2026-12-27 持久化用 `context.settings`（`featureEnabled`、设置快照、本地 token 都存插件私有设置），manifest 保留 `settings:write` 权限，未改用 `storage.local`。
- 2026-12-27 启用前置的静音 1 秒 WAV 连通校验实测返回 HTTP 400 `ASR_RESPONSE_HAVE_NO_WORDS`，按设计「其他 4xx 视为连通通过」判为通过，只有 401/403 判密钥无效。
- 2026-12-27 日志里的 `hotwords` / `superHotwords` 记本次请求按术语库生成并注入主链路的数量；降级成功后 `tier=fallback`、`degraded=true`，降级请求体本身不带 `vocabulary`。
- 2026-12-27 `server.ts` 的 `createTranscriptionServer` 接受可选的 `port` / `host`，只给单测用（默认仍是 `127.0.0.1:23901`），这样流水线测试不用占用 23901 也不依赖 Alma。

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
- [x] 术语库与词条校验
- [x] 本地转写服务、启用停用与面板
- [x] 实现落地与冒烟：`plugin/` 9 个文件、`scripts/install.mjs`、`tests/` 6 个测试文件共 77 项；本机跑通安装 → refresh → 启用 → T1 真实转写一次（5/5 命中，`qwen-audio-3.1-asr-flash`，`tier=enhanced`，`audioMs=9075`）→ 停用恢复
- [ ] 验收标准 1～11（实现已落地；本机已冒烟 AC1 的单次增强转写与 AC5、AC7 的 settings/healthz 部分，AC1 的停用后复测、AC2/3/4/6/8/9/10/11 与面板人工核对待独立审查与验收）
