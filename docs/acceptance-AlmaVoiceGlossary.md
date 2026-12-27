# 运行时验收报告 —— Alma 语音术语库插件（vibe-verify）

- 验收对象：`plugin/`（插件 id `voice-glossary`，版本 0.1.0），仓库 `HEAD=ef2df34`（下午复验时 `HEAD=c3ae082`，含启动竞态修复），实现、独立审查、复审修复均已完成
- 验收对象运行位置：`C:\Users\17480\.config\alma\plugins\voice-glossary\`（已安装、`status=enabled`）
- 验收时间：2026-12-27 11:50 – 11:58（Asia/Shanghai），对应 UTC `03:50–03:58`
- 依据：`docs/PRD-AlmaVoiceGlossary-MVP.md`（AC1–AC11）、`docs/TechDesign-AlmaVoiceGlossary-MVP.md`、`docs/review-implementation-AlmaVoiceGlossary.md`

> **2026-12-27 下午补充（Alma 升级到 0.4.3125 后真机复验 AC7）**
> 用户把 Alma 从 0.4.3077 升级到 **0.4.3125**（Alma.exe 0.4.3125 + Go server 0.4.3125，本地时间 14:55:46 启动，pid 22408）并重启；重启前插件处于启用态（`featureEnabled=true`、`whisper.provider=openai-compatible`、`baseUrl=http://127.0.0.1:23901`、本地 token 64 位、快照存在）。借此把 **AC7 在真机重启中复验**，结论由「未验证」改为 **通过**。
> 本次补充只改动：AC7 小节、结论汇总表的 AC7 行、付费调用计数（15 → **17** 次）、未验证清单（移出 AC7）、以及结束状态与证据索引。AC1–AC6、AC8–AC11 的结论与证据仍是 `HEAD=ef2df34` 那一轮的结果，未变。补充轮为只读复核（`native.log` / `lifecycle.log` / `voice-glossary.log` / 当前设置），未重启 Alma、未启用插件、未新增任何付费调用；本轮复核插件已安装 9 个文件与仓库 `HEAD=c3ae082` 逐字节一致、`node --test tests/` **125 项全绿**。

## 环境与版本

| 项 | 值 |
| --- | --- |
| Alma 服务端 | 上午那轮为 **0.4.3077** 运行中，`http://127.0.0.1:23001`（该轮全程未重启、未退出、未 kill）；下午复验时已是 **0.4.3125**（`/api/health` 报 `version=0.4.3125, goVersion=0.4.3125`），由用户于本地时间 14:55:46 重启（见 AC7） |
| 运行时 | Node v24.24.0（验收脚本），Bash 5.3（Git Bash） |
| 插件 | `voice-glossary` 0.1.0，`status=enabled`，`installedAt=2026-12-27T03:10:05.337Z`，`updatedAt=2026-12-27T03:32:03.084Z` |
| 插件（下午复验） | 已安装的 9 个文件与仓库 `HEAD=c3ae082` 逐字节一致（含 `main.ts` sha16 `a5f8d12b1a38a6b7`）；`%APPDATA%\alma\plugin-cache\27ca1347ca529964.mjs`（12:24 生成）包含 c3ae082 的启动竞态重试代码（含字符串「启动期复查仍读不到 Alma 设置」） |
| 固定测试音频 T1 | `spikes/spike3/T1.wav`，290446 字节，sha256 前 16 位 `c495ce4e31037dc0`，WAV 头解析 9075 毫秒 |
| 固定测试音频 T2 | **仓库与本机都不存在**（`find` 全仓只有 `T1.wav` 一个 wav；`spike2` 报告里的「T2」是手写正弦波 1000 毫秒，不是语音，与 AC2 说的「基线把 Magpie 转写成 make pie」的 T2 不是同一个资产） |
| 验收开始时的现场 | `whisper.provider=dashscope`、`speechProviders['openai-compatible']=null`、`featureEnabled=false`、快照 `null`、23901 未监听、状态栏 `未启用`、`glossary.json` 5 条（Magpie/Alma/祺元(superHot)/洛柯/璇枢，权重 4 全启用，sha256 前 16 位 `d35aa31006466200`）、`exports/` 空、日志 3 行 646 字节 |
| 真实百炼付费调用 | **17 次**（上午那轮 15 次 + 下午 AC7 复验 2 次，明细见「付费调用清单」），估算成本 ≲ 0.002 美元 |

验收脚本与原始证据全部写在仓库外：`C:\Users\17480\AppData\Local\Temp\vg-verify\`（下称「证据目录」），仓库只新增本报告。密钥、本地 token 与设置快照从未打印：所有读设置/读日志的脚本都在打印前脱敏（`sk-…`、`Bearer …`、64 位十六进制 token 一律替换成 `<redacted>`）。

---

## Setup checked

| 检查项 | 方法 | 结论 |
| --- | --- | --- |
| 插件是否安装且启用 | `GET /api/plugins/voice-glossary` | `status=enabled`、`source=global`、`sourcePath=…\.config\alma\plugins\voice-glossary` |
| 清单权限 | 读 `plugin/manifest.json` | `permissions=["notifications","settings:write"]`，5 个命令齐全（enable/disable/openPanel/import/export） |
| 时间/身份基线 | 验收前后各采一次完整状态（证据 `baseline.json`、`state-final.json`） | 见「结束状态校验」 |
| 固定音频 T1 | 读文件长度与 sha，与 `spike3` 报告记录一致 | 290446 字节、9075 毫秒，与报告一致 |
| 固定音频 T2 | 全仓 `find -iname '*T2*'`、`-iname '*.wav'` | **缺失**（AC2 的 T2 判据无法按原文执行，见 AC2） |
| Alma 日志文件位置 | 定位 `%APPDATA%\alma\logs\native.log`（11.4 MB） | 可读，用于 AC9 的「插件 logger 输出与服务端控制台日志」检索 |
| 面板消息触发通道 | 读 `D:\Alma\alma-server\lib\server.mjs` 的 `PluginUIHost` / `PluginPanelManager`：`/ws/plugins` 的 `plugin_panel_message` 会派发给 `panel.onMessage` 处理器，面板 id 为 `<pluginId>:<panelId>` = `voice-glossary:glossary` | 已用 WebSocket 客户端验证收发正常（`panel.mjs`），这是本轮触发面板增删改、导入、导出的方式 |
| 通知正文来源 | 读 `server.mjs`：无 Electron 窗口时 `showNotification` 走 `plugin_notification_show` ws 广播 | 已捕获全部通知正文（`watch-cmd.mjs`、`plugin-op.mjs`） |

## Build checked

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 全量单测 | `node --test tests/`（仓库根目录） | **119 项全部通过**，0 失败、0 跳过，耗时 3.34 秒 |
| 分文件单测 | `node --test tests/<file>` 逐文件跑 | `glossary.test.ts` 30、`upstream.test.ts` 21、`server.test.ts` 7、`server-pipeline.test.ts` 22、`settings-bridge.test.ts` 8、`state.test.ts` 8、`main.test.ts` 23，合计 119，全绿 |
| 已安装目录与仓库是否一致 | 自写只读脚本 `cmp-install.mjs`（逐个文件 sha256 比对，不运行 `install.mjs`、不改任何文件） | 9 个文件（`constants.ts`/`glossary.ts`/`main.ts`/`manifest.json`/`panel.html`/`server.ts`/`settings-bridge.ts`/`state.ts`/`upstream.ts`）字节一致，已安装目录**没有**多余文件 |
| Typecheck / Lint / Build | 仓库无对应脚本（`agent_docs/testing.md` 记录，TS 由 Alma 内置 Bun 在加载插件时编译校验） | 无脚本可跑；真实编译发生在插件刷新时，本轮 `POST /api/plugins/refresh` 成功（见 AC5），`native.log` 有 `Compiling TypeScript: …\main.ts` 后紧接插件激活成功 |
| 下午复验（`HEAD=c3ae082`，含启动竞态修复） | `node --test tests/`（仓库根目录）+ 已安装目录 9 文件 sha256 比对（只读） | **125 项全部通过**（0 失败、0 跳过，5.61 秒；多出的 6 项即 `启动竞态：…` 回归），已安装目录与仓库逐字节一致；缓存 bundle `27ca1347ca529964.mjs` 含该修复 |

---

## Behavior checked

### AC1–AC11 结论一览

| AC | 结论 | 证据要点 | 付费调用 |
| --- | --- | --- | --- |
| AC1 增强 3 次全中 / 停用后 4 写法 0 命中 | **通过** | 增强 3 次全部 5/5 命中；停用后 3 次 `祺元/洛柯/璇枢/Alma` 合计 **0/12** | 3（增强）+3（停用后基线） |
| AC2 面板新增后不重启即生效 | **部分通过** | **T2 资产缺失**，原文判据无法执行；等价验证：面板新增 `洛轲`（权重 4）→ 不重启立即转写 → 结果含 `洛轲` | 1 |
| AC3 外部编辑器改 `glossary.json` 后下一次转写生效 | **通过** | 禁用 `祺元` + 把 `璇枢` 改写成 `悬枢` → 不重启 → 日志 `hotwords` 5→4、`superHotwords` 1→0，转写文本出现 `悬枢` 而不是 `璇枢`，`祺元` 不再被纠偏 | 1 |
| AC4 桩上游 500/401 | **未验证** | `ALMA_VOICE_GLOSSARY_UPSTREAM` 必须在 Alma 启动前设好，本轮不允许重启 Alma；单测覆盖齐全（`server-pipeline.test.ts` 22 项全绿） | 0 |
| AC5 停用后设置恢复 + B2 + B1 | **通过** | 三条路径都在真实进程里跑过：干净停用、`refresh → 停用`、`停用 → 再启用 → 转写 200` | 1（再启用的前置校验）+1（再启用后转写）+1（refresh 后停用的 dashscope 转写） |
| AC6 停用插件后转写仍成功 | **通过** | `POST /api/plugins/voice-glossary/disable` 后设置已恢复、状态栏项与面板被移除、dashscope 转写 200；`POST …/enable` 后插件重新激活并按 `featureEnabled=true` 重新对齐 | 1（dashscope 转写） |
| AC7 重启 Alma 后 15 秒内仍生效 | **通过**（下午真机重启复验，Alma 0.4.3125） | 重启后 23 秒（后端就绪后约 15 秒）检查：`provider=openai-compatible`、`baseUrl=127.0.0.1:23901`、`apiKey` 64 位、`/healthz` 200 `state=enhanced`、状态栏 `术语库增强`；T1 转写 5/5 命中（`tier=enhanced, hotwords=5, superHotwords=1`）；插件激活日志在服务就绪后数秒内、无 error；启动竞态修复 c3ae082 生效（重启后 0 次「读不到 Alma 设置」） | 1（AC7 的 T1 转写）+1（本轮启用前置校验，属启用命令本身） |
| AC8 端口冲突 | **通过** | 占住 23901 后启用命令 13 毫秒失败（`EADDRINUSE`），设置完全不变，通知与状态栏给出「端口 23901 被占用」 | 0 |
| AC9 哨兵与日志内容 | **部分通过** | 真实路径扫描：术语库/元数据日志/exports/Alma `native.log`（12 MB）里没有百炼密钥、本地 token、转写文本、音频载荷；**哨兵与桩上游部分未验证** | 0 |
| AC10 请求体校验与截断 | **部分通过** | 运行时证据：面板非法权重/超长/片段过多被拒且不写盘；2100 条启用词条下 `hotwords=2000 / superHotwords=50 / dropped=100`；停用词条不进热词计数（AC3）。**上游请求体检查（桩）未验证** | 0 |
| AC11 导出再导入 / 损坏 JSON | **通过** | 导出 5 条 → 清空 → 导入 → 与原始逐字节一致；损坏 JSON、`version≠1`、缺失路径三种都被拒绝且词库不变 | 0 |

### AC1 —— 增强 5/5、停用后 0/12（通过）

启用命令（`voice-glossary.enable`）耗时 555 毫秒，返回 `{ok:true, featureEnabled:true, baseUrl:"http://127.0.0.1:23901", upstream:"dashscope"}`，通知「语音术语库增强已启用：语音输入现在按本地术语库注入热词。」，状态栏由 `错误：端口 23901 被占用`（AC8 遗留的错误态）切到 `术语库增强`，`/healthz` 返回 `{"ok":true,"featureEnabled":true,"state":"enhanced","glossary":"ok","upstream":"dashscope"}`（证据 `enable1.json`、`state-after-enable1.json`）。

增强组 3 次转写（`ac1-enhanced.json`，均为 `POST /api/speech/transcribe` + T1 裸字节）：

| 次 | HTTP | 耗时 | 转写文本 | 命中（Magpie/Alma/祺元/洛柯/璇枢） |
| --- | --- | --- | --- | --- |
| 1 | 200 | 855 ms | 帮我核对一下Magpie和Alma的配置，再通知祺元、洛柯和璇枢明天上午10点开会。 | 1/1/1/1/1 |
| 2 | 200 | 479 ms | 同上 | 1/1/1/1/1 |
| 3 | 200 | 513 ms | 同上 | 1/1/1/1/1 |

对应日志（元数据日志第 5–7 行）：`tier=enhanced, hotwords=5, superHotwords=1, inputTokens=129, outputTokens=28, degraded=false, upstreamMs=813/470/499`。注意主链路把「十点」输出成「10点」，与实测 3 一致。

停用命令（`voice-glossary.disable`）返回 `{ok:true, restored:true, settingsRestored:true, warning:null}`，状态栏 `未启用`。停用组 3 次转写走 Alma 自己的 `dashscope` 通道（插件不参与，元数据日志**不新增行**，与预期一致）：

| 次 | HTTP | 耗时 | 转写文本 | 四写法命中 |
| --- | --- | --- | --- | --- |
| 1 | 200 | 866 ms | 帮我核对一下Magpie和Omer的配置，再通知奇源、洛科和玄殊明天上午十点开会。 | 0 |
| 2 | 200 | 547 ms | 帮我核对一下Magpie和Omer的配置，再通知奇源、洛科和玄殊明天上午十点开会。 | 0 |
| 3 | 200 | 467 ms | 帮我核对一下Magpie和Omer的配置，再通知奇源、骆科和璇叔明天上午十点开会。 | 0 |

`祺元`、`洛柯`、`璇枢`、`Alma` 合计 **0/12**，与实测 3 的基线口径完全吻合（Magpie 3 次都写对，符合「不进判据」的说法）。证据：`ac1-disabled.json`。

### AC2 —— 面板新增后不重启即生效（部分通过）

**T2 缺失**：PRD 的 AC2 指定「固定测试音频 T2（基线把 Magpie 转写成 make pie）」，但仓库里只有 `spikes/spike3/T1.wav` 一个 wav，全仓 `find` 找不到任何 T2 资产；`docs/spike2-client-timing.md` 里出现过一次「测试音频 T2」，那是手写正弦波 1000 毫秒（用来测请求形态），不是语音，也从未入库。因此 AC2 的**原文判据本轮未验证**——需要另行合成（或提供）一段含 `Magpie` 的语音并确认基线把 `Magpie` 转写成 `make pie`。

等价验证（用面板消息协议真实驱动插件，1 次付费调用）：

1. 面板消息 `{"type":"add","term":"洛轲","weight":4}` → 回执 `{ok:true,text:"已添加「洛轲」"}`，面板状态 `total=6 / hotwords=5`，磁盘文件立刻多出该条（且外部编辑器写进去的 `祺元(enabled=false)`、`悬枢` 原样保留，M2 语义成立）。证据 `ac2-add.json`。
2. **不重启 Alma、不重启插件**，立刻用 T1 转写 → 200，789 毫秒，文本「帮我核对一下Magpie和Alma的配置，再通知其源、**洛轲**和悬枢明天上午10点开会。」，`洛柯` 不再出现（`ac2.json`）。日志 `tier=enhanced, hotwords=5, superHotwords=0, inputTokens=132, outputTokens=29`。
3. 另外做了一次 AC2 字面流程（`Magpie` 面板删除 → 面板重新添加权重 4）：回执「已删除「Magpie」」「已添加「Magpie」」，状态 `total` 4→5、`hotwords` 4→5（无付费调用，`Magpie` 本来就能写对，所以这一步只证明流程可用，不作为因果判据）。

结论：面板新增词条→下一次转写即使用，**已由运行时证明**；仅因 T2 资产缺失，PRD 的原始表述无法逐字复现。

### AC3 —— 外部编辑器改文件后下一次转写生效（通过）

做法（`ac3-edit.mjs`，直接用 `fs.writeFileSync` 改 `glossary.json`，不经过面板与命令）：

- `祺元`：`enabled` 由 `true` 改 `false`（它原本是唯一的 `superHot`）
- `璇枢`：改写为同音异写 `悬枢`（权重 4、保持启用）

改完不重启任何东西：面板 refresh 读盘得到 `total=5 / hotwords=4 / superHotwords=0`；紧接着一次转写（付费 1 次）：

```
文本：帮我核对一下Magpie和Alma的配置，再通知淇元、洛柯和悬枢明天上午10点开会。
日志：tier=enhanced, hotwords=4, superHotwords=0, inputTokens=127, outputTokens=28
```

- `悬枢` 出现、`璇枢` 消失 → 新写的词条写法立即驱上了模型输出
- `祺元` 不再出现（被写成 `淇元`）→ 停用的词条不再参与纠偏
- 日志 `hotwords` 5→4、`superHotwords` 1→0 → 请求侧的热词计数同步变化

证据：`ac3-edit-out.json`、`ac3.json`、元数据日志第 8 行。这一条同时是 AC10「停用词条不占额度」的运行时证据。

### AC4 —— 桩上游 500/401（未验证）

`ALMA_VOICE_GLOSSARY_UPSTREAM` 只能来自 Alma 服务端进程的 `process.env`。代码路径上插件其实**每次请求都重新解析**（`plugin/server.ts:435` 的 `deps.runtime()` → `plugin/main.ts:207-208` → `plugin/upstream.ts:32`），所以理论上改 env 立即生效；但 Windows 无法给运行中的进程注入环境变量，Alma 也不提供修改自身 env 的接口，本轮硬约束是不得重启 Alma，**因此真实进程的桩上游无法搭建，AC4 判为未验证**。

间接证据（单测，本轮实跑全绿，`node --test tests/server-pipeline.test.ts` 22 项）：

- 「流水线：主链路 500 降级到 qwen3-asr-flash 一次，降级请求不带热词，状态栏直连降级」——断言降级文本非空、状态栏文本逐字等于 `直连降级（无热词）`、降级请求体不含 `vocabulary`
- 「流水线：主链路 401 不降级，返回 502 与上游状态码，日志脱敏不回显密钥」——断言本地非 2xx、日志 `errorCode=401`、不返回空文本
- 「流水线：主链路 400 一律降级一次」「流水线：主链路 403/429 不降级」「流水线：主链路超时且剩余预算不足时不降级，返回 504」

人工步骤见「未验证项与人工步骤」第 1 条。

### AC5 —— 停用恢复 + B2 + B1（通过，三条路径都在真实进程里跑过）

1. **干净的启用 → 停用**（AC1 段）：停用命令返回 `restored:true, settingsRestored:true`，`GET /api/settings` 的 `whisper` 与启用前完全一致（`{enabled:true, model:"small", language:"zh", provider:"dashscope"}`），`speechProviders['openai-compatible']` 恢复为 `null`（启用前就是 `null`），`dashscope` 配置逐字段相等；插件私有设置 `featureEnabled=false`、`settingsSnapshot=null`；23901 不再监听；状态栏 `未启用`；随后 3 次 dashscope 转写全部 200（见 AC1 停用组）。证据 `disable1.json`、`state-after-disable1.json`。
2. **B2 回归（启用 → `POST /api/plugins/refresh` → 停用命令）**：
   - 启用 → `refresh`（129 毫秒返回）：`whisper.provider` 仍为 `openai-compatible`、`baseUrl=http://127.0.0.1:23901`、`apiKey` 仍在，`/healthz` 通过，状态栏 `术语库增强`；**快照没有被 `dispose` 清空**（`settingsSnapshot.capturedAt=2026-12-27T03:54:07.048Z`，与刷新前一致），元数据日志没有新增任何 `enableCheck` 行 → refresh 不产生付费调用。（`state-after-refresh.json`；`native.log` 有 `Deactivating plugin` → `Compiling TypeScript` → `启动对齐：whisper.provider 由 dashscope 改为 openai-compatible`）
   - 刷新之后执行停用命令：`restored:true, settingsRestored:true`，`provider=dashscope`、`openai-compatible=null`、快照清空、端口释放、状态栏 `未启用`。（`disable2-after-refresh.json`、`state-after-disable-refresh.json`）
   - 停用后立刻用 T1 转写：200，877 毫秒，dashscope 输出正常（`ac5-refresh-disable.json`）。
3. **B1 回归（启用 → 停用 → 再启用 → 转写）**：再启用耗时 511 毫秒（含 1 次付费前置校验），随后 T1 转写 **200**、790 毫秒、5/5 命中，日志 `tier=enhanced, hotwords=5, superHotwords=1`（`enable3.json`、`ac5-reenable.json`）。round 1 的 B1 缺陷在这里会返回 503 `busy` + 状态栏 `术语库增强`，本轮没有再出现。

### AC6 —— 在 Alma 设置里停用插件后转写仍成功（通过）

前提现场：`featureEnabled=true`、`provider=openai-compatible`、快照存在（`capturedAt 2026-12-27T03:54:51.146Z`）。

- `POST /api/plugins/voice-glossary/disable`（57 毫秒）：ws 广播 `plugin_statusbar_update` 里 voice-glossary 项变空数组、`plugin_panels_update` 里 `voice-glossary:glossary` 消失；`dispose` 把全局设置恢复成快照 → `provider=dashscope`、`openai-compatible=null`，23901 停止监听，`/healthz` 不可达；`featureEnabled` 保持 `true`、快照保留（与设计一致：`dispose` 不改 `featureEnabled` 也不清快照）。证据 `plugin-disable.json`、`state-after-plugin-disable.json`。
- 转写：200，859 毫秒，正常返回 dashscope 文本（`ac6.json`），**不依赖插件状态栏项**（此时状态栏项已被 Alma 移除、面板也已消失）。
- `POST /api/plugins/voice-glossary/enable`（83 毫秒）：状态栏项重新出现（`术语库增强`）、面板 `voice-glossary:glossary` 重新注册，`activate` 按 `featureEnabled=true` 重新对齐：`provider=openai-compatible`、`baseUrl=127.0.0.1:23901`、`/healthz` 通过、快照仍是原来那份（`capturedAt` 未变），随后一次 T1 转写 200 且 5/5 命中（`plugin-enable.json`、`state-after-plugin-enable.json`、`ac6-b.json`）。
- 最后用停用命令把 `featureEnabled` 归零（现场恢复要求），返回 `restored:true`。

### AC7 —— 重启 Alma 后 15 秒内仍生效（通过，2026-12-27 下午真机重启复验）

上午那轮因硬约束不得重启 Alma，本条记为「未验证」，只用 `refresh`（`dispose → activate`）做代理验证。下午用户把 Alma 从 0.4.3077 升级到 **0.4.3125** 并重启了一次，重启前插件处于启用态（`featureEnabled=true`、`whisper.provider=openai-compatible`、`baseUrl=http://127.0.0.1:23901`、本地 token 64 位、快照存在），于是**按 AC7 原文在真机冷启动里复验通过**。以下为复核到的证据（本轮只读复核日志与当前设置，未重启 Alma、未启用插件、未新增付费调用）。

**重启与启动时间线（本地时间 = UTC+8）**

| 时刻 | 证据 |
| --- | --- |
| 06:53:27.017Z（14:53:27）旧进程退出 | `%APPDATA%\alma\lifecycle.log`：`pid=28256 v=0.4.3077 before-quit reason=unattributed …` → `quit exitCode=0`；`native.log` 第 45952 行 `POST /api/hooks/app-will-quit` |
| 06:55:46.318Z（14:55:46）新进程启动 | `lifecycle.log`：`pid=22408 v=0.4.3125 launch {"platform":"win32"}`；`native.log` 第 45958 行 `14:55:46 shortcut … Alma.lnk` |
| 14:55:54 后端就绪 | `native.log` 第 45961 行 `[alma-server] Go server on http://127.0.0.1:23001 (build 0.4.3125)`；第 45976 行 `backend: alma-server ready on http://127.0.0.1:23001 (version="0.4.3125", goVersion="0.4.3125")`；第 46026 行 `[alma-server] Alma 0.4.3125 ready on http://127.0.0.1:23001` |
| 14:55:54–14:55:55 插件自动激活 | `native.log` 第 46021 行 `[Plugins] Activating plugin: Alma 语音术语库 (voice-glossary)`；第 46022 行 `Compiling TypeScript: C:\Users\17480\.config\alma\plugins\voice-glossary\main.ts`；第 46023 行 `Using cached compilation: C:\Users\17480\AppData\Roaming\alma\plugin-cache\27ca1347ca529964.mjs`；第 46065–46069 行注册 5 个命令；第 46070 行 `[Plugins] Plugin activated: Alma 语音术语库`，**无 error 行**。该激活块与 14:55:54–14:55:55 的启动/请求行交错（Node 段日志无逐行时间戳，只能据相邻带时间戳的行推断），即**服务就绪后约 1 秒内**插件已完成激活 |
| 06:56:09–06:56:10（14:56:09）检查点 | 启动后约 **23 秒**、后端就绪后约 **15 秒**（`native.log` 第 46477 行 `2026-12-27T06:56:10.742Z GET /api/plugins/ui-host` 与这次检查对得上）：`GET /api/settings` → `whisper.provider=openai-compatible`、`speechProviders['openai-compatible'].baseUrl=http://127.0.0.1:23901`、`apiKey` 长度 64；`GET /api/plugins/voice-glossary` → `status=enabled`、`featureEnabled=true`、快照存在（含 `whisper`/`openaiCompatible`/`capturedAt`）；`GET http://127.0.0.1:23901/healthz` → **200** `{"ok":true,"featureEnabled":true,"state":"enhanced","glossary":"ok","upstream":"dashscope"}`；`GET /api/plugins/ui-host` 状态栏文案 = **术语库增强** |
| 06:56:25.645Z（14:56:25）T1 转写（付费 1 次） | `POST /api/speech/transcribe?language=zh` + `spikes/spike3/T1.wav` 裸字节 → **200**，2249 毫秒，文本「帮我核对一下Magpie和Alma的配置，再通知祺元、洛柯和璇枢明天上午10点开会。」，Magpie/Alma/祺元/洛柯/璇枢 **5/5 命中**。`voice-glossary.log` 第 15 行：`ts 06:56:25.645Z, audioMs 9075, model qwen-audio-3.1-asr-flash, tier enhanced, hotwords 5, superHotwords 1, localMs 2242, upstreamMs 2238, inputTokens 129, outputTokens 28, degraded false, errorCode null, upstream dashscope, durationSeconds 9, audioTokens null` |
| 06:56:32.901Z（14:56:32）停用命令 | `native.log` 第 46600–46601 行：`proxy POST /api/plugins/execute-command` + `2026-12-27T06:56:32.901Z POST /api/plugins/execute-command`（`voice-glossary.disable`）→ 返回 `{"ok":true,"restored":true,"settingsRestored":true,"warning":null}`；回读 `whisper.provider=dashscope`、`openai-compatible=null`、`dashscope.apiKey` 长 115 未变、插件 `featureEnabled=false`、快照 `null`、23901 连接被拒、状态栏回 `未启用` |

**结论与判据对照**：重启后热词增强链路自动恢复（`provider`/`baseUrl`/本地 token/快照/端口/状态栏全在，且不是靠任何命令触发，纯随启动自恢复），转写命中 5/5，符合 AC7。时间口径如实说明：**只记录了一个检查点**——启动后约 23 秒、**后端就绪后约 15 秒**；插件激活日志在服务就绪后数秒内、无 error；未做秒级轮询，因此「15 秒内」是按「后端就绪 → 生效检查点」这个口径成立的，严格意义上的秒级上界未测。

**启动竞态修复 `c3ae082` 在真机重启中生效**：重启后不再出现上午那种「错误：读不到 Alma 设置」状态——`native.log` 里 `[Plugin:voice-glossary] 激活时读不到 Alma 设置` 共出现 5 次，全部在旧进程中（第 1568、2381、2673、2888、3179 行），**本次重启（第 45930 行之后）0 次**，也没有「启动期复查仍读不到 Alma 设置」的 warn；状态栏文案是 `术语库增强` 而不是错误文案。复核时插件与仓库 `HEAD=c3ae082` 逐字节一致，缓存 bundle `27ca1347ca529964.mjs` 里能找到该修复的日志字符串，`node --test tests/` 125 项全绿（含 6 项启动竞态回归）。

**上午那轮已有的代理验证仍然成立**：`refresh` 同样走 `dispose → activate`，`activate` 的 `featureEnabled=true` 分支被完整执行——先绑端口、自检 `GET /healthz`（不调上游、不花钱）、`PUT` 对齐、回读确认，随后状态栏 `术语库增强`、`/healthz` 通过、转写 5/5 命中（见 AC5 的 B2 段）。它现在只作为补充证据，AC7 的正式结论来自上面这次真机冷启动。

### AC8 —— 端口被占用时启用命令失败（通过）

做法（`ac8.mjs`）：在验收进程里用 `node:http` 占住 `127.0.0.1:23901`（占位服务记录到自己 0 个请求），保持 `featureEnabled=false` 的干净现场，然后执行 `voice-glossary.enable`。

| 观察项 | 值 |
| --- | --- |
| 命令返回 | HTTP 200，**13 毫秒**，`{"success":true,"result":{"ok":false,"reason":"EADDRINUSE","outcome":"untouched"}}` |
| 设置 | 启用前与启用后逐字段相同（`whisper` 一致，`openai-compatible` 仍为 `null`，`dashscope` 一致） |
| 通知正文（来自 `plugin_notification_show` ws 广播） | 「启用失败：端口 23901 被占用。语音识别保持原通道；如需手动恢复，在 Alma 语音设置里把识别通道切回 dashscope。」（type=error） |
| 状态栏 | `错误：端口 23901 被占用`；tooltip `错误：端口 23901 被占用\n原因：端口 23901 被占用\n上游：百炼\n日志：…` |
| 占位服务收到的请求 | 0 次（没有把 `baseUrl` 指向身份不明的端口） |
| 付费调用 | 0（绑定失败发生在第 4 步，早于第 5 步的上游连通校验） |

通知正文的两个来源都拿到了：ws 广播的 `plugin_notification_show`，以及状态栏项文本。证据 `ac8-out.json`。
另外观察到：该错误态在之后一次成功启用后被清除（状态栏回到 `术语库增强`、tooltip 也回到正常内容），符合设计的清除规则。

### AC9 —— 哨兵与日志内容（部分通过）

**真实路径（可做，全部干净）**：用 `scan.mjs` 在内存里取到百炼密钥（115 字符）、本地 token（64 位十六进制）后，对下列文件逐一做「包含判定」，只输出布尔值与计数，不输出任何密钥内容：

| 文件 | 字节 | 含百炼密钥 | 含本地 token | 含 `帮我核对`（转写文本） | 含 `UklGR`（base64 音频头） | 含 `input_audio` | 全文件 `sk-` 出现次数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `~/.config/alma/voice-glossary/glossary.json` | 538 | 否 | 否 | 否 | 否 | 否 | 0 |
| `~/.config/alma/voice-glossary/logs/voice-glossary.log` | 3357 | 否 | 否 | 否 | 否 | 否 | 0 |
| `~/.config/alma/voice-glossary/exports/glossary-20261227T035235Z.json` | 538 | 否 | 否 | 否 | 否 | 否 | 0 |
| `%APPDATA%\alma\logs\native.log`（服务端控制台日志） | 12053795 | 否 | 否 | 否 | 否 | 否 | 0 |

插件 logger 输出（`native.log` 里 `[Plugin:voice-glossary]` 的行，共取最近 30 条，脱敏后核对）只有生命周期文本：`Activ[at]ing/Deactivating plugin`、`Registered/Unregistered command`、`已停用并释放资源`、`启动对齐：whisper.provider 由 dashscope 改为 openai-compatible`——没有密钥、token、词条内容、音频或转写文本。插件私有设置里的快照只含 `whisper` 子树与 `openaiCompatible`（`baseUrl` + 本地 token），不含百炼密钥；设置快照本身也没有被写进任何日志文件。

**未验证部分**：`DASHSCOPE_API_KEY=sk-sentinel-voice-glossary` 的哨兵测试与桩上游（同 AC4，需重启 Alma）。单测覆盖（22 项全绿）：`server-pipeline.test.ts` 断言日志不含测试密钥（`raw.includes(TEST_API_KEY) === false`）、不含 `帮我核对`、不含 `Magpie`、不含 `input_audio`；`main.test.ts` 断言编排日志不含百炼密钥与本地 token；401 响应回显密钥时被 `redactSummary` 脱敏成 `<redacted>`。

### AC10 —— 请求体校验与截断（部分通过）

**运行时证据（免费，全部来自真实插件进程）**

| 场景 | 输入 | 观察结果（`ac10-out.json`） |
| --- | --- | --- |
| 非法权重被拒绝保存 | 面板 `add` 权重 100 / 0 / 4.5 | 回执依次为「权重必须是 1～5 的整数」，`glossary.json` 逐字节未变 |
| 超长词条被拒绝保存 | 16 个汉字 | 回执「术语不得超过 15 个字符」，文件未变 |
| ASCII 片段过多被拒绝保存 | 8 个空格分隔片段 | 回执「纯 ASCII 术语不得超过 7 个片段」，文件未变 |
| 空术语 / 重复术语 | 空白 / `Magpie` | 「术语为空」/「术语「Magpie」已存在」，文件未变 |
| 2100 条启用词条 | 外部写入 60 条 `superHot` + 2040 条普通（权重 5×1000、4×1000、1×40） | 面板状态 `total=2100, hotwords=2000, superHotwords=50, dropped=100` |
| 额外 2 条违规词条（外部编辑器写入） | 超长词条 + 权重 100 | `skipped=2`，`hotwords`/`superHotwords`/`dropped` 仍为 2000/50/100 |
| 停用词条不占额度 | AC3 里停用 `祺元` | 转写日志 `hotwords` 5→4、`superHotwords` 1→0（AC3 证据） |

`hotwords`、`superHotwords`、`dropped` 三个计数由 `buildVocabulary` 计算，和转写流水线是同一条读盘+截断代码路径；截断顺序本身（先超级热词前 50、再按权重降序同权重按文件顺序补到 2000）由单测 `tests/glossary.test.ts::buildVocabulary：总热词上限 2000，超级热词优先占位，权重低的先被截断` 断言（60 超级 + 2040 普通 + 1 条权重 1 → 键数 2000、权重 50 的键恰好 50、权重 1 的条目被丢弃、`truncated` 计数正确），另有「超级热词按文件顺序只取前 50 个」「停用词条不进入 vocabulary 也不占额度」「重复术语只保留先出现的一条」等用例。

**未验证部分**：AC10 原文要求「用桩上游检查收到的请求体」。本轮拿不到真实请求体（同 AC4 的 env 限制）。单测覆盖：`server-pipeline.test.ts` 的「主链路 200 注入 vocabulary」断言桩收到的 `parameters.vocabulary` 键值与权重；「空词库时不带 vocabulary 字段」断言零启用时整字段省略；「主链路 500 降级…降级请求不带热词」断言降级请求体没有热词字段。

### AC11 —— 导出再导入 / 损坏 JSON（通过）

1. 导出命令 `voice-glossary.export`：返回 `{ok:true, path:"…\exports\glossary-20261227T035235Z.json", entries:5}`，通知「已导出 5 条术语到 …\glossary-20261227T035235Z.json」，导出内容为 5 条且字段（`term`/`weight`/`superHot`/`enabled`）与磁盘一致。证据 `ac11-export.json`。
2. 真往返：面板 `remove` 逐条删空（回执 5 条「已删除…」，`total` 依次 4/3/2/1/0，磁盘变成 `{"version":1,"entries":[]}`）→ 面板 `import` 导入上面的导出文件 → 磁盘内容与验收前的 `glossary.json` **逐字节相同**（`roundTripEqual=true`）。面板状态 `total=5, hotwords=5, superHotwords=1, skipped=0, dropped=0`。证据 `ac11-out.json`。
3. 重复导入同一份文件（命令路径）：返回 `{ok:true, added:0, deduped:5, skipped:0, repaired:0}`，通知「导入完成：新增 0 条，去重 5 条，跳过 0 条，修正权重 0 条。」（追加合并语义，与设计一致）证据 `import-again-out.json`。
4. 损坏 JSON（临时文件 `entries` 中途截断）→ 面板 `import` 与命令 `voice-glossary.import` 都被拒绝：返回 `{ok:false, error:"导入文件不是合法 JSON"}`，通知「导入失败：导入文件不是合法 JSON」，`glossary.json` 逐字节未变。
5. `version: 2` 的结构不符文件、以及不存在的路径同样被拒绝，词库未变。

---

## 付费调用清单（真实百炼，共 17 次）

上午那轮 15 次（#1–#15），下午 AC7 真机复验 2 次（#16–#17）。下午复验本身没有新增调用：「启用前置校验」是用户为复验准备现场执行启用命令时的 1 次，#17 是 AC7 的 T1 转写 1 次；本轮我的只读复核（`/api/health`、`/api/settings`、`/api/plugins/voice-glossary`、`/api/plugins/ui-host`、`/healthz` 探测、读日志）**0 次**付费。

| # | 触发 | 时刻（UTC） | 链路 | 依据 | 计费 |
| --- | --- | --- | --- | --- | --- |
| 1 | 启用命令 #1 前置连通校验 | 03:51:00 | 主链路（1 秒静音 WAV） | 日志第 4 行 `event=enableCheck, errorCode=400` | ✔ |
| 2–4 | AC1 增强组 T1 ×3 | 03:51:11–12 | 主链路，5 热词 | 日志第 5–7 行 | ✔ |
| 5 | AC3 外部编辑后转写 | 03:51:30 | 主链路，4 热词 | 日志第 8 行 | ✔ |
| 6 | AC2 面板新增后转写 | 03:51:50 | 主链路，5 热词 | 日志第 9 行 | ✔ |
| 7–9 | AC1 停用组 T1 ×3 | ≈03:52:1x | Alma 的 dashscope 通道（`qwen3-asr-flash`） | 无插件日志（未启用） | ✔ |
| 10 | 启用命令 #2 前置校验 | 03:54:07 | 主链路 | 日志第 10 行 | ✔ |
| 11 | refresh → 停用后转写 | ≈03:54:2x | dashscope 通道 | 无插件日志 | ✔ |
| 12 | 启用命令 #3 前置校验 | 03:54:51 | 主链路 | 日志第 11 行 | ✔ |
| 13 | 停用 → 再启用后转写（B1 回归） | 03:54:55 | 主链路，5 热词 | 日志第 12 行 | ✔ |
| 14 | 停用插件后转写（AC6） | ≈03:55:0x | dashscope 通道 | 无插件日志 | ✔ |
| 15 | 重新启用插件后转写（AC6） | 03:55:37 | 主链路，5 热词 | 日志第 13 行 | ✔ |
| 16 | 启用命令前置校验（下午复验准备现场） | 06:33:18（14:33 本地） | 主链路（1 秒静音 WAV，上游 400 `ASR_RESPONSE_HAVE_NO_WORDS`，按设计属连通通过） | 日志第 14 行 | ✔ |
| 17 | AC7 重启后 T1 转写 | 06:56:25（14:56 本地） | 主链路，5 热词（`tier=enhanced, hotwords=5, superHotwords=1`） | 日志第 15 行 | ✔ |

- 日志行号指 `~/.config/alma/voice-glossary/logs/voice-glossary.log` 当前的 15 行（第 1–3 行是验收开始前就存在的历史行；第 14–15 行是下午复验新增）。
- 成本估算（按实测 3 的单价）：**8 次**增强调用（9 秒音频、5 热词，input≈129、output≈28 tokens）合计 ≲ 0.0006 美元；**4 次**启用校验返回 400（1 秒静音）成本可忽略；5 次 `qwen3-asr-flash` 调用按实测 3 的 0.000288 美元/次 ≈ 0.0014 美元。**总计 ≲ 0.002 美元（约 0.015 元）**，17 次 / 25 次上限。
- 未产生付费调用的操作：`GET /api/plugins/ui-host`、面板消息（refresh/add/update/remove/import/export）、导出、导入、`POST /api/plugins/refresh`（只绑端口 + `GET /healthz`）、插件停用/启用（`activate` 只做 `GET /healthz`）、AC8 端口冲突（绑定失败即止）、AC10 的 2100 条截断检查。

---

## 未验证项与人工步骤

> **2026-12-27 下午更新**：AC7 已在真机重启复验中通过，**从本清单移除**（证据与时间见 AC7 小节）。剩下未验证的只有下面 3 类，都不影响现状下的 AC 通过结论。若以后想让 AC7 的「15 秒上界」变成严格测量，可在某次重启时做秒级轮询（每 1–2 秒探一次 `/healthz` 与状态栏文案，记下首次回到 `enhanced`/`术语库增强` 的时刻），这属于加固而非补齐。

1. **AC4 / AC9 哨兵 / AC10 请求体（受 `ALMA_VOICE_GLOSSARY_UPSTREAM` 与 `DASHSCOPE_API_KEY` 限制）**——需在**重启 Alma 前**设好环境变量：
   - 写一个只绑 `127.0.0.1:<port>` 的桩服务：按请求体 `model` 分流——`qwen-audio-3.1-asr-flash` 返回 500（AC4 第一段）、`qwen3-asr-flash` 返回 200 与一段文本；把收到的 `parameters.vocabulary` 原样落盘（AC10）。
   - 关闭 Alma，设置 `ALMA_VOICE_GLOSSARY_UPSTREAM=http://127.0.0.1:<port>`（AC9 另加 `DASHSCOPE_API_KEY=sk-sentinel-voice-glossary`），重新启动 Alma，再执行启用命令。
   - 期望：状态栏 tooltip 追加「（测试上游）」、日志 `upstream=stub`；桩 500 → 转写返回非空文本且状态栏 `直连降级（无热词）`；桩改 401 → 本地返回非 2xx、日志 `errorCode=401`、不返回空文本；检索术语库/日志/`native.log` 找不到 `sk-sentinel-voice-glossary`；检查桩落盘的 `vocabulary` 键数 ≤ 2000、值为 50 的键 ≤ 50。
   - 收尾：删掉环境变量再启动 Alma，确认日志 `upstream=dashscope`。
2. **AC2 的 T2 资产**——需要合成或提供一段朗读含 `Magpie` 的 16 kHz 单声道 WAV，并先确认 `qwen3-asr-flash` 基线把它转写成 `make pie`，然后按 AC2 原文重跑：面板新增 `Magpie`（权重 4）→ 不重启 → 转写 → 文本含 `Magpie`。
3. **桌面端人工项**（本轮用 ws 宿主通道驱动面板消息，等价于面板按钮发出的消息，但没有真人点过界面）：在 Alma 桌面端打开术语库面板，人工核对增删改、权重下拉、超级热词开关、启用开关、导入路径输入框、损坏横幅、超过 500 条时的提示、状态栏四态与 tooltip；同时顺手记录桌面客户端 5 项待实测（`PUT /api/settings` 生效延迟、是否强制 `apiKey` 非空、客户端单次转写超时、真实录音格式与请求头、正常退出是否调用 `dispose`）——这 5 项原来跟在 AC7 的人工步骤后面，AC7 通过后仍属未验证，一并挪到这里。

---

## 发现的问题

没有发现阻断级或功能缺陷（round 1 的 B1/B2、round 2 的 N1 都已在真实进程里做过回归；round 3 的启动竞态修复 `c3ae082` 已在 2026-12-27 下午的真机重启里生效——重启后 0 次「读不到 Alma 设置」，见 AC7）。下午复验未发现新问题。以下是三条观察，均不影响 AC 结论，**未修改任何代码**：

1. **Nit（日志口径易误读）** 启用前置校验用的是内置 1 秒静音 WAV，上游对它返回 400 `ASR_RESPONSE_HAVE_NO_WORDS`；按设计「其他 4xx 视为连通通过」，启用成功，但元数据日志里这一次成功校验记的是 `errorCode: 400`。
   - 复现：任意一次成功启用后看 `logs/voice-glossary.log` 的 `event=enableCheck` 行（第 4、10、11 行以及下午复验的第 14 行都是 `errorCode:400`）。
   - 影响：只看日志的人（或按 `errorCode` 非空的判据）会把成功启用读成失败；建议在技术设计日志表里写明「enableCheck 的 errorCode 是上游原始状态码，400 属正常通过路径」，或给该行加 `passed:true`。（严重级别：Nit）
2. **Nit（状态栏 tooltip 一帧滞后）** 启用成功时，状态栏先广播 `text=术语库增强` 但 tooltip 仍是上一次的错误文案，下一次广播才同步成正常 tooltip。
   - 复现：先制造一次端口冲突（状态栏 `错误：端口 23901 被占用`），再正常启用；`plugin_statusbar_update` 的第一次广播里 `text` 与 `tooltip` 不一致。
   - 影响：瞬时视觉不一致，一个广播周期内自愈。（严重级别：Nit）
3. **观察（面板内没有操作回执）** 面板里点「导入」「导出」「启用」「停用」后，面板内的 feedback 条不显示任何结果：这些路径只 `postMessage(state)`，结果文本只走 Alma 通知（`panel.html` 只渲染 `type:"feedback"`）。PRD 与技术设计把结果归到通知，所以不算违背设计，但用户若错过通知，面板看起来像没反应。
   - 复现：通过面板消息发 `{"type":"import","path":"…坏文件…"}`，回执里只有 `state`、没有 `feedback`；同一操作走命令路径时返回体与通知都正确。
   - 严重级别：Minor（体验），不影响功能与验收判据。

---

## 结束状态校验

验收结束时（`state-final.json`，UTC 03:56:57）与验收开始时的基线逐项比对：

| 检查项 | 验收前 | 验收后 | 结论 |
| --- | --- | --- | --- |
| `whisper.provider` | `dashscope` | `dashscope` | 一致 |
| `whisper` 其余字段 | `{enabled:true, model:"small", language:"zh"}` | 同 | 一致 |
| `speechProviders['openai-compatible']` | `null` | `null` | 一致 |
| `speechProviders.dashscope` | 未改动 | 逐字段相等 | 一致 |
| 插件状态 | `enabled` | `enabled` | 未停用插件（保持已安装且启用状态） |
| `featureEnabled` | `false` | `false` | 一致（增强已停止） |
| `settingsSnapshot` | `null` | `null` | 一致 |
| 本地 token | 64 字符 | 同一个 64 字符 | 未重新生成 |
| 23901 端口 | 未监听 | 未监听 | 一致 |
| `/healthz` | 不可达 | 不可达 | 一致 |
| 状态栏 | `未启用` | `未启用` | 一致 |
| `glossary.json` | 5 条，sha16 `d35aa31006466200` | 5 条，与验收前备份**逐字节相同** | 一致 |
| `exports/` | 空 | 空（AC11 产生的导出文件已删除，内容已记录在 AC11 证据里） | 一致 |
| 插件目录 | 9 个文件 | 9 个文件，与仓库字节一致，无多余文件 | 一致 |
| 元数据日志 | 3 行 / 646 字节 | 13 行 / 3357 字节 | **未回滚**：新增的 10 行是本次验收真实产生的元数据记录（含 3 次启用校验与 7 次增强转写），保留作为证据；如需恢复原状，删掉第 4–13 行即可（下午复验又追加了第 14–15 行，见下表） |

上午那轮未重启、未退出、未 kill Alma（下午的 0.4.3125 重启是用户自己做的，见下一小节）；全程未触碰 Magpie；未使用任何 OpenAI/GPT/Codex 服务；未改任何源码与既有文档；未 commit。仓库只新增本文件。验收过程中的临时文件（脚本、抓取的状态、损坏 JSON 样本、原始 `glossary.json` 备份）都在 `C:\Users\17480\AppData\Local\Temp\vg-verify\` 与系统临时目录，未进仓库。

### 2026-12-27 下午复验后的结束状态（只读复核，UTC 06:57–06:59）

Alma 这次是**用户**升级并重启的（0.4.3077 → 0.4.3125，14:55:46 启动，pid 22408），本轮我没有重启它；复验收尾由主控执行了 `voice-glossary.disable`，我随后只读复核（证据 `recheck-ac7.json`、`recheck-ac7.mjs`）：

| 检查项 | 值 | 结论 |
| --- | --- | --- |
| Alma | `0.4.3125`（`/api/health` → `version=0.4.3125, goVersion=0.4.3125`，pid 22408）运行中 | 复验后未再重启 |
| `whisper.provider` | `dashscope`（`whisper={enabled:true, model:"small", language:"zh"}`） | 与验收前一致 |
| `speechProviders['openai-compatible']` | `null` | 与验收前一致 |
| `speechProviders.dashscope` | 键 `apiKey`/`sttModel`/`region`，`apiKey` 长 115（未变，未打印） | 一致 |
| 插件 | `status=enabled`，`featureEnabled=false`，`settingsSnapshot=null`，`localToken` 仍在 | 保持已安装且增强已停 |
| 23901 | `/healthz` → `ECONNREFUSED` | 不监听 |
| 状态栏 | `未启用`（tooltip：`未启用\n上游：百炼\n日志：…\logs\voice-glossary.log`） | 与验收前一致 |
| `glossary.json` | 5 条（Magpie/Alma/祺元(superHot)/洛柯/璇枢，权重 4 全启用），sha16 `d35aa31006466200` | 与验收前**逐字节相同** |
| `exports/` | 空 | 干净 |
| 插件目录 | 9 个文件，与仓库 `HEAD=c3ae082` 逐字节一致 | 干净 |
| 元数据日志 | 15 行 / 3840 字节 | 第 14 行为启用校验（06:33:18）、第 15 行为 AC7 的 T1 转写（06:56:25），均为本次复验真实元数据，按证据保留 |

复验轮未新增任何垃圾文件：`%TEMP%\vg-verify\` 只多了 `recheck-ac7.mjs` 与 `recheck-ac7.json`；仓库只改本文件。

## 证据目录索引

`C:\Users\17480\AppData\Local\Temp\vg-verify\`：

- 状态快照：`baseline.json`、`state-after-enable1.json`、`state-after-disable1.json`、`state-after-enable2.json`、`state-after-refresh.json`、`state-after-disable-refresh.json`、`state-before-plugin-disable.json`、`state-after-plugin-disable.json`、`state-after-plugin-enable.json`、`state-final.json`
- 命令与通知：`enable1.json`、`enable2.json`、`enable3.json`、`disable1.json`、`disable2-after-refresh.json`、`disable3-final.json`、`plugin-disable.json`、`plugin-enable.json`、`ac8-out.json`
- 转写：`ac1-enhanced.json`、`ac1-disabled.json`、`ac3.json`、`ac2.json`、`ac2-add.json`、`ac5-refresh-disable.json`、`ac5-reenable.json`、`ac6.json`、`ac6-b.json`
- 面板与术语库：`ac11-export.json`、`ac11-out.json`、`import-corrupt-out.json`、`import-again-out.json`、`ac10-out.json`、`glossary-original.json`（验收前词库原文）
- 安全扫描：`scan-out.json`
- 下午复验（AC7，只读）：`recheck-ac7.json`（当前设置/插件状态/`/healthz` 的脱敏快照）
- 脚本（可复跑）：`state.mjs`、`cmd.mjs`、`watch-cmd.mjs`、`transcribe.mjs`、`panel.mjs`、`plugin-op.mjs`、`cmp-install.mjs`、`ac8.mjs`、`ac11.mjs`、`ac10-panel.mjs`、`ac3-edit.mjs`、`restore-glossary.mjs`、`scan.mjs`、`lib.mjs`、`recheck-ac7.mjs`

AC7 复验的原始证据不在证据目录，而在 Alma 自己的日志里（均由本轮只读复核）：`%APPDATA%\alma\lifecycle.log`（06:53:27 quit / 06:55:46 launch pid=22408 v=0.4.3125）、`%APPDATA%\alma\logs\native.log`（第 45958、45961、45976、46021–46023、46026、46065–46070、46477、46600–46601 行）、`~/.config/alma/voice-glossary/logs/voice-glossary.log`（第 14、15 行）。
