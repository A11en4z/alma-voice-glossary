# Memory

Update this after major decisions, completed phases, or bugs that future agents need to know about. Keep it short. This shared project handoff is separate from a coding tool's private automatic memory.

## Current State

- Current task: Alma 语音术语库插件。实现、独立审查两轮与运行时验收都已完成；`plugin/`（9 个文件）、`scripts/install.mjs`、`tests/`（7 个测试文件）已落库，单测 `node --test tests/` 125 项全绿（含启动期 API 就绪竞态的 6 项回归）。插件已安装（`~/.config/alma/plugins/voice-glossary/`，Alma 里 enabled）、`featureEnabled=false`。
- Current phase: MVP 实现完成（125 项单测）、独立审查两轮通过、运行时验收：AC1/AC3/AC5/AC6/AC8/AC11 通过，AC2/AC9/AC10 部分通过，AC4 未验证（需重启 Alma 带 `ALMA_VOICE_GLOSSARY_UPSTREAM`），AC7 已在真机重启中复验通过。验收报告是 `docs/acceptance-AlmaVoiceGlossary.md`。v2 增量（易听成写法与转写后候选词推荐）的需求与设计已写完，只改文档，没有改代码、没有提交。
- Next step: 等老板确认候选推荐与易听成写法纠正的默认开关、文本模型 `qwen-turbo` 是否可用与单价，然后进 v2 实现；MVP 剩下的桌面端人工项（AC4 的桩部分、AC2 的 T2 资产）另算。
- Blocked by: 无。桌面客户端 5 项与上游 2 项待实测。

## Decisions

- 2026-12-26 热词走本地术语库加即时热词，不同步预编译词表，因为改动即时生效且不占每账号 50 张词表的配额。
- 2026-12-26 中间层定为插件内本地转写服务，固定 `127.0.0.1:23901`，因为设置里存着 `baseUrl`。
- 2026-12-26 链路分两档，增强主链路加 `qwen3-asr-flash` 直连降级一次，降级不是省钱路径。
- 2026-12-26 状态栏只显示四种固定文本，原因进 tooltip 与日志，便于验收直接断言。
- 2026-12-27 持久化用 `context.settings`（`featureEnabled`、设置快照、本地 token 都存插件私有设置），manifest 保留 `settings:write` 权限，未改用 `storage.local`。
- 2026-12-27 启用前置的静音 1 秒 WAV 连通校验实测返回 HTTP 400 `ASR_RESPONSE_HAVE_NO_WORDS`，按设计「其他 4xx 视为连通通过」判为通过，只有 401/403 判密钥无效。
- 2026-12-27 日志里的 `hotwords` / `superHotwords` 记本次请求按术语库生成并注入主链路的数量；降级成功后 `tier=fallback`、`degraded=true`，降级请求体本身不带 `vocabulary`。2026-12-27 复审后收紧：成功日志（`tier=fallback`）里这两个字段记 0，避免读日志的人以为带热词还降级了；失败日志仍记主链路尝试的数量。
- 2026-12-27 `server.ts` 的 `createTranscriptionServer` 接受可选的 `port` / `host`，只给单测用（默认仍是 `127.0.0.1:23901`），这样流水线测试不用占用 23901 也不依赖 Alma。
- 2026-12-27 （复审修复 B1）并发信号量跟着服务实例的 start/stop 生命周期走：`stop()` 关闭它让排队请求立刻拿到 503，`start()` 发现已关闭就重建，否则「停用 → 再启用」之后每次转写都会永久 503。
- 2026-12-27 （复审修复 B2）`dispose` 恢复设置后**不再**清空快照，只在停用命令成功恢复（或确认全局设置没指向本插件）后清空；`activate` 在 `featureEnabled=true` 且快照缺失时补抓一次快照，若此刻全局设置已指向本插件（抓不到原值）只记 warn、不存脏快照。
- 2026-12-27 （复审修复 M1）`dispose` 用 `DISPOSE_BUDGET_MS` 收紧各步超时：`readAlmaSettings` / `writeAlmaSettings` 接受 `timeoutMs`，`server.stop({ budgetMs })` 的上界也按剩余预算截断，最坏耗时收在 4000 毫秒内。
- 2026-12-27 （复审修复 M2）`mutateGlossary` 写盘改成「按原始槽位合并」：只对本次操作动到的词条套用结果，外部编辑器写的违规词条原样保留，重名条目跟着主条目一起留或删，本次操作没改动任何词条时不写盘。
- 2026-12-27 （复审修复 M4）重新对齐启用（`featureEnabled` 已是 true）失败时不关本地服务（全局设置本来就指向本插件，关端口等于把语音打断），通知改成「本地服务继续运行，全局设置仍指向本插件」；首次启用失败仍写「语音识别保持原通道」；回滚成功写「已把 Alma 语音设置恢复为启用前的原值」。
- 2026-12-27 （复审修复 M3/M5）`activate(context, deps)` 与 `createTranscriptionServer` 加了只给单测用的注入点（假 Alma 设置服务地址、env、本地端口、术语库/日志/导出路径、设置超时与 dispose 预算；并发、请求体上限、单次超时、总预算、降级最小预算），生产调用全部取默认值。`main.ts` 里所有 `mutateGlossary` 都显式传 `glossaryFile`，否则测试会写到真实数据目录。
- 2026-12-27 `ALMA_VOICE_GLOSSARY_UPSTREAM` 只认 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`，**不能带路径**；带路径会被忽略并 warn，此时插件会打真实百炼端点，写测试桩时 URL 只能给裸 origin。
- 2026-12-27 外部词条缺 `enabled` 字段时按 `true`、缺 `superHot` 时按 `false` 处理（沿用 `normalizeEntry` 的宽松默认）。PRD 只规定「启用状态 布尔值」，审查的 Minor 建议二选一，这里保留行为并记在文档里，没改成「缺失即跳过」。
- 2026-12-27 （复审 round 2 修复 N1）首次启用分支（`featureEnabled=false`）保存快照前也要看当前全局设置：仍指向本插件说明上一次停用/激活的恢复没成功，已有快照时**保留旧快照**、只记 warn，没有快照时走 `ensureSnapshot`（同样不抓脏值），只有设置不指向本插件时才新建快照——与重新对齐分支同口径，否则「停用恢复失败 → 再启用」会把唯一的好快照换成脏快照。
- 2026-12-27 （复审 round 2 修复 N2）`EnableOutcome` 增第四档 `kept-stopped`：端口占用且原本启用、回滚又恢复不了时本地服务根本没起来，通知写「本地服务未在监听」而不是「本地服务继续运行」。
- 2026-12-27 （复审 round 2 处理 N3）同名违规条目按「不删别人写的东西」原样留盘；面板删除合法词条后用 `countInvalidSameTerm` 数出仍留在文件里的同名违规条目，反馈里如实写「另有 N 条同名条目因违规被读盘跳过，原样留在文件里」。
- 2026-12-27 （启动竞态修复）Alma 重启时先把插件激活链跑起来、后才让 HTTP API 监听（`server.mjs` 里 `activateEnabledPlugins()` 是后台链，与 API `listen` 并发，激活链串行 await 每个插件），所以 `activate` 里第一次 `GET /api/settings` 会命中 ECONNREFUSED，插件此前会永久停在「错误：读不到 Alma 设置」、`featureEnabled=true` 时也不监听端口。现在 `activate` 读设置有界重试（`STARTUP_SETTINGS_WAIT_MS=3000`、间隔 200ms、单次超时 ≤1000ms），仍未读到就保持错误态并交给后台复查（每 2 秒一次、最多 15 次，`dispose` 与用户手动启停时清掉）；复查读到设置后走同一套 `applyStartupSettings`。正常路径（第一次就读到）行为不变。
- 2026-12-27 （面板配色）`plugin/panel.html` 不再把 `--alma-accent` 当大面积背景（用户的自定义主题里它是亮绿 `#32ff7d`，满屏绿按钮很吵）。配色口径：按钮默认透明底 + `--alma-border` 细边框、hover 用 `--alma-muted` / `--alma-muted-foreground`；只有 `button.primary`（启用增强）用 `--alma-primary` 填充；`button.danger` 透明底 + `--alma-destructive` 文字、hover 才露出 destructive 边框与淡底；状态胶囊中性底 + `--alma-muted-foreground` 文字，靠 `#status[data-kind]`（`enhanced`=primary 文字、`error`=destructive、`fallback`/`off` 中性）区分；`.banner` / `.feedback.err` 用 destructive 淡底。只用文档化的 10 个 `--alma-*` 变量，淡底用 `color-mix` 并带前置 `transparent` 回退。
- 2026-12-27 事件：本轮开始时 Alma 并非「未改动」状态——插件已装且启用，私有设置 `featureEnabled=true`、全局设置指向 23901、状态栏「术语库增强」，且有外部操作在并发执行 `voice-glossary.enable` / `disable`（日志里有 03:30:28Z 与 03:31:48Z 两条 `enableCheck`）。本轮没有发起真实计费转写。

- 2026-12-27 （v2 设计）词条的 `heard` 只做面板展示与转写文本的精确替换，不进 `vocabulary`、不做拼音近似；替换默认开、面板可关，因为降级链路不带热词，已知错写靠这一步改回正词。
- 2026-12-27 （v2 设计）候选词在响应写出之后异步提取，用同一个百炼账号的文本模型（默认 `qwen-turbo`、端点 `text-generation/generation`），同一时刻只跑一次、超时 8 秒，失败只写一行 `event=suggest` 日志；候选只推荐，用户在面板勾选后才写词库。
- 2026-12-27 （v2 设计）转写文本只发百炼文本生成端点，不落盘、不进日志；`candidates.json` 只存 name、note、heard、计数与时间，已忽略名单存 `glossary-dismissed.json`。
- 2026-12-27 （v2 设计）候选推荐默认开、易听成写法纠正默认开，两个开关持久化在插件私有设置（`suggestEnabled`、`heardFixEnabled`），取值待老板拍板。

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
- [x] 独立审查（`docs/review-implementation-AlmaVoiceGlossary.md`）判「不通过」后的修复：B1 信号量生命周期、B2 快照跨 dispose 保留与 activate 补抓、M1 dispose 预算、M2 写盘保留外部违规词条、M3 `main.ts` 编排层单测、M4 重新对齐失败语义、M5 流水线测试缺口，以及 Minor（`extractText` 分段 trim、降级日志 hotwords 记 0、空 env 警告、`install.mjs` 清理旧文件、未用常量、损坏备份有界、原子写失败清理临时文件、导入 `[` 前缀回落、启用互斥锁）；`node --test tests/` 115 项全绿
- [x] 复审 round 2 遗留项修复：N1 首次启用分支保留已有快照（不把指向本插件的脏值写成原值）、N2 `kept-stopped` 通知文案、N3 面板删除时如实提示同名违规条目仍留盘、N4 删掉未用的 `STATUS_TEXT_PORT_BUSY`；`node --test tests/` 119 项全绿（新增 4 项回归）
- [x] 独立审查两轮通过（`docs/review-implementation-AlmaVoiceGlossary.md`）：生命周期、设置快照、写盘合并与测试缺口的缺陷全部修复并有回归测试，`node --test tests/` 119 项全绿
- [x] 运行时验收（`docs/acceptance-AlmaVoiceGlossary.md`）：AC1/AC3/AC5/AC6/AC8/AC11 通过，AC2/AC9/AC10 部分通过，AC4/AC7 未验证（需重启 Alma 带 `ALMA_VOICE_GLOSSARY_UPSTREAM` 或重启时序）；插件已安装、`featureEnabled=false`
- [x] 启动竞态修复（用户重启 Alma 后状态栏卡在「错误：读不到 Alma 设置」）：`activate` 读设置加有界重试 + 后台复查，`dispose`/手动启停清理定时器；`tests/main.test.ts` 新增 6 项启动竞态回归（API 晚就绪、一直读不到、后台复查补对齐、dispose 后不再复查），`node --test tests/` 125 项全绿
- [x] 面板配色改成跟随 Alma 主题的中性风格（`plugin/panel.html` 只改 CSS + 给 `#status` 加 `data-kind` 语义属性，未改 id/结构与消息协议）：去掉 `--alma-accent` 大面积背景，主操作留 `--alma-primary`，危险操作 `--alma-destructive` 文字，卡片/胶囊/反馈用中性 `--alma-muted` + `--alma-border`；`node --test tests/` 125 项全绿，refresh 后状态与设置不变
- [x] v2 增量设计文档：PRD 的 v2 章节与 AC12–AC17、TechDesign 的 v2 增量设计、`AGENTS.md` 与 `agent_docs/` 的 AI 边界同步（未改代码、未提交）
