# Alma Voice Glossary

Alma 语音输入术语库（热词）插件 —— 让 Alma 的语音输入认识你的专有名词：Magpie、Alma、herdr、百炼……

## 这是什么

Alma 的语音输入走百炼 dashscope 通道时只传了 `language`，不传热词，所以中文里夹的专有名词经常被识别成「make pie」「LMA」。这个项目在 Alma 里加一个本地插件：

- 维护一份本地术语库（词条 + 权重）；
- 插件内起一个本地转写服务，把 Alma 的 `openai-compatible` 语音通道接到它；
- 转发时把术语库作为「即时热词」（`parameters.vocabulary`）带给 `qwen-audio-3.1-asr-flash`，识别即纠偏；
- 失败时按两档回退（热词增强 → dashscope 直连），不会让语音输入直接不可用；
- 词条可记「可能被识别成」的写法（`heard`），面板里显示，转写文本里命中就改回正词；
- 每次转写后用百炼文本模型从结果里挑候选词条，面板「候选词条」区勾选加入词库或忽略。

## 当前阶段

**v0.1.0 初版发布。** 实现完成（202 项单测）、独立审查通过、运行时验收：AC1/AC3/AC5/AC6/AC7/AC8/AC11 与 v2 的 AC12–AC15 通过，AC2/AC9/AC10/AC16/AC17 部分通过（缺 T2 音频、桩上游需带 `ALMA_VOICE_GLOSSARY_UPSTREAM` 重启 Alma、部分规则用单测覆盖）。见 [docs/acceptance-AlmaVoiceGlossary.md](docs/acceptance-AlmaVoiceGlossary.md)。

## 安装

1. `node scripts/install.mjs` —— 把 `plugin/` 复制到 `~/.config/alma/plugins/voice-glossary/`
2. `curl -fsS -X POST http://127.0.0.1:23001/api/plugins/refresh`（端口取 `ALMA_PORT`，默认 23001）
3. 在 Alma 里打开术语库面板（状态栏「未启用」→ 面板），点「启用增强」

停用：面板点「停用增强」（或在 Alma 设置里停用插件），语音设置会恢复到启用前的原值。

## 文档

| 文档 | 说明 |
| --- | --- |
| [docs/research-AlmaVoiceGlossary.md](docs/research-AlmaVoiceGlossary.md) | 研究结论：Alma 语音链路、百炼热词能力与限额、模型对比 |
| [docs/PRD-AlmaVoiceGlossary-MVP.md](docs/PRD-AlmaVoiceGlossary-MVP.md) | MVP 需求文档：范围、验收标准、失败状态、Handoff Context |
| [docs/TechDesign-AlmaVoiceGlossary-MVP.md](docs/TechDesign-AlmaVoiceGlossary-MVP.md) | MVP 技术设计：组件边界、接口约定、时序、常量与取舍记录 |
| [docs/review-AlmaVoiceGlossary.md](docs/review-AlmaVoiceGlossary.md) | 需求审阅报告（K3.2）：必改问题与修订建议 |
| [docs/final-review-AlmaVoiceGlossary.md](docs/final-review-AlmaVoiceGlossary.md) | 需求终审报告：M1–M5 修订项 |
| [docs/spike1-bun-plugin.md](docs/spike1-bun-plugin.md) | 实测 1：编译后内建模块可用性与端口释放 |
| [docs/spike2-client-timing.md](docs/spike2-client-timing.md) | 实测 2：客户端请求形态与服务端超时 |
| [docs/spike3-upstream-cost.md](docs/spike3-upstream-cost.md) | 实测 3：上游响应结构、热词规模与成本 |
| [AGENTS.md](AGENTS.md) | 实现约束、命令与安全边界；细节在 [agent_docs/](agent_docs/) |
| [docs/review-implementation-AlmaVoiceGlossary.md](docs/review-implementation-AlmaVoiceGlossary.md) | 实现独立审查与复审报告：缺陷、修复方案与回归测试 |
| [docs/acceptance-AlmaVoiceGlossary.md](docs/acceptance-AlmaVoiceGlossary.md) | 运行时验收报告：验收标准逐条结论、证据与未验证项 |
| [docs/review-v2-AlmaVoiceGlossary.md](docs/review-v2-AlmaVoiceGlossary.md) | v2 增量（易听成写法、转写后候选词推荐）独立审查报告 |
| [plugin/](plugin/) | 插件源码（12 个文件） |
| [tests/](tests/) | 单测（`node --test tests/`，202 项） |

## 环境

- 平台：Windows（Alma 桌面版 0.4.3125）
- 识别模型：`qwen-audio-3.1-asr-flash`（百炼 / DashScope，即时热词），降级 `qwen3-asr-flash`
- 候选词提取：`qwen-flash`（百炼文本模型，同一把密钥；`qwen-turbo` 在该账号下 404）
- 密钥：`DASHSCOPE_API_KEY`
