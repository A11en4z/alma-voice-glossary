# Tech Stack

Last verified: 2026-12

## Stack

| Area | Choice | Notes |
|------|--------|-------|
| Frontend | 插件面板 HTML（Alma createPanel，无框架） | 面板只做基础列表与增删改，不引入框架与构建步骤 |
| Backend | Alma 插件（TypeScript，Alma 内置 Bun 编译到 node 目标）加 node:http 本地转写服务 | 插件在 Alma 服务端进程内执行，`node:*` 保持外部 import，进程里没有 `Bun` 全局对象 |
| Database | 本机 JSON 文件（术语库与日志） | 数据目录 `~/.config/alma/voice-glossary/`，放在插件目录之外，插件升级不覆盖词条 |
| Auth | 无用户鉴权 | 本地服务用 `Authorization: Bearer <本地随机 token>` 做回环防护；Alma 自身 `/api/settings` 走回环、无独立鉴权 |
| Styling | 原生 HTML/CSS | 面板由 `createPanel` 的 `html` 载入，技术设计没有引入样式库 |
| Deployment | 本机 Alma 插件目录 ~/.config/alma/plugins/voice-glossary | 没有独立构建与发布步骤，改源码后用插件刷新接口重新编译激活 |

## Commands

- Setup: `node scripts/install.mjs`（把 `plugin/` 复制到 `~/.config/alma/plugins/voice-glossary/`，随后 `POST /api/plugins/refresh`；数据目录 `~/.config/alma/voice-glossary/` 由插件首次写入时创建）
- Dev: `curl -fsS -X POST http://127.0.0.1:23001/api/plugins/refresh`
- Test: `node --test tests/`（Node 24 类型擦除直接跑 `.ts`；单个文件 `node --test tests/glossary.test.ts`）
- Typecheck: 无单独脚本，TS 由 Alma 内置 Bun 编译校验（`bun build --target node --format esm`）
- Lint/format: 无单独脚本，仓库没有 eslint / prettier 配置
- Build: 无（Alma 内置 Bun 编译，仓库内没有构建步骤）
- Browser/device check: 在 Alma 桌面端打开术语库面板人工核对；面板不能脱离桌面端单独预览

## AI Runtime

- Provider/runtime: 阿里云百炼（DashScope），固定 `region=cn`。识别端点 `https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`（主链路 `qwen-audio-3.1-asr-flash`，降级链路 `qwen3-asr-flash`）；候选提取端点 `https://dashscope.aliyuncs.com/api/v1/services/aigc/text-generation/generation`（默认 `qwen-flash`）。**2026-12-27 实测**：`qwen-turbo` 在该账号返回 HTTP 404 `InvalidParameter / Model not exist`；同端点 `qwen-plus`（1.45 s）与 `qwen-flash`（0.70 s）可用，`parameters.result_format: "message"` 被接受，返回 `output.choices[0].message.content` 为**字符串**、`usage` 为 `{input_tokens, output_tokens, total_tokens, prompt_tokens_details}`。老板已确认改用 `qwen-flash`，`constants.ts` 的 `SUGGEST_MODEL` 已改；再换模型只改这一行。
- Model can see:
  - Public: 无
  - User-owned: 用户口述音频、multipart 的 `language`、启用词条的术语与权重；候选推荐开启时还有本次转写文本与启用词条的术语名（含说明）
  - Never send: 百炼密钥以外的凭据、本地 token、设置快照、元数据日志、词条之外的本机文件；转写文本不落盘、不进日志
- Tools/actions: 外部网络调用，范围是百炼识别端点与百炼文本生成端点；插件不注册 AI 工具。
- Approval gates: 真实音频的付费转写、`spikes/spike3/probe.mjs`（单轮上限 25 次，实测 3 一轮约 0.0033 美元）与真实文本模型调用；回环桩上游不产生费用。
- Retention/training setting to verify: 上游对音频、热词与转写文本的留存策略未核实，代码与文档都不声称其内容。
- Fallback: 主链路网络错误、超时、5xx 或 400 时降级到 `qwen3-asr-flash` 一次；降级也失败返回非 2xx，语音输入报错，不返回空文本。候选提取失败、超时或开关关闭都不影响转写返回与状态栏四态。

## Important Patterns

- Data fetching: 每次转写请求前 `readFileSync` 同步读术语库，不缓存；全局设置走回环 `GET`/`PUT /api/settings`。
- State management: 进程内状态是状态栏四态、并发计数信号量（在途 2、队列 4）与写盘串行队列；持久化分三处，术语库文件、插件私有设置 `context.settings`、Alma 全局设置。
- Forms/validation: 面板与导入在边界做词条校验（术语长度、权重 1～5、判重、截断），违规拒绝或跳过并计数。
- Error handling: 失败一律非 2xx；错误摘要脱敏后截断 200 字符；状态栏只显示固定四态。
- Logging/monitoring: 一行一个 JSON 的元数据日志，不记音频字节、转写文本、词条内容、请求头与上游完整响应体。
