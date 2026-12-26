# Alma Voice Glossary

Alma 语音输入术语库（热词）插件 —— 让 Alma 的语音输入认识你的专有名词：Magpie、Alma、herdr、百炼……

## 这是什么

Alma 的语音输入走百炼 dashscope 通道时只传了 `language`，不传热词，所以中文里夹的专有名词经常被识别成「make pie」「LMA」。这个项目在 Alma 里加一个本地插件：

- 维护一份本地术语库（词条 + 权重）；
- 插件内起一个本地转写服务，把 Alma 的 `openai-compatible` 语音通道接到它；
- 转发时把术语库作为「即时热词」（`parameters.vocabulary`）带给 `qwen-audio-3.1-asr-flash`，识别即纠偏；
- 失败时按两档回退（热词增强 → dashscope 直连），不会让语音输入直接不可用。

## 当前阶段

需求阶段（vibe 工作流：Research → PRD → 审阅 → 修订中），尚未进入技术设计与实现。

## 文档

| 文档 | 说明 |
| --- | --- |
| [docs/research-AlmaVoiceGlossary.md](docs/research-AlmaVoiceGlossary.md) | 研究结论：Alma 语音链路、百炼热词能力与限额、模型对比 |
| [docs/PRD-AlmaVoiceGlossary-MVP.md](docs/PRD-AlmaVoiceGlossary-MVP.md) | MVP 需求文档：范围、验收标准、失败状态、Handoff Context |
| [docs/review-AlmaVoiceGlossary.md](docs/review-AlmaVoiceGlossary.md) | 需求审阅报告（K3.2）：必改问题与修订建议 |

## 环境

- 平台：Windows（Alma 桌面版）
- 识别模型：`qwen-audio-3.1-asr-flash`（百炼 / DashScope，即时热词）
- 密钥：`DASHSCOPE_API_KEY`
