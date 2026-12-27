# Testing

## Required Before Completion

- [ ] Relevant tests pass.
- [ ] Typecheck/build passes.
- [ ] User-visible changes are checked in a browser or device when applicable.
- [ ] No tests were skipped or weakened without human approval.
- [ ] Evidence is reported in the final response.

## Commands

- All tests: `node --test tests/`（当前 10 个测试文件 212 项；Node 24 类型擦除直接导入 `plugin/` 的模块，不依赖 Alma、不联网、不计费、不占用 23901、不碰 `~/.config/alma/voice-glossary`；`tests/index.js` 让目录参数在 Node 24 上也能跑）
- Single test: `node --test tests/glossary.test.ts`（换成其它文件同理）
- Typecheck: 无单独脚本，TS 由 Alma 内置 Bun 编译校验（加载插件时 `bun build --target node --format esm`）
- Lint/format: 无单独脚本，仓库没有 eslint / prettier 配置
- Build: 无（Alma 内置 Bun 编译，仓库内没有构建步骤）
- Browser/device check: 在 Alma 桌面端打开术语库面板人工核对
- 服务自检: `curl http://127.0.0.1:23901/healthz`（启用后才监听）
- 插件安装: `node scripts/install.mjs`（复制 `plugin/` 到 `~/.config/alma/plugins/voice-glossary/`）
- 插件重载: `curl -fsS -X POST http://127.0.0.1:23001/api/plugins/refresh`
- 实测 3 结果汇总: `node spikes/spike3/analyze.mjs`、`node spikes/spike3/cost.mjs`（只读本机 `%TEMP%\vg-spike3\`，不联网）
- 实测 3 探针: `node spikes/spike3/probe.mjs <plan>`（付费，单轮累计上限 25 次，需老板同意）

单测分工：`tests/glossary.test.ts`（词条校验、判重、截断顺序、`vocabulary`、原子写、损坏备份、导入导出、写盘保留外部违规词条、v2 的 `heard`/`note` 校验与规范化、`checkHeardSubmission` 跨词条冲突、`clampNote` 与 `patchEntry` 的说明截断）、`tests/upstream.test.ts`（请求体、响应文本提取、语言与 usage、WAV 头与 `audioMs`、脱敏摘要、baseUrl 拼接、端点覆盖，含覆盖时两条链路各自的标准路径）、`tests/state.test.ts`（状态栏四态、日志写入与轮转、`event=suggest` 日志行与脱敏）、`tests/server.test.ts`（multipart 解析、Bearer、并发信号量）、`tests/settings-bridge.test.ts`（快照与恢复补丁、脏指向、回读校验、密钥读取）、`tests/server-pipeline.test.ts`（回环桩上游跑通主链路、降级、400/401/403/429/500、413、503 busy、504 超时、连接断开中止上游、安全检查、空词库与术语库损坏、`start → stop → start` 回归、v2 的易听成写法纠正与 `fixed` 日志字段、`onTranscribed` 在响应写出后触发且抛错不影响响应）、`tests/heard-fix.test.ts`（中文子串、ASCII 整词边界与大小写不敏感、最长优先、一次扫描不二次替换、停用词条不参与、与术语同名与歧义剔除、开关关闭）、`tests/candidates.test.ts`（候选合并去重与计数、忽略名单、200 条上限与淘汰、损坏改名备份、加入词库的合并规则、v2.1 的 `selectPanelCandidates` 达标过滤（出现 3 次门槛、`heard` 直通）与排序、待达标条数）、`tests/suggest.test.ts`（输入选择、请求体与提示词（v2.1 的冷门专名与排除清单）、响应解析与校验（v2.1 的文本校验：`name` 与 `heard` 必须在文本里、`heard` 不含 `name`、词库里没有的词不带 `heard`）、5 条截断、并发跳过、超时与 abort、失败分类）、`tests/main.test.ts`（假 context 加回环假 `/api/settings` 与上游桩，覆盖启用/停用/激活/「停用后再启用」/dispose 预算/面板消息/导入导出/回滚，**启动竞态**：Alma 的 HTTP API 晚就绪时 `activate` 的有界重试与后台复查，含「一直读不到 → 错误状态、不监听端口、复查耗尽后不再请求」与「dispose 后不再复查」，以及 v2 的候选提取端到端、面板候选区加入/忽略、两个开关持久化、`heard` 行内编辑与跨词条拒绝、候选失败静默、dispose 中止在途提取、候选隐私与日志字段）。`tests/index.js` 只是让目录参数在 Node 24 上能跑。

## What To Test

| Change type | Minimum check |
|-------------|---------------|
| Pure logic | Unit test（词条校验、截断顺序、响应文本提取） |
| API/data flow | 用回环桩上游跑通请求流水线与降级分支 |
| UI behavior | Alma 桌面端打开面板人工核对 |
| Auth, billing, migrations, deployment | 人工审阅加定向测试（Bearer 校验、Origin 拒绝、设置快照与恢复） |
| AI/tool behavior | 固定测试音频 T1 的命中率与降级行为，加数据边界检查 |

验收判据以 `docs/PRD-AlmaVoiceGlossary-MVP.md` 的 11 条 MVP 验收标准加 v2 增量的 AC12–AC17 为准。固定测试音频是 `spikes/spike3/T1.wav`（9.075 秒，16 kHz 单声道 16 bit，朗读「帮我核对一下 Magpie 和 Alma 的配置，再通知祺元、洛柯和璇枢明天上午十点开会。」）。桩上游通过环境变量 `ALMA_VOICE_GLOSSARY_UPSTREAM` 指向回环裸 origin（不能带路径），插件自己把两条链路的标准路径接在后面，桩按请求路径与请求体的 `model` 字段区分。

## AI Checks

- Direct prompt: 启用增强后用 T1 转写 3 次，5 个目标写法全部命中；停用后 3 次，`祺元`、`洛柯`、`璇枢`、`Alma` 合计命中 0 次（实测基线 0/12）。
- Bad/indirect prompt: 桩上游对 `qwen-audio-3.1-asr-flash` 返回 500、对 `qwen3-asr-flash` 返回 200 时，转写返回非空文本且状态栏显示 `直连降级（无热词）`；两条链路都返回 401 时，本地服务返回非 2xx 并记录错误码。
- Auth-required prompt: `Authorization` 缺失或不匹配返回 401，带 `Origin` 头返回 403；两者都不改状态栏，只记日志。
- Failure case: 上游超时或网络错误时降级一次；整请求预算耗尽返回 504；并发队列满返回 503。本地服务不能返回 200 加非字符串 `text`，Alma 会静默当成空转写。
- Tool/action check: 插件不注册 AI 工具。词条校验是唯一防线：超长词条、权重 100 与 0、2001 个词条都被上游返回 200，本地必须拒绝或截断。
- Data check: 把 `DASHSCOPE_API_KEY` 覆盖成哨兵字符串，跑一次成功与一次失败转写后，术语库文件、元数据日志、插件 logger 输出与服务端控制台日志里检索不到哨兵；日志里没有音频内容与转写文本。
- 候选提取检查（桩文本模型）：转写仍返回 200 与文本，`candidates.json` 里只出现候选字段、没有整句原文，元数据日志只有 `event=suggest` 的元数据行；桩返回 500、超时或非法 JSON 时状态栏四态不变。
- 易听成写法检查（桩上游）：启用词条的 `heard` 命中时返回文本被替换成术语，关掉开关或停用词条后不替换，日志只多一个替换次数字段。
