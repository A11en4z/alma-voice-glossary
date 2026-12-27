# 运行时验收报告 —— Alma 语音术语库插件（vibe-verify）

> **v2 增量（易听成写法与候选词推荐，AC12–AC17）的运行时验收见文末「v2 增量运行时验收」章节**（2026-12-27 下午，Alma 0.4.3125，`HEAD=60f22e5`）。上文 v1 的结论与证据未改动。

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

---

# v2 增量运行时验收（AC12–AC17）

- 验收对象：`plugin/` 的 v2 增量（新增 `heard-fix.ts`、`candidates.ts`、`suggest.ts`，改动 `glossary.ts` / `server.ts` / `main.ts` / `panel.html` / `state.ts` / `upstream.ts` / `constants.ts`），仓库 `HEAD=60f22e5`（含 `docs/review-v2-AlmaVoiceGlossary.md` 的 Minor 1–5 与 Nit 修复）
- 验收时间：2026-12-27 16:17 – 16:23（Asia/Shanghai），对应 UTC `08:17–08:23`
- 依据：`docs/PRD-AlmaVoiceGlossary-MVP.md` 的「v2 增量」整节与 AC12–AC17、`docs/TechDesign-AlmaVoiceGlossary-MVP.md` 的「## v2 增量设计」、`docs/review-v2-AlmaVoiceGlossary.md`
- 驱动方式：Alma 的 `/ws/plugins` 宿主通道（`plugin_panel_message`，面板 id `voice-glossary:glossary`，与面板按钮发出的消息等价）+ `POST /api/plugins/execute-command` + `POST /api/speech/transcribe`（裸字节 + `Content-Type: audio/wav`）。脚本与证据在 `C:\Users\17480\AppData\Local\Temp\vg-verify2\`（下称 v2 证据目录），仓库只改本文件
- 本轮未重启/未退出/未 kill Alma，未改动 Magpie，未使用任何 OpenAI/GPT/Codex 服务，未改任何源码与设计/审查文档，未 commit

## 环境与版本（v2 轮）

| 项 | 值 |
| --- | --- |
| Alma | **0.4.3125** 运行中（`GET /api/health` → `version=0.4.3125, goVersion=0.4.3125`），`http://127.0.0.1:23001`；本轮全程未重启 |
| 运行时 | Node v24.24.0（验收脚本），Git Bash（本机 shell） |
| 仓库 | `HEAD=60f22e5`，工作区干净（`git status --porcelain` 为空），本轮只改本文件 |
| 插件 | `voice-glossary` 0.1.0，`status=enabled`、`source=global`；已安装目录 **12 个文件**（v1 的 9 个 + v2 新增 `heard-fix.ts`、`candidates.ts`、`suggest.ts`）与仓库 `HEAD=60f22e5` **逐字节一致**，无多余文件 |
| 运行中的编译产物 | 本轮**没有**调用 `POST /api/plugins/refresh`；`native.log` 第 60961–60972 行显示 16:14（本地）编译 `main.ts` → `%APPDATA%\alma\plugin-cache\f6d19fb9890496ad.mjs` 并激活、注册 5 个命令、无 error。v2 行为在运行时全部观察到（AC12–AC17），说明跑的确实是 `HEAD=60f22e5` 的版本 |
| 固定测试音频 T1 | `spikes/spike3/T1.wav`，290446 字节，sha16 `c495ce4e31037dc0`（与 v1 记录一致） |
| 验收开始时的现场 | `whisper.provider=dashscope`、`speechProviders['openai-compatible']=null`、`dashscope.apiKey` 长 115（未变、未打印）、`featureEnabled=false`、快照 `null`、`localToken` 64 位（未打印）、23901 未监听、状态栏 `未启用`、`glossary.json` **2 条**（`Magpie`、`Alma`，weight 4、superHot false、enabled true），242 字节，sha16 `c174ddafc05597e1`；`candidates.json` 与 `glossary-dismissed.json` **不存在**；`exports/` 空；元数据日志 15 行 3840 字节；插件私有设置只有 `localToken`/`settingsSnapshot`/`featureEnabled` 三个键 |
| 真实百炼付费调用 | 本轮 **7 次计费调用**（1 次启用前置校验 + 3 次增强转写 + 3 次 `qwen-flash` 候选提取），累计 17 → **24 次**；本轮估算成本 ≲ 0.0005 美元，累计 ≲ 0.0025 美元（明细见「v2 付费调用清单」） |

密钥、本地 token、设置快照一律不打印：所有读设置的脚本只输出字段名与长度（`openaiCompatible: {baseUrl, keys, apiKeyLen}`）。取证脚本首版曾把 `speechProviders['openai-compatible'].apiKey` 写进一个临时 JSON（未进仓库），当场改成只留长度并复查临时目录里已无 64 位十六进制串；本报告不记录该值。

---

## Setup checked（v2 轮）

| 检查项 | 方法 | 结论 |
| --- | --- | --- |
| 面板消息通道 | `lib2.mjs` 的 `panelSend()`：连 `ws://127.0.0.1:23001/ws/plugins`，发 `{"type":"plugin_panel_message","data":{"id":"voice-glossary:glossary","message":{…}}}`，收 `plugin_panel_message` 里的 `state` / `feedback` | 收发正常；本轮所有面板操作（add/update/remove/import/export/refresh/candidateAdd/candidateDismiss/setHeardFixEnabled/setSuggestEnabled）都走这条通道 |
| 宿主下发的面板 HTML | 连 ws 收 `plugin_panels_update`（证据 `panel-html.json`） | 面板 `voice-glossary:glossary` 标题「语音术语库」，`htmlLen=21741`；v2 标记全部存在：`可能被识别成：`、`候选词条`、`加入所选`、`忽略所选`、`用易听成写法纠正转写文本`、`转写后自动推荐候选词`、`heard-fix-enabled`、`suggest-enabled`（说明宿主下发给桌面端的是 v2 版 `panel.html`） |
| 面板状态字段 | `state` 消息（证据 `baseline.json`、`ac12-out.json`、`ac14`/`t1`–`t3` 各步） | `glossary.entries[]` 带 `heard` 与 `note`；`candidates{total,shown,corrupt,reason,entries[{name,note,heard,count,lastSeen}]}`；`settings{suggestEnabled,heardFixEnabled}`；`limits` 不变 |
| 旧格式术语库读盘 | 验收开始时的 `glossary.json`（2 条，**无** `heard`/`note` 字段）→ 面板 `refresh` | `state.glossary`：`total=2, skipped=0, hotwords=2, superHotwords=0, dropped=0`，两条的 `heard: []`、`note: ""` → 旧格式读盘正常 |
| 验收脚本与临时数据位置 | 全部写在 `%TEMP%\vg-verify2\` | 仓库只改本文件 |

## Build checked（v2 轮）

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 全量单测 | `node --test tests/`（仓库根目录，`HEAD=60f22e5`） | **202 项全部通过**，0 失败、0 跳过、0 取消，耗时 7.09 秒（v1 的 125 项语义未变，v2 新增 77 项：`heard-fix.test.ts`、`candidates.test.ts`、`suggest.test.ts` 与 `glossary`/`server-pipeline`/`main` 的 v2 用例） |
| 已安装目录与仓库是否一致 | 自写只读脚本逐文件 sha256 比对（不运行 `install.mjs`、不改任何文件；证据 `recheck-v2.json`） | 12 个文件全部一致：`main.ts` `ccb43060c97cfe7a`、`panel.html` `d2e475bf5b264b14`、`heard-fix.ts` `2eb4369f4f83c732`、`candidates.ts` `9a3b84ad39ca8589`、`suggest.ts` `ce5c561e32c2f3f7`、`glossary.ts` `84e9f0725bdf915b`、`server.ts` `a4cf40bbbf4a45f5`、`constants.ts` `2cbf20eba9420901`、`state.ts` `8fdc89acf170dec3`、`upstream.ts` `3fb6139bed6440c2`、`settings-bridge.ts` `f91c3e0370f3b4a4`、`manifest.json` `49f19c3caec83fb0`；无仓库之外的多余文件 |
| Typecheck / Lint / Build | 仓库仍无对应脚本（`agent_docs/testing.md`）；TS 由 Alma 内置 Bun 编译 | 无脚本可跑；本轮**未** refresh，运行时用的就是 16:14 编译好的 `f6d19fb9890496ad.mjs` |

---

## Behavior checked（AC12–AC17）

### 结论一览

三条增强转写的实际输出（决定 AC13/AC14 的判据，付费 3 次）：

| 轮次 | 当时的词库 | 返回文本 | 日志 `hotwords` / `fixed` |
| --- | --- | --- | --- |
| t1（08:18:38） | 2 条（Magpie、Alma） | 帮我核对一下Magpie和Alma的配置，再通知**淇元**、**洛科**和**玄殊**明天上午10点开会。 | 2 / 0 |
| t2（08:19:18） | 4 条（+候选加入的 淇元、+测试词条 洛轲） | …再通知**淇元**、**洛轲**和**玄殊**明天上午10点开会。 | 4 / 0 |
| t3（08:20:05） | 6 条（+测试词条 核信接口 heard=[玄殊]、+停用的 开会接口 heard=[开会]） | …再通知**淇元**、**洛轲**和**核信接口**明天上午10点开会。 | 5 / **1** |

| AC | 结论 | 证据要点 | 付费调用 |
| --- | --- | --- | --- |
| AC12 `heard`/`note` 面板、导出导入、旧格式、拒绝 | **通过** | 面板状态带出 `heard` 与 `note`；`heard` 改两项后文件两项；导出 JSON 含 `heard`（两项）与 `note`；删掉再导入同一份 JSON → `heard` 与 `note` 不丢；旧格式（无 `heard`）文件读盘正常且面板不显示该行（`heard: []`）；9 项 / 控制字符 / 超 15 字符 / 非数组 / 跨词条冲突五种提交均整次被拒、提示原因、`glossary.json` 不变 | 0 |
| AC13 易听成写法纠正 | **通过**（正向替换与「停用词条不替换」为运行时证据；「开关关闭不替换」与歧义规则为单测证据；桩形态受 env 限制未跑） | t3：`核信接口` heard `["玄殊"]` → 返回文本里 `玄殊` 变成 `核信接口`，日志 `fixed=1`、`heardSkipped=0`；同一轮里停用词条 `开会接口` heard `["开会"]` 的 `开会` 原样保留、不计入 `hotwords`（6 条词库 5 个热词）；日志只多 `fixed`/`heardSkipped` 两个计数字段、无文本 | 1（t3） |
| AC14 候选推荐与面板候选区 | **通过**（「忽略后不再推荐」与「带 `heard` 的候选加入」为单测证据） | 真实转写后 `candidates.json` 出现 3 条候选（淇元/洛科/玄殊，note、count、firstSeen/lastSeen），日志有 `event=suggest`（`model=qwen-flash`、`inputTokens=292`、`outputTokens=86`、`candidates=3`、`merged=3`）；`candidateAdd` 后 `glossary.json` 增加 `淇元`（权重 4、非超级热词、启用、带 `note`）且从候选移除，下一次转写 `hotwords` 2→4、文本出现 `淇元`；`candidateDismiss` 写 `glossary-dismissed.json` 并从候选与面板移除 | 3（t1 + 2 次文本模型） |
| AC15 候选隐私 | **通过**（真实路径；哨兵密钥同 v1 受 env 限制） | `candidates.json` 只有 `name`/`note`/`heard`/`count`/`firstSeen`/`lastSeen` 六个字段、225 字节；T1 原文特征词（帮我、核对、配置、通知、开会、明天、上午）与整句「帮我核对」在候选文件、元数据日志、导出文件、插件 logger 输出里 0 命中；`native.log` 里没有真实百炼密钥、本地 token 与哨兵串 | 0 |
| AC16 候选失败不拖累转写 | **部分通过** | 运行时：t3 的 `event=suggest` 是**失败态**（`errorCode="empty"`，模型只回 1 个输出 token，`candidates=0`），同一次转写仍 200 返回文本、转写日志 `tier=enhanced`/`errorCode=null`；日志字段路径完整。500/超时/非法 JSON 与「关掉开关后不发请求」为单测证据（`main.test.ts`、`suggest.test.ts`） | 0（失败那次已计入 t3 的文本模型调用） |
| AC17 上限、去重、忽略 | **部分通过** | 运行时：`玄殊` 第二次出现时 `count` 1→2、`firstSeen` 保留、`lastSeen` 更新；单次 3 条（≤5）；候选总数 3→2（加入）→1（忽略）；忽略名单落盘。单次 8 条只留 5 条、200 条淘汰最旧、忽略名单拦截为单测证据 | 0 |

v2 面板 UI 的真实渲染（「可能被识别成」行、候选区勾选与两个开关的回显）**未在桌面端人工核对**，只确认了宿主下发的 HTML 是 v2 版且面板状态消息携带全部字段（见「未验证项」）。

### AC12 —— `heard`/`note` 面板、导出导入与拒绝（通过，0 次付费）

1. **新增带 `heard` 与 `note` 的词条**：面板 `{"type":"add","term":"核信接口","weight":4,"superHot":false,"heard":["和信接口"],"note":"核对接口"}` → 回执 `已添加「核信接口」`；`glossary.json` 写入 `heard:["和信接口"]` 与 `note:"核对接口"`；面板 `state.glossary.entries` 里该条 `heard:["和信接口"]`、`note:"核对接口"`（这就是「可能被识别成：和信接口」的数据来源：`panel.html:388-390` 在 `heard.length > 0` 时渲染 `"可能被识别成：" + heard.join("、")`）。
2. **`heard` 改成两项**：面板 `update{term:"核信接口", heard:["和信接口","河信接口"]}` → `已更新「核信接口」`，文件里变成两项；随后 `voice-glossary.export` 导出的 JSON 里该条 `heard:["和信接口","河信接口"]`。
3. **`note` 截断（复核 review-v2 Minor 1 的修复）**：面板送 80 个字符的 `note` → 落盘与导出里都是 **60** 个字符。
4. **整次拒绝（文件不变，每次 `fileChanged=false`）**：
   - 9 项 `heard` → `易听成写法不得超过 8 项`
   - 含控制字符项 → `易听成写法：术语含控制字符`
   - 16 个字符的项 → `易听成写法：术语不得超过 15 个字符`
   - `heard` 不是数组（字符串）→ `易听成写法必须是字符串数组`
   - 跨词条冲突：`{"type":"add","term":"河西接口","heard":["和信接口"]}`（已被「核信接口」声明）→ `易听成写法「和信接口」已被词条「核信接口」声明`
5. **`heard` 项等于本词条术语**：`add{term:"测试术语甲", heard:["测试术语甲","测是术语甲"]}` → 落盘 `heard:["测是术语甲"]`（等于术语的项被剔除，与 PRD 口径一致）。
6. **导出含 `heard`**：`voice-glossary.export` → `{ok:true, path:"…\exports\glossary-20261227T081736Z.json", entries:3}`；导出文件的第 3 条带 `heard`（2 项）与 `note`（60 字）。
7. **导入同一份 JSON 后 `heard` 不丢**：面板 `remove「核信接口」`（文件回到 2 条）→ 面板 `import` 该导出文件 → `glossary.json` 第 3 条恢复为 `heard:["和信接口","河信接口"]` + `note`（60 字），面板状态同样带出。
8. **旧格式文件（无 `heard`）**：验收开始时磁盘上的 2 条旧格式词条读盘正常（`skipped=0`），面板状态 `heard: []`、`note: ""`；`panel.html:388` 的 `if (heard.length > 0)` 决定这种情况下不渲染「可能被识别成」这一行（源码证据；DOM 渲染见未验证项）。
9. 顺带确认 v1 已知观察仍在：面板 `import` 的回执只有 `state`、没有 `feedback`（见「发现的问题」第 3 条）。

### AC13 —— 易听成写法纠正（通过；1 次付费）

PRD AC13 用的是回环桩，本轮受 `ALMA_VOICE_GLOSSARY_UPSTREAM` 需重启 Alma 的限制跑不了桩，改成用**真实 ASR 输出**验证同一套语义：

1. **正向替换（t3，08:20:05，日志第 21 行）**：词库里加 `{"term":"核信接口","heard":["玄殊"]}`（`玄殊` 是 t1 真实转写文本里出现、且不是任何词条术语的错写）→ 返回文本 `…再通知淇元、洛轲和**核信接口**明天上午10点开会。`，日志 `fixed=1`、`heardSkipped=0`、`hotwords=5`。`玄殊` 在识别阶段没有热词可纠（它只是候选，不在词库），在返回前被 `heard` 精确替换改回正词，正是 PRD 决策七说的「识别后补充」。
2. **停用词条不参与替换（同一轮 t3）**：同时加了 `{"term":"开会接口","heard":["开会"],"enabled":false}`，文本里的 `开会` 原样保留（没有被改成 `开会接口`），面板 `hotwords` 为 5（6 条词库，停用的 1 条不计入）。`fixed` 仍只等于 1（只算了 `玄殊` 那一次）。
3. **`heard` 不进 `vocabulary`**：t3 词库 6 条（5 启用）+ `heard` 共 4 项（洛轲 2 项、核信接口 1 项、停用词条 1 项）→ 日志 `hotwords=5`，`heard` 没有占热词额度。
4. **日志只多计数字段**：转写日志新增 `fixed` 与 `heardSkipped`（都是数字），没有文本、没有词条内容。
5. **一次设计上的对照（t2，08:19:18）**：起初把 `heard` 设为上一轮文本里的错写 `洛科`、并把同音词 `洛轲` 加进词库，结果识别阶段的热词已经把它写成 `洛轲`，`heard` 没有可替换的目标（`fixed=0`）。记录这一点是因为它说明「热词先纠、`heard` 后补」的分工在真机上可观察。
6. **开关持久化**：面板 `setHeardFixEnabled false` → 回执 `已关闭用易听成写法纠正转写文本`，插件私有设置出现 `heardFixEnabled: false`；再 `true` → `已开启…`，值回到 `true`。
7. **未在真机复跑的分支（单测证据，202 项全绿）**：关掉开关后不替换（`server-pipeline.test.ts` 5 项新增用例、`main.test.ts`「开关关掉后文本原样返回」）；写法与任一词条术语相同、或被两个术语同时声明时不替换（`heard-fix.test.ts` 10 项）；ASCII 整词边界与大小写、重叠最长优先、一次扫描不二次替换（同上）。

### AC14 —— 候选推荐与面板候选区（通过；3 次付费）

1. **一次真实转写后的候选提取（t1，日志第 18 行）**：`{"event":"suggest","model":"qwen-flash","upstreamMs":786,"inputTokens":292,"outputTokens":86,"candidates":3,"merged":3,"errorCode":null,"upstream":"dashscope"}`。转写响应在 08:18:38.287 记日志，候选提取在 08:18:39.912 记日志——在响应之后异步跑（还观察到 `server-pipeline` 的「响应写出后触发」契约已由新增单测断言，`tests/server-pipeline.test.ts`）。
2. **`candidates.json` 内容**（653 字节）：3 条 `淇元` / `洛科` / `玄殊`，每条 `note:"人名，项目成员"`、`heard:[]`、`count:1`、`firstSeen=lastSeen="2026-12-27T08:18:39.910Z"`。**这三条就是 T1 里三个人名的错写**（正确写法是音频里的 祺元/洛柯/璇枢，模型没有上下文无从知道），内容合理但见「发现的问题」第 1 条。
3. **面板候选区状态**：`state.candidates = {total:3, shown:3, corrupt:false, reason:null, entries:[…同名候选，带 note/heard/count/lastSeen]}`；宿主下发 HTML 含「候选词条」「加入所选」「忽略所选」（`panel.html:420-441`：有 `heard` 的候选默认勾选，本轮三个候选 `heard` 为空所以默认不勾选）。
4. **勾选加入**：面板 `candidateAdd{names:["淇元"]}` → 回执 `已加入 1 条词条：新增 1 条，补充已有词条 0 条`；`glossary.json` 增加 `{"term":"淇元","weight":4,"superHot":false,"enabled":true,"note":"人名，项目成员"}`（按默认权重 4、非超级热词、启用写入；该候选 `heard` 是空数组，所以文件里没有 `heard` 字段）；`candidates.json` 从 3 条降到 2 条（`淇元` 移除）；面板 `state.glossary.total=3, hotwords=3`。
5. **下一次转写带上新词条**：t2（08:19:18，日志第 19 行）`hotwords` 从 2 增到 4（Magpie/Alma + `淇元` + 测试词条 `洛轲`），返回文本出现 `淇元`。
6. **忽略**：面板 `candidateDismiss{names:["玄殊"]}` → 回执 `已忽略 1 条候选，之后不再推荐`；新建 `glossary-dismissed.json` = `{"version":1,"names":["玄殊"]}`；`candidates.json` 从 2 条降到 1 条（只剩 `洛科`）；面板 `state.candidates.total=1`。
7. **未在真机复跑的分支（单测证据）**：忽略名单在下一轮 `suggest` 里被过滤（`main.ts:765` 的 `!isDismissed(...)`，`main.test.ts` AC14 端到端用例）；带 `heard` 的候选加入（本轮真实模型返回的 `heard` 全为空数组，`main.test.ts:1414-1576` 用桩候选带 `heard` 覆盖了「加入后 `glossary.json` 含 `heard` 与 `note`」）；已有同名术语时只补 `heard` 与空 `note`（同上单测）。

### AC15 —— 候选隐私（通过；0 次付费）

检索范围（脚本 `scan2.mjs`，证据 `scan2-out.json`；只输出计数与布尔，不打印敏感值）：

| 载体 | 大小 | T1 原文特征词（帮我/核对/配置/通知/开会/明天/上午/点开） | 整句「帮我核对」 | 真实百炼密钥 | 本地 token | 哨兵 `sk-sentinel-voice-glossary` |
| --- | --- | --- | --- | --- | --- | --- |
| `candidates.json` | 225 字节 | 0 命中 | 否 | 否 | 否 | 否 |
| `glossary-dismissed.json` | 46 字节 | 0 命中 | 否 | 否 | 否 | 否 |
| `logs/voice-glossary.log` | 5672 字节（22 行） | 0 命中 | 否 | 否 | 否 | 否 |
| `exports/glossary-*.json` | 478 字节 | 0 命中 | 否 | 否 | 否 | 否 |
| `glossary.json` | 799 字节 | 只有「开会」2 次 | 否 | 否 | 否 | 否 |
| `%APPDATA%\alma\logs\native.log` | 5.37 MB | 核对 25 / 配置 1 / 上午 1 | 否 | 否 | 否 | 否 |

- `glossary.json` 里的两处「开会」是我自己加的测试词条 `开会接口` 与其 `heard:["开会"]`（AC13 用），不是转写文本泄漏；本轮结束已删除该词条。
- `native.log` 里的「核对」「配置」「上午」命中都在 **Alma 自己的会话/记忆行**（例如第 1044 行是上一轮会话摘要、第 13588 行是另一条会话、第 38912 行是用户消息），与插件无关；该文件里的 `sk-…` 匹配共 54 行 79 处，全部是形如 `…vsk-<id>-us` 的会话 id 与文档示例，最近 700 行里 0 处，**没有**真实百炼密钥。
- **插件 logger 输出（`[Plugin:voice-glossary]` 行）**：本轮（08:17–08:23 UTC）**0 行新增**；整个 `native.log` 里共 154 行，最后一行是第 60971 行（16:14 注册命令），全部是生命周期/注册文案，没有转写文本、没有密钥。
- **`candidates.json` 结构**：顶层只有 `version` 与 `entries`；条目只有 `name`、`note`、`heard`、`count`、`firstSeen`、`lastSeen` 六个字段，没有 `text`/原文字段。
- **错误响应**：本轮没有产生失败响应（AC15 的「错误响应里检索不到原文」没有运行时样本），脱敏由 `redactSummary` 与 `state.test.ts` / `main.test.ts:1678-1702` 的单测覆盖。
- 例外允许项：`candidates.json` 的 `name` 字段就是 T1 文本里出现的三个错写（`淇元`/`洛科`/`玄殊`），属 AC15 明确排除的「候选自身的 `name` 与 `heard`」。
- 未验证：哨兵 `DASHSCOPE_API_KEY=sk-sentinel-voice-glossary` 的检索（要重启 Alma 带 env，同 v1 的 AC9）。

### AC16 —— 候选失败不拖累转写（部分通过；0 次额外付费）

- **运行时证据（失败态的真实样本）**：t3 的候选提取没有成功——日志第 22 行 `{"event":"suggest","model":"qwen-flash","upstreamMs":268,"inputTokens":309,"outputTokens":1,"candidates":0,"merged":0,"errorCode":"empty","errorSummary":null,"upstream":"dashscope"}`。同一次请求的转写日志（第 21 行）`tier=enhanced`、`errorCode=null`，HTTP 200 且返回完整文本；`candidates.json` 没有被这次失败改动（仍是 448 字节、2 条）；插件没有发通知，没有产生新的 `[Plugin:voice-glossary]` logger 行。
- **日志字段路径**：`event=suggest` 行固定带 `model`/`upstreamMs`/`inputTokens`/`outputTokens`/`candidates`/`merged`/`errorCode`/`errorSummary`/`upstream`（成功与失败同形，失败时 `errorCode` 非空）。
- **状态栏四态的说明**：启用后 `ui-host` 为 `术语库增强`（`step-enable.json`），三次转写与三次候选提取之后没有再出现 `错误：…` 或 `直连降级（无热词）` 的任何记录，停用后回到 `未启用`。本轮没有在每次转写后逐次读 `ui-host`，状态栏未变的判断依据是启用/停用两个检查点 + 三次转写日志的 `tier=enhanced, errorCode=null`（推断，不是逐次采样）。
- **未在真机复跑（单测证据，202 项全绿）**：桩文本模型返回 500、非法 JSON、超时三种情况下转写仍 200、状态栏不变、不弹通知、日志多一行 `event=suggest`（`main.test.ts:1577-1648`；`suggest.test.ts` 14 项含 `skipped_busy`/`timeout`/`aborted`）；关掉「转写后自动推荐候选词」后桩收不到文本生成端点请求（`main.test.ts:1615-1648`）。真机上要在运行时造这三种失败得改 `SUGGEST_MODEL`（禁止改源码）或换上游地址（受 env 限制）。
- **开关**：运行时通过面板 `setSuggestEnabled false`/`true` 观察到私有设置 `suggestEnabled` 由 `(unset)` → `false` → `true`，回执分别是 `已关闭转写后自动推荐候选词` / `已开启转写后自动推荐候选词`；「关掉后不发请求」本身为单测证据。

### AC17 —— 上限、去重、忽略（部分通过；0 次额外付费）

- **运行时证据**：
  - 同名候选合并与计数：`玄殊` 在 t1 写入 `count=1, firstSeen=08:18:39.910Z`，t2 之后变成 `count=2, firstSeen` 保持 `08:18:39.910Z`、`lastSeen` 更新为 `08:19:19.449Z`（`candidates.json` 由 653 字节变 448 字节，因为 `淇元` 已被加入词库移走）。
  - 单次条数：t1 模型给 3 条（≤5），t2 给 1 条，t3 给 0 条。
  - 忽略名单：`candidateDismiss` 写 `glossary-dismissed.json`（`{"version":1,"names":["玄殊"]}`）并从候选文件与面板移除。
  - 候选总数：3 → 2（加入）→ 1（忽略）。
- **未在真机复跑（单测证据）**：桩一次返回 8 条只保留前 5 条；候选总数超 200 淘汰最久未出现的一条；`heard` 合并去重、`note` 保留先出现的非空值；忽略名单按 `termKey` 判重且拦在下一轮候选写入之外（`candidates.test.ts` 12 项、`suggest.test.ts` 2 项、`main.test.ts` 忽略后不推荐）。真机上造 200 条候选或一次返回 8 条需要桩模型。

---

## v2 付费调用清单（本轮 7 次，累计 24 次）

本轮上限是「启用前置校验 1 次 + 带文本模型的转写 ≤3 次」，实际用的正是这个量：**1 次启用校验 + 3 次增强转写（各触发 1 次 `qwen-flash` 候选提取）= 7 次计费调用**。行号指 `~/.config/alma/voice-glossary/logs/voice-glossary.log` 现在的 22 行（第 1–15 行是 v1 与 AC7 复验的，第 16–22 行是本轮新增）。

| # | 触发 | 时刻（UTC） | 链路 | 依据 | 计费 |
| --- | --- | --- | --- | --- | --- |
| 18 | 启用命令前置连通校验 | 08:18:23 | 主链路（1 秒静音 WAV，上游 400 `ASR_RESPONSE_HAVE_NO_WORDS`，按设计属连通通过） | 第 16 行 `event=enableCheck` | ✔ |
| 19 | AC14/AC13 转写 t1 | 08:18:38 | 主链路，`hotwords=2`，input 119 / output 28 | 第 17 行 | ✔ |
| 20 | AC14 候选提取 #1 | 08:18:39 | `qwen-flash`，input 292 / output 86，`candidates=3` | 第 18 行 | ✔ |
| 21 | AC14/AC13 转写 t2 | 08:19:18 | 主链路，`hotwords=4`，input 128 / output 29 | 第 19 行 | ✔ |
| 22 | 候选提取 #2 | 08:19:19 | `qwen-flash`，input 304 / output 30，`candidates=1` | 第 20 行 | ✔ |
| 23 | AC13 转写 t3 | 08:20:05 | 主链路，`hotwords=5`、`fixed=1`，input 133 / output 29 | 第 21 行 | ✔ |
| 24 | 候选提取 #3 | 08:20:06 | `qwen-flash`，input 309 / output 1，`candidates=0`，`errorCode=empty`（仍是一次真实调用） | 第 22 行 | ✔ |

- **成本估算**：3 次增强转写（9 秒音频、2/4/5 热词，tokens 119–133 入 / 28–29 出）按实测 3 的单价 ≲ 0.00023 美元；1 次 400 校验（1 秒静音）可忽略；3 次 `qwen-flash`（合计 905 输入 / 117 输出 tokens，单价未核实）按同档文本模型公开单价折算 ≲ 0.0002 美元。**本轮合计 ≲ 0.0005 美元（约 0.004 元）**；加上 v1 与 AC7 复验的 17 次，**累计 24 次、累计 ≲ 0.0025 美元（约 0.018 元）**，仍在 v1 的 25 次上限之内。
- **0 次付费的操作**：面板消息（`refresh`/`add`/`update`/`remove`/`import`/`export`/`candidateAdd`/`candidateDismiss`/`setHeardFixEnabled`/`setSuggestEnabled`）、`voice-glossary.export` 命令、`voice-glossary.disable` 命令、ws 面板 HTML 抓取与面板状态读取、只读状态/日志检查、`node --test tests/` 202 项。

---

## 未验证项与人工步骤（v2 轮）

1. **受 `ALMA_VOICE_GLOSSARY_UPSTREAM` / `DASHSCOPE_API_KEY` 限制（要重启 Alma 带 env）**——v1 的 AC4 / AC9 哨兵 / AC10 请求体仍未验证，v2 的桩形态判据也都在这一条里：
   - 桩要按 AGENTS.md 的 v2 Gotchas 分流：覆盖值只能是**裸 origin**（`http://127.0.0.1:<port>`，不能带路径），插件自己把识别端点接到 `/api/v1/services/aigc/multimodal-generation/generation`、把候选提取接到 `/api/v1/services/aigc/text-generation/generation`；桩按请求路径与请求体 `model` 字段区分。写到 `resolveUpstreamEndpoint(env).label === "stub"` 的断言可防踩坑。
   - 期望能补上的判据：AC4（桩 500 → 非空文本 + `直连降级（无热词）`；桩 401 → 非 2xx + 日志错误码）、AC9 哨兵检索、AC10 请求体（2100 条截断、停用词条不进 `vocabulary`）、**AC13 桩文本里的「和信接口 → 核信接口」**、**AC14 桩候选带 `heard`**、**AC16 桩文本模型 500/超时/非法 JSON 与关掉开关后不发请求**、**AC17 一次 8 条只留 5 条与 200 条淘汰**。
   - 收尾：去掉环境变量再启动 Alma，确认日志 `upstream=dashscope`。
2. **AC2 的 T2 资产**（同 v1）：仓库与本机都没有朗读含 `Magpie` 的 T2 音频，AC2 的原文判据仍未执行。
3. **桌面端 UI 人工项**：本轮仍未真人点过面板，也没有截图。已确认的是宿主下发的 `panel.html` 是 v2 版（21741 字节，v2 标记齐全）且面板状态消息携带 `heard`/`note`/`candidates`/两个开关；请在 Alma 桌面端打开术语库面板人工核对：有 `heard` 的词条下方显示「可能被识别成：xxx、yyy」（无 `heard` 的不显示这一行）、有 `note` 的同处显示说明、候选词条区（名字/可能识别成/说明/出现次数、有 `heard` 的默认勾选、加入所选/忽略所选）、两个开关的勾选回显、`heard` 输入框回填与逗号/顿号/竖线分割。同时仍待实测桌面客户端 5 项（`PUT /api/settings` 生效延迟、是否强制 `apiKey` 非空、客户端单次转写超时、真实录音格式与请求头、正常退出是否调用 `dispose`）。
4. **真机上只有单测证据的分支**（都已在本轮重跑，202 项全绿）：AC13 关掉开关后不替换、歧义规则（写法等于术语、被两个术语声明）；AC14 忽略后不再推荐、带 `heard` 的候选加入；AC16 文本模型 500/超时/非法 JSON、关掉开关后不发请求；AC17 全部判据。

---

## 发现的问题（v2 轮）

没有 Blocker、Major 或功能缺陷；`docs/review-v2-AlmaVoiceGlossary.md` 的 Minor 1（`note` 截断）在本轮真机上复核已生效（面板写 80 字 → 落盘 60 字）。以下三条是观察，**未修改任何代码**：

1. **观察（候选质量与改名成本，Minor 体验）** 真机 T1 上 `qwen-flash` 提的 3 条候选（`淇元`/`洛科`/`玄殊`）正是 ASR 的错写本身：`name` 是错写、`heard` 是空数组。音频里的正确写法（`祺元`/`洛柯`/`璇枢`）是模型无从得知的专有名词，属 PRD 提示词口径（`name` 写正确写法、`heard` 放文本里的错写）在「完全陌生的专名」场景下的固有限制；叠加面板不支持改术语名（`plugin/main.ts` 的 `update` 只接受 `weight`/`superHot`/`enabled`/`heard`/`note` 五个 patch 字段），用户要把 `淇元` 改成 `祺元` 只能删了重加，或用 `heard` 把错写映射到新词条。
   - 复现：启用后 T1 转写一次 → 看 `candidates.json`（`name` 为错写、`heard` 为空）；再 `candidateAdd` 后看 `glossary.json` 里写入的术语就是错写。
   - 影响：候选推荐对「新专名」的可用性打折，但不影响任何 AC 判据（PRD AC14 用桩候选验证的是链路，不是模型质量）。（严重级别：Minor 体验 / 产品观察）
2. **观察（模型偶尔不按 JSON 数组回答，Nit）** 第 3 次候选提取 `qwen-flash` 只回了 1 个输出 token，日志第 22 行 `event=suggest, errorCode=empty, candidates=0, merged=0`。插件按设计降级：只多一行 `event=suggest`、转写仍 200、状态栏与通知都没动。这条同时也是 AC16 的一条真机降级证据，记录在此以免被误读成失败。（严重级别：Nit / 模型稳定性观察）
3. **复核确认（v1 已知观察仍在）** 面板 `import` 的回执仍只有 `state` 没有 `feedback`（本轮 `ac12b` 的 `import-export-file` 步骤 `feedback` 为 `[]`，与 v1「发现的问题」第 3 条一致，不新增）。另外 v1 的 Nit #1 在本轮再次出现：第 16 行 `event=enableCheck, errorCode=400` 是一次成功启用。

---

## 结束状态校验（v2 轮，UTC 08:22:38 复核，证据 `recheck-v2.json`）

| 检查项 | 验收前（baseline） | 验收后 | 结论 |
| --- | --- | --- | --- |
| Alma | 0.4.3125 运行中 | 0.4.3125 运行中（本轮未重启、未 kill） | 一致 |
| `whisper.provider` | `dashscope` | `dashscope`（`whisper={enabled:true, model:"small", language:"zh"}`） | 一致 |
| `speechProviders['openai-compatible']` | `null` | `null` | 一致 |
| `speechProviders.dashscope` | `apiKey` 长 115、`sttModel=qwen3-asr-flash`、`region=cn` | 同（未打印密钥） | 一致 |
| 插件 | `status=enabled`、`error=null` | `status=enabled`、`error=null` | 一致 |
| `featureEnabled` | `false` | `false`（`voice-glossary.disable` → `{ok:true, restored:true, settingsRestored:true, warning:null}`） | 一致 |
| `settingsSnapshot` | `null` | `null` | 一致 |
| `localToken` | 64 位 | 同一把 64 位（未重新生成） | 一致 |
| 23901 | 未监听 | `/healthz` → `ECONNREFUSED` | 一致 |
| 状态栏 | `未启用` | `未启用` | 一致 |
| `glossary.json` | 2 条（Magpie、Alma），242 字节，sha16 `c174ddafc05597e1` | 2 条，242 字节，sha16 `c174ddafc05597e1`，与验收前**逐字节相同**（没有用备份覆盖，是逐条 `remove` 后自然回到原样） | 一致 |
| `candidates.json` | 不存在 | 不存在 | 已清理 |
| `glossary-dismissed.json` | 不存在 | 不存在 | 已清理 |
| `exports/` | 空 | 空（AC12 产生的导出文件已删除） | 已清理 |
| 数据目录清单 | `exports/`、`glossary.json`、`logs/` | `exports/`、`glossary.json`、`logs/` | 一致 |
| 插件目录 | 12 个文件与 `HEAD=60f22e5` 逐字节一致 | 同 | 一致 |
| 元数据日志 | 15 行 / 3840 字节 | 22 行 / 5672 字节 | **未回滚**：新增第 16–22 行是本次验收真实产生的元数据（1 次启用校验、3 次增强转写、3 次候选提取，见「v2 付费调用清单」），保留作为证据；如需恢复原状删掉第 16–22 行即可 |
| 插件私有设置 | `localToken`、`settingsSnapshot`、`featureEnabled` | 多出 `heardFixEnabled: true`、`suggestEnabled: true` 两个键 | **残留但等价**：为验证两个开关的持久化，面板关掉再打开它们，插件的 `context.settings.update` 只能覆盖键不能删键；这两个值与默认值（未设置时的 `!== false` 判定）等价，不影响行为 |
| 仓库 | 干净 | `git status --porcelain` 只有本文件被改动，未 commit | 干净 |

本轮未重启/未退出/未 kill Alma，未触碰 Magpie，未使用任何 OpenAI/GPT/Codex 服务，未改任何源码与设计/审查文档。验收产生的临时文件（脚本、脱敏状态快照、导出副本）都在 `C:\Users\17480\AppData\Local\Temp\vg-verify2\`，未进仓库。

## 证据目录索引（v2 轮）

`C:\Users\17480\AppData\Local\Temp\vg-verify2\`：

- 状态与复核：`baseline.json`（验收前脱敏快照 + 旧格式词库的面板状态）、`glossary-before.json`（验收前 `glossary.json` 原文，sha16 `c174ddafc05597e1`）、`step-enable.json`、`step-cleanup.json`、`recheck-v2.json`（收尾只读复核，含已安装目录 12 文件 sha256 比对）
- AC12：`ac12-out.json`（新增/改两项/长 note/五种拒绝/导出）、`ac12b-out.json`（清理、导入往返、跨词条冲突、面板状态里的 `heard`）
- AC13/AC14/AC16/AC17 的运行时证据：`step-t1.json`、`step-t2.json`、`step-t3.json`（每次转写文本 + 新增日志行 + 候选文件 + 面板候选/词库状态）、`step-ac14-add.json`（`candidateAdd` 与加词条）、`step-ac13-setup.json`、`step-dismiss-switches.json`（`candidateDismiss` + 两个开关的持久化）
- AC15：`scan2-out.json`（术语库/候选/忽略/日志/导出/`native.log` 的命中计数与布尔、候选文件结构、插件 logger 行）、`panel-html.json`（宿主下发的面板 HTML 与 v2 标记）
- 脚本（可复跑）：`lib2.mjs`、`baseline.mjs`、`ac12.mjs`、`ac12b.mjs`、`step-enable.mjs`、`step-t1.mjs`、`step-ac14-add.mjs`、`step-ac13-setup.mjs`、`step-dismiss-switches.mjs`、`scan2.mjs`、`panel-html.mjs`、`step-cleanup.mjs`、`recheck-v2.mjs`

v2 轮的原始日志证据在 Alma 自己的两处文件里：`~/.config/alma/voice-glossary/logs/voice-glossary.log` 第 16–22 行（本轮 7 次计费调用），`%APPDATA%\alma\logs\native.log` 第 60961–60972 行（16:14 编译并激活插件、注册 5 个命令）。
