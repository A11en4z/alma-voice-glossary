# AGENTS.md — Alma 语音术语库

## Project

- **What this is:** 让 Alma 语音输入按用户维护的本地术语库正确转写中文专有名词
- **Who it is for:** Alma 桌面版的中文重度语音输入用户

## Commands

- `node scripts/install.mjs` — 把 `plugin/` 下的文件复制到 `~/.config/alma/plugins/voice-glossary/`（已存在则覆盖），并打印 refresh 命令。仓库的 `plugin/` 是唯一事实来源，改完源码要重新跑它再 refresh。
- `node --test tests/` — 跑全部单测（10 个测试文件 208 项，含 v2 的 `tests/heard-fix.test.ts`、`tests/candidates.test.ts`、`tests/suggest.test.ts`）。Node 24 的类型擦除直接导入 `plugin/` 里的模块，不依赖 Alma、不联网、不计费、不占用 23901、不写 `~/.config/alma/voice-glossary`。单个文件用 `node --test tests/glossary.test.ts`；`tests/index.js` 只是让目录参数在 Node 24 上能跑（Node 24 把 `--test` 的位置参数当 glob）。`tests/main.test.ts` 用假 context 加回环假 `/api/settings` 服务与上游桩覆盖 `main.ts` 的编排层（含启动期 API 未就绪的重试与后台复查、v2 的候选提取与面板候选区）。
- `curl -fsS -X POST http://127.0.0.1:23001/api/plugins/refresh` — 改完插件源码后让 Alma 重新编译并激活插件。插件由 Alma 内置 Bun 编译到 `%APPDATA%\alma\plugin-cache`，改源码不会自动生效；端口取 `ALMA_PORT`，默认 23001。
- `curl -fsS http://127.0.0.1:23001/api/plugins/voice-glossary` — 查插件状态，`status` 应为 `enabled`、`enabled` 为 true 且没有 `error` 字段；`settings` 里是插件私有设置（`featureEnabled`、快照、本地 token）。
- `curl -fsS -X POST http://127.0.0.1:23001/api/plugins/execute-command -H 'Content-Type: application/json' -d '{"commandId":"voice-glossary.enable","args":[]}'` — 启用命令，会调一次百炼做连通校验（付费约 0.0003 美元）；把 `commandId` 换成 `voice-glossary.disable`、`voice-glossary.openPanel`、`voice-glossary.import`、`voice-glossary.export` 分别是停用、打开面板、导入、导出。
- `curl -fsS http://127.0.0.1:23001/api/plugins/ui-host` — 看状态栏项文案（`未启用` / `术语库增强` / `直连降级（无热词）` / `错误：…`）。
- `curl -fsS http://127.0.0.1:23901/healthz` — 本地转写服务自检，只在启用后监听，不校验 Bearer。
- Typecheck / lint / build — 没有单独脚本：TS 由 Alma 内置 Bun 在加载插件时编译校验（`bun build --target node --format esm`），单测靠 Node 24 的类型擦除，仓库里没有 tsc / eslint / prettier 配置。
- `node spikes/spike3/analyze.mjs`、`node spikes/spike3/cost.mjs` — 汇总实测 3 的逐次记录、分组统计与成本。两者只读本机 `%TEMP%\vg-spike3\` 下的 `results.jsonl` 与 `raw/`，不联网、不计费，目录不存在时直接报错。
- `node spikes/spike3/vocab.mjs` — 重新生成 `vocab-50.json`、`vocab-200.json`、`vocab-500.json`、`vocab-2000.json`。本地操作，不计费。
- `node spikes/spike3/probe.mjs <plan>` — 向百炼发真实识别请求，按 token 计费，单轮累计上限 25 次。plan 取 `probe`、`matrix0`、`matrix50`、`matrix200`、`matrix500`、`super200`、`nohints200`、`bad`、`bad2`、`bad3`、`bad4`、`bad4b`、`bad5`、`tail`、`fallback`、`big2000`。跑之前先取得老板同意。

## Read first — when relevant

- Product scope or acceptance criteria: `docs/PRD-AlmaVoiceGlossary-MVP.md`.
- Architecture or integration choices: `docs/TechDesign-AlmaVoiceGlossary-MVP.md`.
- Non-obvious product constraints: `agent_docs/project_brief.md`.
- Stack-specific setup: `agent_docs/tech_stack.md`.
- Choosing or troubleshooting checks: `agent_docs/testing.md`.

Read only the documents needed for the task. Current progress belongs in `MEMORY.md`.

## Gotchas

- 不修改 Alma 服务端源码（`D:\Alma\alma-server`）。插件只能用 Alma 插件机制与回环 `PUT /api/settings` 改全局语音设置。
- 插件源码里不能出现 `__filename` 与 `__dirname`，出现后 Alma 会生成包装文件。数据与插件路径用 `node:os` 的 `homedir()` 拼常量。
- 插件进程里 `globalThis.Bun` 是 `undefined`，HTTP 服务只能用 `node:http`；编译产物里 `node:*` 保持外部 import。
- 测试上游 `ALMA_VOICE_GLOSSARY_UPSTREAM` 只认 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`，**不能带路径**。带 `/upstream` 之类路径会被忽略并 warn，插件随即去打真实百炼端点——写桩或测试夹具时 URL 只能给裸 origin，且要用 `resolveUpstreamEndpoint(env).label === "stub"` 兜底断言。覆盖生效时插件自己把两条链路的标准路径接到裸 origin 后面（识别 `…/aigc/multimodal-generation/generation`、候选提取 `…/aigc/text-generation/generation`），桩按请求路径与请求体的 `model` 字段区分。
- 设置快照跨 `dispose` 保留：`dispose` 只恢复全局设置、不清空快照（插件刷新后 `activate` 会重新对齐，用户停用插件后重新启用时停用命令还得靠它恢复原设置）；只有停用命令成功恢复、或确认全局设置没指向本插件时才清空。
- 本地服务必须在 30 秒内写出响应头，并监听响应连接的 `close` 中止在途上游请求。Alma 对 `openai-compatible` 有 30 秒响应头超时加 3 次重试，超时会触发重发，上游重复调用、成本翻倍。
- 本地服务失败时一律返回非 2xx。返回 200 但 `text` 不是字符串时，Alma 会静默当成空转写。
- `PUT /api/settings` 是递归深合并，只能覆盖键、不能删键，`null` 也会覆盖。恢复快照必须同时写回 `whisper` 子树与 `speechProviders['openai-compatible']`，只清 `baseUrl` 会让语音输入直接报 400；停用后残留的 `openai-compatible: null` 等同未配置。
- 启用流程必须写 `speechProviders['openai-compatible'].apiKey`（本地随机 token）。`apiKey` 为空时 Alma 仍发请求但不带 `Authorization`，本地 Bearer 校验会让语音直接报错。
- 词条校验是唯一防线。上游只校验 `vocabulary` 的类型，超长词条、权重 100 与 0、2001 个词条都返回 200。
- 主链路 HTTP 400 一律降级一次。热词型 400 的响应体只有 `CLIENT_ERROR`，按摘要里的热词特征词判定会漏判。
- 术语库每次转写请求前同步读盘、不缓存。写盘走「读最新 → 校验合并 → 写临时文件 → `fsync` → 原子改名」，并原样带回词条上的未知字段，外部编辑器加的内容不会被抹掉。
- 关闭顺序固定为 `server.close()` → `closeIdleConnections()` → 等在途最多 2000 毫秒 → `closeAllConnections()`。`closeAllConnections()` 提前调用会立刻打断在途请求。`dispose` 里先恢复设置再关端口，顺序不能调换。
- 状态栏只显示四种固定文本之一：`术语库增强`、`直连降级（无热词）`、`未启用`、`错误：<原因>`。降级态不附原因，原因只进 tooltip 与日志。
- 测试接缝只有环境变量 `ALMA_VOICE_GLOSSARY_UPSTREAM`，值必须匹配 `^http://(127\.0\.0\.1|localhost):\d+$`，不匹配时忽略并 `logger.warn`。它不进清单、插件设置与面板，必须在 Alma 启动前设好。
- 不使用任何 OpenAI/GPT/Codex 相关服务与工具，插件内不调本地 whisper。
- `heard` 不进 `vocabulary`、不占 2000 与 50 的额度，它只用于面板展示与返回文本的精确替换。替换只对启用词条生效，只做精确匹配（中文子串、ASCII 整词边界且大小写不敏感）；写法与任一词条术语相同、或被两个术语同时声明时不替换（歧义判断含停用词条的声明；被剔除的规则数写进转写日志的 `heardSkipped`）。
- 候选词只推荐、不自动写词库，加入必须由用户在面板勾选。`candidates.json` 只存 name、note、heard、计数与时间，不存转写原文。面板只显示出现 3 次以上（`CANDIDATE_MIN_COUNT`）或 `heard` 非空的候选，没到门槛的候选留在文件里累加次数、不显示也不提供清理入口。
- 候选提取只提冷门、容易识别错的专有名词。`name` 必须是这段文本里出现的写法（词库术语的错写除外），`heard` 必须是文本里出现的错写且不含 `name` 本身，词库里没有的词不带 `heard`。本机旧的 `candidates.json` 按旧口径攒的条目不作数，改版时删掉一次。
- 候选提取在响应写出之后异步执行，同一时刻只跑一次，失败只写一行 `event=suggest` 日志，不改状态栏、不弹通知。
- 测试桩要同时处理识别端点与文本生成端点两条路径，按请求路径与请求体的 `model` 字段区分。

## Protected areas

Keep secrets, credentials, private logs, and production data out of commits and
unapproved transmissions. Preserve unrelated working-tree changes.

Within the requested scope, continue through local implementation, affected
checks, and fixes without repeated approval. Changing auth, billing,
infrastructure, or migration source is distinct from applying it to a live
system. Before an external send, deployment, charge, production migration,
destructive data operation, or access change, confirm that the action and target
are covered by the user's authorization. Ask only for missing authorization or a
consequential decision; a multi-file edit alone is not an approval boundary.

本项目的具体边界：

- 本地操作：改插件源码、读术语库、起本地服务、打回环桩上游、跑 `vocab.mjs` 与 `analyze.mjs`、`cost.mjs`。
- 外部付费：百炼识别端点与百炼文本生成端点按 token 计费。真实音频的端到端转写、`probe.mjs` 与真实文本模型调用都要先取得老板同意；桩上游下不产生费用。
- 百炼密钥只存在于内存与请求头，读取顺序是环境变量 `DASHSCOPE_API_KEY` 优先、其次 `speechProviders.dashscope.apiKey`。密钥不写进术语库、日志、错误响应、面板消息与源码。
- 错误摘要写日志与返回响应前统一脱敏：把 `sk-[A-Za-z0-9_-]{8,}` 与 `Bearer\s+\S+` 换成 `<redacted>`，再截断到 200 字符。
- 术语库、候选与日志只落在本机 `~/.config/alma/voice-glossary/`，音频只发往百炼识别接口，转写文本只发往百炼文本生成接口，都不发往第三方对象存储。转写文本不落盘，候选文件只存候选字段。
- 插件不改 `whisper.sttModel`，也不覆盖用户启用后手动改成的其他通道；恢复只在当前全局设置仍指向本插件写入的值时执行。
- 可丢弃的测试夹具：`spikes/spike3/vocab-*.json`（`node spikes/spike3/vocab.mjs` 可重新生成）与 `%TEMP%\vg-spike3\` 下的 `results.jsonl`、`raw/`。

## AI features

- **Model can see:** 用户口述音频、multipart 的 `language` 字段、启用词条的术语与权重；候选推荐开启时还有本次转写文本与启用词条的术语名（含说明）。
- **Never send:** 百炼密钥以外的任何凭据、本地 token、设置快照、元数据日志、词条之外的本机文件；转写文本不落盘、不进日志、不进错误响应与通知。
- **AI can do:** 外部网络调用，范围是百炼识别端点与百炼文本生成端点（同账号、同密钥、同 `region=cn`）。候选提取默认用 `qwen-flash`（`qwen-turbo` 在该账号返回 404 `Model not exist`，`qwen-plus` 亦可用）。
- **Needs approval:** 真实音频的付费转写与 `probe.mjs`（实测 3 一轮 25 次约 0.0033 美元）；真实文本模型调用（确认模型可用性与单价）；切换全局语音设置的启用与停用命令由用户执行。
- **How to verify behavior:** 回环桩上游加固定测试音频 `spikes/spike3/T1.wav`，候选提取用桩文本模型，判据见 `docs/PRD-AlmaVoiceGlossary-MVP.md` 的验收标准（AC1–AC11 与 v2 的 AC12–AC17）。
- **Fallback:** 主链路遇到网络错误、超时、5xx 或 400 时降级到 `qwen3-asr-flash` 一次；降级也失败时本地服务返回非 2xx，语音输入报错，不返回空文本。候选提取失败、超时或开关关闭都不影响转写返回与状态栏四态。

## Done means

Complete the requested behavior, run checks appropriate to the changed area,
and fix failures caused by the change. For runtime work, exercise the relevant
user journey when the environment permits it. Reuse still-valid results; repeat
checks when code changes or new evidence justifies it.

Report **Changed**, **Checked** (actual evidence), **Not checked**, **Next
decision**, and **Recovery** (rollback notes, or none recorded). If completion is blocked, identify the concrete blocker and remaining
work rather than presenting an unchecked implementation as finished.

---

**When this file gets long, that is the signal to split it.** Move task-specific
procedures (deploy steps, release checklists, API references) into
`.agents/skills/<name>/SKILL.md` (`.claude/skills/` for Claude Code), where only the one-line description stays in
context and the body loads when it is actually needed. Move
directory-specific conventions into `<subdir>/AGENTS.md` (or the selected
client's supported equivalent), scoped to work in that directory. Keep universal constraints and safety prohibitions
here — never move a "never do X" rule somewhere it might not be loaded.
