# 独立代码审查报告 —— Alma 语音术语库插件实现

- 审查对象：`plugin/`（manifest.json、constants.ts、glossary.ts、state.ts、upstream.ts、settings-bridge.ts、server.ts、main.ts、panel.html）、`scripts/install.mjs`、`tests/`（6 个测试文件 77 项）
- 基线：`HEAD=deec05b`
- 审查日期：2026-12-27
- 审查者身份：独立审查者，未参与实现

## 审查方法

静态通读全部实现代码，逐条对照 `docs/PRD-AlmaVoiceGlossary-MVP.md`、`docs/TechDesign-AlmaVoiceGlossary-MVP.md`、`AGENTS.md`、`agent_docs/`；核对 Alma 0.4.3077 服务端源码里真正被依赖的三个事实（插件 context API、`awaitPluginDispose` 的 5000 毫秒等待、`context.settings.get/update` 不校验是否在清单里声明）。除通读外，实际跑了下列检查（全部本地、回环、不联网、不计费）：

| 检查 | 结果 |
| --- | --- |
| `node --test tests/` | 77 项全部通过（约 0.8 秒） |
| 复现脚本 1：`start()` → 转写成功 → `stop()` → `start()` → 转写 | **转写返回 503 `{"error":"busy"}`，日志 `errorCode:"closing"`，状态栏仍是「术语库增强」**（阻断问题 B1） |
| 复现脚本 2：手工编辑 `glossary.json` 写入一条权重 10 的词条，再从面板新增一条无关词条 | **那条外部词条被永久删除**（应修问题 M2） |
| 复现脚本 3：桩上游全挂起 | 15.0 秒后返回 `504 {"error":"upstream_timeout"}`，状态栏「错误：上游超时」；客户端 300 毫秒断开时在途上游请求被中止（`stubAborted` 递增） |
| 复现脚本 4：6 并发 + 第 7 个 / Content-Length 30MB | 并发 2 在途 + 4 队列，第 7 个 503 busy；25MB 上限返回 413 并把状态栏置为「错误：录音过长」 |

复现脚本写在仓库外的临时目录，未改动任何源码、文档、Alma 设置，未触发任何付费调用。

## 总体结论

**不通过（需修改后复审）**。

安全边界、词条校验、截断规则、两档链路与失败分类、状态栏四态、日志字段与脱敏、manifest 权限最小化这些「主链路逻辑」实现质量高，77 项单测覆盖了其中的纯逻辑部分，我抽查的边界行为（并发、超时预算、413、连接断开中止上游、损坏备份）与设计一致。

但**生命周期编排（`main.ts` + `server.ts` 的 start/stop）有三处真实缺陷，其中两处阻断用户的核心旅程**——「停用 → 启用」之后本地服务永久拒绝转写，以及「插件刷新 / 停用插件后重新启用」之后停用命令无法恢复原设置，语音输入停在打不通的端口。这两处都落在完全没有单测覆盖的 `main.ts` 编排层，属于「实现没跑通用户旅程」，不是风格问题。

## 阻断问题（Blocker）

### B1. `server.stop()` 永久关闭信号量，之后重新 `start()` 的本地服务对每次转写都返回 503

- 位置：`plugin/server.ts:331`（`const semaphore = new Semaphore(MAX_CONCURRENT, MAX_QUEUE)`，整个 `createTranscriptionServer` 生命周期只有一个实例）、`plugin/server.ts:872-876`（`stop()` 第一件事就是 `semaphore.close()`）、`plugin/server.ts:580-597`（`acquire()` 命中 `ClosedError` 时返回 `503 {"error":"busy"}`，且刻意不改状态栏）。
- 触发：`Semaphore.close()` 把 `closed` 置 true 且**没有任何重置路径**；`stop()` 到 `start()` 之间没有重新构造信号量。凡是调用过 `server.stop()` 的地方，之后本插件进程内的所有转写都会永远 503，直到插件被 refresh 重新 `activate`：
  - `plugin/main.ts:418` 停用命令（用户停用后再启用 → 必现）；
  - `plugin/main.ts:310` `rollbackEnable`（启用失败回滚后再启用 → 必现）；
  - `plugin/main.ts:358`、`366` 启用流程上游校验失败 / 读设置失败后再启用；
  - `plugin/main.ts:749`、`762` activate 里的失败分支；
  - `plugin/main.ts:869` `dispose`（refresh 之后由新实例接管，这一处被 `boot` 重建掩盖）。
- 影响：用户最自然的操作路径「启用 → 停用 → 再启用」（PRD 核心用户旅程的最后一步与第一步首尾相连）之后，Alma 的每次语音输入都会拿到本地 503 → Alma 对外报 502。更糟的是 `server.ts:586-590` 对 `ClosedError` 刻意不更新状态栏，状态栏仍显示「术语库增强」，面板与 tooltip 都不提示故障，用户只能从 Alma 的语音报错里猜。
- 复现证据（脚本 1，桩上游永远 200）：
  ```
  start#1: { ok: true }
  transcribe before stop: { status: 200, body: '{"text":"桩文本","language":"zh"}' }
  start#2: { ok: true }   isListening = true
  transcribe after re-enable: { status: 503, body: '{"error":"busy"}' }
  status bar text = 术语库增强 | kind = enhanced
  last log line: {"tier":"none",...,"errorCode":"closing",...}
  ```
- 建议修法（任选其一，推荐 1）：
  1. 把信号量从 `createTranscriptionServer` 的闭包常量改成 `start()` 时新建（`let semaphore = new Semaphore(...)`，在 `start()` 里重置，或者在 `start()` 里加一个 `semaphore.reset()`），并在 `stop()` 之后允许重新 `open()`。
  2. 或让 `stop()` 只在真正无服务时调用 `semaphore.close()`，并在 `start()` 开头重建信号量。
  - 顺带补一条单测：`start → stop → start` 之后一次转写仍返回 200。这是现有 77 项测试里没有的路径（所有测试在 `teardown()` 里只 stop 一次就结束）。

### B2. `dispose` 清空设置快照，但 `activate` 不会重存快照 —— 刷新或「停用插件后重新启用」之后，停用命令无法恢复原设置，语音停在打不通的端口

- 位置：`plugin/main.ts:860-861`（`dispose` 里 `if (restored.ok) await persistSnapshot(null)`）、`plugin/main.ts:734-772`（`activate` 在 `featureEnabled=true` 时只做「绑端口 → 自检 → PUT 对齐」，从不重新捕获快照；写设置在 756 行）、`plugin/main.ts:363`（启用命令只在 `wasEnabled === false` 时捕获快照）、`plugin/main.ts:413-420`（停用命令读不到快照时只警告，不恢复设置）。
- 触发（两条都很常见）：
  1. `POST /api/plugins/refresh`（`AGENTS.md` 自己记录的工作流，Alma 设置里的插件重载同理）；
  2. 用户在 Alma 设置里停用插件（AC6 场景，`dispose` 执行）之后再重新启用插件（`activate` 执行）。
  两条路径都落到同一个状态：`featureEnabled=true`、快照为 `null`、全局设置已经被 `buildEnablePatch` 重新指向 `http://127.0.0.1:23901`。
- 影响：此后执行停用命令，`runDisable` 因为 `isLocalPointer` 为真而尝试恢复快照，`restoreFromSnapshot()` 返回「缺少设置快照」，插件只是 `server.stop()` + `featureEnabled=false`。结果是 `whisper.provider` 仍是 `openai-compatible`、`baseUrl` 指向已关闭的 23901，**全局语音设置永久丢失了启用前的原值**（快照被删，无处可取），Alma 每次语音输入都是 502，直到用户手工到 Alma 语音设置里把识别通道切回 `dashscope`。这直接违反 PRD MVP 范围第 4 条「停用命令恢复原设置」与 AC5。刷新路径上 `dispose` 先把原设置恢复、`activate` 紧接着又把它改回指向本地，等于「先把原值还回去、再改坏、并把唯一的备份删掉」。
- 复现路径（静态可核，无需运行）：`dispose` 恢复后立刻 `persistSnapshot(null)`，随后 `activate` 的 `featureEnabled=true` 分支走到 `plugin/main.ts:756` 的 `writeAlmaSettings(buildEnablePatch(localToken))`，整个分支没有任何 `persistSnapshot(captureSnapshot(...))`。
- 建议修法：
  1. `dispose` 恢复成功后**不要**清空快照（`plugin/main.ts:861` 删除），只恢复全局设置；快照应由停用命令（`plugin/main.ts:420`，此时 `featureEnabled` 明确变 false）清除。
  2. 并在 `activate` 处理 `featureEnabled=true` 时，如果 `snapshot === null`，在写 `buildEnablePatch` 之前补一次 `captureSnapshot`（此时全局设置可能已被 `dispose` 恢复成原值，正好是要留的快照）；如果全局设置此刻已经指向本地端口（没有原值可抓），至少改抓当前 `whisper`/`openai-compatible` 并在 tooltip 或日志里明说「本次启用没有可恢复的原始设置」。
  3. 给「refresh 后停用仍能恢复原值」补一条覆盖 `main.ts` 的测试（见 M3）。

## 应修问题（Major）

### M1. `DISPOSE_BUDGET_MS` 声明未用，`dispose` 最坏耗时超过 Alma 的 5000 毫秒等待上限

- 位置：`plugin/constants.ts:32`（`DISPOSE_BUDGET_MS = 4000`，全仓库无引用）；`plugin/main.ts:853-869`（`dispose` 无总预算控制）；`plugin/server.ts:872-905`（`stop()` 自身上界约为 2000 毫秒 drain + 2400 毫秒 hardStop）。
- 原因：`dispose` 串行做了 `readAlmaSettings(≤1500ms)` + `writeAlmaSettings(≤1500ms)` + `server.stop()`。若在途请求超过 2000 毫秒且 Alma 设置接口慢，最坏可达 1500+1500+2000+ 毫秒，超过 5000 毫秒；设计里写的是「`dispose` 在 4000 毫秒内完成，`DISPOSE_BUDGET_MS` 扣掉恢复设置的 1500 毫秒后仍有约 500 毫秒余量」，这个预算在代码里根本没有实施。
- 影响：Alma 的 `awaitPluginDispose`（`lib/server.mjs`，`yos = 5e3`）在超时后只 `console.warn` 并继续停用流程（`Ra.unregisterPlugin` / `gb.removePluginItems` / `HQ.removePluginPanels`），插件的 dispose 仍在后台继续跑。也就是说：旧实例一边关端口、一边恢复设置，而 Alma 可能已经把插件标记为 disabled 并允许立刻 refresh/重新激活，新实例绑 23901 时会撞 `EADDRINUSE`，出现一次「启用状态被自己打成错误」的竞态。
- 建议修法：在 `dispose` 开头记 `deadline = Date.now() + DISPOSE_BUDGET_MS`，`readAlmaSettings` 的余量按 deadline 收紧（或干脆只做一次读、用当前时间剩余预算传超时）；`server.stop()` 的 `DISPOSE_INFLIGHT_MS` 也按剩余预算截断，保证整条 `dispose` 在 4000 毫秒内必然返回。

### M2. 面板任意一次写盘都会用 `normalizeEntries(…, "skip")` 重写整份词库，外部编辑器写入的违规词条被静默删除

- 位置：`plugin/glossary.ts:279-297`（`mutateGlossary`：`readGlossary` → `mutator` → `const normalized = normalizeEntries(next, "skip")` → `writeGlossaryAtomic`）。
- 原因：`readGlossary` 已经按 `skip` 模式把违规词条丢掉了，所以 `latest.entries` 里根本没有它们；写盘时再把这份「已过滤」的数组整份写回文件。PRD/技术设计把「外部编辑器直接改术语库文件」定义为受支持的日常工作流，且技术设计写的是「合并只套用本次操作（新增、删除、改权重、改开关），其余词条保留外部改动」。
- 影响：用户手工把一条词条权重写成 10、或写了 16 个字符的词条（面板本身拒绝，只有外部编辑能造出来），下一次在面板里做**任何**写操作（哪怕只是新增一条无关词条）都会把那条手工词条从文件里永久删掉，且没有任何通知。面板状态里的「跳过无效词条 1 条」只说明了它没被加载，不说明它即将被删除。
- 复现证据（脚本 2）：
  ```
  读盘：{"ok":true,"entries":[Magpie],"skipped":1,"reasons":["权重必须是 1～5 的整数"]}
  面板 addEntry("Alma") 之后文件里只剩 Magpie 和 Alma，手工写的「手动加的词」消失
  ```
- 建议修法：`mutateGlossary` 写盘时不要重新 `normalizeEntries` 整份数组；改为「按原始 `entries` 数组做合并 → 只校验/改写本次操作动到的那一条 → 原样写回其余条目（含违规条目）」。至少要保留无法解析的条目原文（可以先写一份 `readRawEntries` 给写路径用）。另外 `mutator` 实际没改动（重复新增、删不存在的词）时也不应写盘。

### M3. `main.ts` 完全没有单测，编排层（启用/停用/激活/释放/面板消息/导入导出命令）零覆盖

- 位置：`tests/` 下 6 个文件只 import `glossary.ts`、`upstream.ts`、`state.ts`、`server.ts`、`settings-bridge.ts`，没有任何测试 import `plugin/main.ts`。
- 原因：`boot()` 内部闭包太重、依赖 `context` 与回环 `/api/settings`，实现时没有留可注入的接缝（`readAlmaSettings` 等用的是全局 `fetch`，没有 `fetchImpl` 参数）。
- 影响：B1、B2、M1、M4 四处缺陷全部藏在未覆盖的编排层；AC5/AC6/AC8 目前只能靠人工验收兜底。这是本轮发现的所有阻断问题都没被 77 项测试拦住的原因。
- 建议修法：给 `boot(context, deps?)` 加可选依赖注入（`fetch`、`settings` 读写、`now`），然后用一个假 `context` + 回环桩 `/api/settings` 服务写 5 条编排测试：①启用成功写 patch 并回读；②端口占用时设置不变、状态栏为「错误：端口 23901 被占用」；③启用 → 停用 → 启用 之后转写仍 200（B1）；④`dispose` 后 `activate` 再停用能恢复原设置（B2）；⑤术语库损坏时面板消息被拒绝写盘。

### M4. 重新对齐启用（`wasEnabled=true`）失败时，本地服务被停掉但全局设置仍指向它，通知还写着「语音识别保持原通道」

- 位置：`plugin/main.ts:355-368`（上游连通校验失败 / 读设置失败时 `await server.stop()` 后直接 `fail(...)`，不恢复设置）；`plugin/main.ts:320-326`（`fail()` 的固定通知文案「语音识别保持原通道」在 323 行）。
- 原因：`fail()` 的文案是按「首次启用（`featureEnabled=false`）失败」写的——那种情况下全局设置确实没动过。但当 `featureEnabled` 已经是 true（重复执行启用命令、或面板上的「重新对齐启用」按钮），全局设置本来就指向本插件端口，把端口关掉等于把语音打断。
- 影响：此时状态栏变成 `错误：上游不可达`，通知却说语音保持原通道，实际是 Alma 每次转写 502；`featureEnabled` 也仍是 true，插件认为自己在工作。叠加 B1 之后，用户即使等上游恢复了再点一次启用，也会掉进「信号量已关闭 → 全部 503」。
- 建议修法：`fail()` 增加一个 `wasEnabled` 参数决定文案；在 `wasEnabled === true` 且本地服务已被停掉时，要么重新 `server.start()`（上游不通不该影响本地服务存在），要么明确提示「本地服务已停止，请重新启用或把识别通道切回 dashscope」。

### M5. 流水线测试缺口：429/403 不降级、超时 504、413、503 busy、连接断开中止、`ALMA_VOICE_GLOSSARY_UPSTREAM` 的真实接线都没有断言

- 位置：`tests/server-pipeline.test.ts`（只有 13 个用例）、`tests/server.test.ts`（只有纯函数 + Semaphore）。
- 具体缺的证据：
  - 429/403「不降级」分支没有任何用例（设计表里明确列出，实现里有对应逻辑，但没测）；
  - 504 与「剩余预算不足 3000 毫秒不降级」（`MIN_FALLBACK_BUDGET_MS`）没有用例，我用复现脚本 3 才确认行为正确；
  - 413（Content-Length 与流式两种）、503 busy（队列满）、连接断开中止上游（`res.on("close")`）、`/healthz` 的 `glossary: "corrupt"` 分支都没测；
  - `createTranscriptionServer` 的 `runtime()` 在测试里是直接注入桩 URL，因此 **`upstream.ts` 的 `resolveUpstreamEndpoint` 在生产接线里（`main.ts:161-167`）从未被任何测试串起来过**——AC4/AC9 在真实进程里跑桩上游时，第一处可能的失败点恰好在这里（`AGENTS.md` 自己也提到必须在 Alma 启动前设好环境变量）。
  - `state.ts` 的 `onTranscribeSuccess` 不会清除 `featureEnabled=false` 的情况、`logPath` 在 tooltip 里的渲染等边缘也没覆盖。
- 建议修法：把这 6 类用例补进 `server-pipeline.test.ts`（桩上游直接 sleep 即可造超时，用 `MIN_FALLBACK_BUDGET_MS` 的小值注入以缩短时间）；`createTranscriptionServer` 加可注入的 `upstreamEndpointResolver`，或者让 `main.ts` 的编排测试（M3）把 env 接线一起覆盖。

## 建议（Minor / Nit）

1. **M6（Minor）外部词条的 `enabled` 缺省为 true**：`plugin/glossary.ts:100` 把缺失的 `enabled` 当 `true`，`superHot` 当 `false`。PRD 只说「启用状态 布尔值」。当前行为会让外部编辑器里只写 `{"term":"Magpie"}` 的条目默认启用，属于宽松默认；建议在文档里记一句，或改成缺失即跳过并计入跳过数量。
2. **`runDisable` 没有和 `runEnable` 的 `enabling` 互斥**（`plugin/main.ts:406-408`）：面板上连点「启用」「停用」可以交叉执行，最终快照与 `featureEnabled` 的落盘顺序不确定。加一个共享的 `mutating` 布尔即可。
3. **`extractText` 的 choices 拼接没按设计 trim**（`plugin/upstream.ts:296-301`）：设计写的是「数组拼接照 Alma 的 `jG`：每段先 `trim()`，段间按中日韩标点决定是否插空格」，实现里 `content.map(...).join("")` 直接相连。当前只影响降级链路多段 content 的场景（实测未出现），建议统一走 `joinSegments`。
4. **降级成功日志的 `hotwords`/`superHotwords` 记的是主链路注入数**（`plugin/server.ts:661-681`，字段来自 560-576 行的 `baseLog()`）：降级请求体里并没有热词，日志读起来像「这次带 200 个热词还降级了」。代码里有注释说明，建议日志再加一个 `hotwordsSent` 或把 `tier=fallback` 时的 `hotwords` 置 0，避免验收方误读。
5. **`resolveUpstreamEndpoint` 把空字符串当作未设置且不 warn**（`plugin/upstream.ts:30-32`）：设计写的是「值必须匹配正则，不匹配时忽略该变量并 `logger.warn`」。`ALMA_VOICE_GLOSSARY_UPSTREAM=""` 属于不匹配，建议也走 warn 分支，否则验收时设错变量名不会有任何提示。
6. **`backedUpCorruption` 是无界 `Set`**（`plugin/glossary.ts:231`）：每次损坏内容变化（`mtimeMs`+`size`）就多一条记录，长期运行会缓慢增长。改成只保留最近 N 条（或只记最后一次签名）即可。
7. **`writeGlossaryAtomic` 的健壮性**（`plugin/glossary.ts:262-277`）：只 `fsync` 文件没 `fsync` 目录；`fs.renameSync` 在 Windows 上被杀软/编辑器占用时会抛 `EPERM`，此时临时文件 `glossary.json.tmp-…` 会残留且调用方只拿到一个未分类异常。建议 `try/catch` 里清掉临时文件，并给面板返回一句可读的错误。
8. **`parseImportText` 用首字符判断 JSON/文本**（`plugin/glossary.ts:341`）：以 `[` 开头的纯文本词表会被当 JSON 解析并整次拒绝。建议改成「先尝试 JSON.parse，失败再按行解析」，或在提示里写清。
9. **`install.mjs` 不做旧文件清理**（`scripts/install.mjs:34-37`）：仓库里删掉/改名的插件文件会一直留在 `~/.config/alma/plugins/voice-glossary/`，Alma 编译时仍会把它们算进目录。建议复制前清空目标目录或做一次差集删除。
10. **声明未用的常量**：`UPSTREAM_TIMEOUT_CAP_MS`、`GLOSSARY_DIR`、`GLOSSARY_KNOWN_FIELDS`、`DISPOSE_BUDGET_MS`（后者是 M1）。建议删除或补上使用点。
11. **超时预算表只实现了默认档**：技术设计给了按客户端转写超时 T 分档的收紧/拒绝逻辑（`T < 10 秒` 时启用前置检查拒绝），实现固定用 `UPSTREAM_TIMEOUT_MS=9000` / `TOTAL_BUDGET_MS=15000`。在桌面客户端超时未量到之前这是合理的取舍，但建议在 `constants.ts` 的注释里注明「默认档，T 实测后按设计表收紧」，否则复审时看起来像漏实现。
12. **`activate` 的 `featureEnabled=true` 分支会覆盖用户手工切换过的通道**（`plugin/main.ts:756`）：用户为绕过问题把识别通道切回 `dashscope`，重启 Alma 后插件又把设置改回指向本地服务。这与 PRD「恢复只在当前全局设置仍指向本插件写入的值时执行，用户启用后手动改成别的通道时插件不覆盖用户的选择」的精神有轻微冲突（设计里明确要求 activate 对齐，写在这里只为提醒在 tooltip/日志里给出可见提示）。
13. **`checkUpstream` 里 `callUpstream` 没有注入 `fetchImpl`**（`plugin/main.ts:238`）：与 M3 的可测试性诉求一致，接缝留出来即可。

## AC1–AC11 逐条实现现状

| AC | 判定 | 实现现状与证据 |
| --- | --- | --- |
| **AC1** 增强 3 次全中 / 停用后 4 个写法 0 命中 | **未验证（实现就绪）** | 判据依赖真实百炼调用与固定音频 `spikes/spike3/T1.wav`，本轮不跑。相关实现（`vocabulary` 注入、`SUPER_WEIGHT`、语言与文本提取）在流水线测试里用桩上游验证过请求体形态与文本提取顺序；`MEMORY.md` 记录本机冒烟时增强组单次 5/5 命中。**停用后的基线复测未做**，且 B1/B2 会让「停用 → 再启用」这一段失败。 |
| **AC2** 面板新增 `Magpie` 后下一次转写生效 | **实现具备，运行时未验** | 面板 add → `mutateGlossary` → 原子写（`main.ts:604-627`），每次转写同步读盘（`server.ts:537` 的 `readGlossary(glossaryFile)`），无缓存，逻辑上一定生效。未在桌面面板里点过。 |
| **AC3** 外部编辑器改 `glossary.json` 后下一次转写生效 | **实现具备，运行时未验** | 每次请求 `readGlossary`，不缓存。**但注意 M2**：外部编辑如果写进一条违规词条，下一次面板写操作会把它删掉。 |
| **AC4** 桩 500 → 有文本 + 状态栏「直连降级（无热词）」；桩 401 → 非 2xx + 日志错误码 | **已实现且单测覆盖**（真实进程未验） | `tests/server-pipeline.test.ts`：「主链路 500 降级…状态栏直连降级」「主链路 401 不降级，返回 502 与上游状态码…日志脱敏」。状态栏文案 `直连降级（无热词）` 与 `错误：上游转写失败（401）` 与设计表逐字一致。**未验证点**：`ALMA_VOICE_GLOSSARY_UPSTREAM` 在真实 Alma 进程里的接线（M5）。 |
| **AC5** 停用后 `whisper.provider` 与 `openai-compatible` 恢复、转写成功 | **有缺陷** | 干净的「启用 → 停用」路径正确（`buildRestorePatch` 逐字段核对，单测覆盖快照与恢复补丁）。**但 B2**：任何一次插件刷新或「停用插件后重新启用」之后，快照被清空且不再重存，停用命令无法恢复设置，本条直接失败。 |
| **AC6** 在 Alma 设置里停用插件后转写仍成功 | **有缺陷（同 B2 的上游）** | `dispose` 先恢复设置再关端口，顺序与设计一致，单次停用插件本身是对的（`featureEnabled` 不变、端口释放、面板/命令/状态栏释放）。**但**：`dispose` 清空快照（`main.ts:861`），用户之后若把这个插件重新启用，参见 B2。另外正常退出 Alma 是否调用 `dispose` 仍待桌面端实测（技术设计待确认项 5）。 |
| **AC7** 重启 Alma 后 15 秒内 `provider` 仍为 `openai-compatible`、`/healthz` 通过、状态栏「术语库增强」 | **实现具备，运行时未验** | `activate` 顺序为读设置 → 绑端口 → `selfCheck` → `PUT` 对齐 → 回读校验 → `state.onEnabled()`（`main.ts:723-766`）。自检走 `GET /healthz` 不调上游、不花钱，符合设计。超时预算内（<1 秒本地回环）。 |
| **AC8** 端口被占用时启用失败、设置不变、通知给端口冲突原因 | **实现具备，运行时未验** | `main.ts:346-353`：`EADDRINUSE` → `STATUS_TEXT_PORT_BUSY`（「端口 23901 被占用」）→ 通知 + 状态栏 `错误：端口 23901 被占用`，此时尚未写过全局设置，设置天然不变。**注意 M4**：只有 `wasEnabled=true` 的重启分支例外。 |
| **AC9** 哨兵密钥不出现在术语库 / 日志 / logger / 控制台，且日志无音频与文本 | **实现具备，部分单测覆盖** | 日志文件层面已有断言（`tests/server-pipeline.test.ts`：`raw.includes(TEST_API_KEY) === false`、`raw.includes("帮我核对") === false`、`raw.includes("Magpie") === false`、`raw.includes("input_audio") === false`）。所有出站文本统一走 `redactSummary`（`sk-…` 与 `Bearer …` → `<redacted>`，截断 200），`safeLog`/`notify` 都套了这一层。**未覆盖**：`context.logger` 输出与 Alma 控制台日志没有测试断言（`main.ts` 无测试，M3）；快照与插件私有设置里也不含百炼密钥（`tests/settings-bridge.test.ts` 有断言）。 |
| **AC10** 桩上游检查 `vocabulary`：非法权重/超长词条被拒；停用词不进；2100 条时 ≤2000 且权重 50 ≤50 且符合截断规则 | **已实现且单测覆盖**（真实进程未验） | `tests/glossary.test.ts` 覆盖：`validateWeight` 拒绝 0/6/-1/4.5/100、`validateTerm` 拒绝 16 字符与 8 片段、`normalizeEntry` 的 skip/repair 两模式、`buildVocabulary` 的「超级热词前 50 + 其余按权重降序到 2000」、停用词不占额度、60 个超级 + 2041 个普通时键数恰好 2000、权重 50 的键恰好 50、权重 1 的那条被截断、`truncated` 计数正确。流水线测试另外断言了停用词不出现在请求体里。 |
| **AC11** 导出再导入字段一致；损坏 JSON 被拒且现有词库不变 | **已实现且单测覆盖** | `formatExport`/`exportGlossary`/`parseImportText` 往返相等（`tests/glossary.test.ts`）；`parseImportText("{ not json")` 与 `version`、`entries` 结构不符都整次拒绝，`runImport` 在 mutate 之前就返回，现有词库不被改写。补一条提示：导入是**追加合并**，同名字段不会被覆盖（与设计一致），因此「导出再导入」在已有同名词条时不会改回原值，验收时要注意比对口径。 |

## 未能静态确认、需要运行时验收的点

1. **B1/B2 的修复必须回归验证**：`start → stop → start` 之后转写仍 200；「refresh 之后执行停用命令」仍能恢复 `whisper.provider` 与 `openai-compatible`。
2. 桌面客户端 5 项（技术设计待确认项 1–5）：`PUT /api/settings` 的生效延迟、客户端是否强制 `apiKey` 非空、客户端单次转写超时 T（决定超时预算要不要收紧）、真实录音的格式与请求头（本地服务不重采样，只解析 WAV 头取真实采样率）、正常退出 Alma 是否调用 `dispose`。
3. `ALMA_VOICE_GLOSSARY_UPSTREAM` 在真实 Alma 进程里的接线与「必须在 Alma 启动前设好」的行为（本实现没有在真实进程里跑过桩上游，降级/400/401/超时只在 `tests/server-pipeline.test.ts` 的回环桩里测过；我用复现脚本 3 额外确认了 504 与客户端断开中止上游）。
4. AC1 的停用后基线复测（需要真实付费转写 3 次）。
5. AC6 的完整路径：在 Alma 设置里停用插件 → T1 转写仍成功。
6. AC9 在真实进程里对 `context.logger` 输出与 Alma 服务端控制台的检索（单测只覆盖了日志文件）。
7. 面板在桌面端的人工核对：增删改、权重下拉、超级热词开关、启用开关、导入路径输入框、损坏横幅、超过 500 条时的提示、`alma.postMessage/onMessage` 的实际收发（我核对了 Alma 服务端 `createPanel`/`postMessage`/`onMessage` 的实现，与 API 文档一致，但没在界面上点过）。
8. `dispose` 在真实 Alma 里是否真的在 5 秒内返回（M1 的理论超时路径需要制造「设置在慢响应 + 在途请求」的组合才能复现）。
9. 上游对 base64 音频体积的上限与「token 在 500 条热词后封顶」的机制（技术设计里仍是未确认项，与本轮实现无关）。

## 建议的修复顺序

1. **B1**（`server.ts` 信号量生命周期）+ 一条 `start → stop → start` 单测。改动最小、影响最大。
2. **B2**（`dispose` 不清快照 + `activate` 在快照缺失时重存）+ 一条覆盖 `main.ts` 的启停测试。
3. **M4**（重新对齐分支的失败语义与文案）、**M2**（写盘不再重写整份词库）、**M1**（`dispose` 总预算）。
4. **M3 / M5**（补编排层测试与 6 类流水线用例），之后进入 `vibe-verify` 跑 AC1–AC11。

以上 B1 与 B2 建议修完并补测后，再进入验收阶段；其余 Major 可以与验收并行，但 M2 和 M4 会影响 AC3 与 AC8 的验收口径，建议一起修。

---

## 复审（round 2）

- 复审对象：`e6b56f2`（相对 round 1 的 `deec05b` 只有一个提交，17 个文件 +2122/-197）
- 复审日期：2026-12-27
- 复审方式：不看实现者的结论，逐文件读 diff 与修复后的完整代码；跑单测两遍；用写在仓库外的独立复现脚本重跑 B1/B2/M2，并额外探测「停用恢复失败」这条它们没测的路径；核对新注入点的生产默认值、测试是否碰真实数据目录与真实百炼端点。未改任何源码、未安装/卸载插件、未调用真实百炼、未改 Alma 设置。

| 复审检查 | 结果 |
| --- | --- |
| `node --test tests/` | **115 项全部通过**（约 3.0 秒），连跑两次结果一致；`node --test tests/main.test.ts` 单跑 20 项通过 |
| 独立复现 B1（`enable → transcribe → disable → enable → transcribe`） | 第 2 次转写 **200**，状态栏「术语库增强」，`whisper.provider=openai-compatible`（round 1 同脚本是 503 `busy`） |
| 独立复现 B2（`enable → dispose → 新实例 activate → disable`） | dispose 后 `provider=dashscope / openai-compatible=null / 快照保留 / featureEnabled=true`；重新 activate 后停用 `settingsRestored=true`，最终 `provider=dashscope`、`openai-compatible=null`、快照清空 |
| 独立复现 M2（外部违规词条 + 面板写盘） | 新增后文件为 `["Magpie","手动加的词","Alma"]`，权重 10 原样保留 |
| 独立探测 N1（停用时恢复设置失败 → 再启用） | **发现新缺陷**：好快照被脏快照覆盖，随后停用把脏快照「成功」写回（详见下文 N1） |
| 真实数据目录是否被测试写过 | `~/.config/alma/voice-glossary/logs/voice-glossary.log` 的 mtime 仍是我复审开始前的 `2026-12-27 11:31:48`，本轮所有测试运行都没有写它 |

## 逐条复核

| 编号 | 结论 | 修复点与验证证据 |
| --- | --- | --- |
| **B1** | **已修复** | `plugin/server.ts:356-360`（信号量从常量改成 `let`）+ `plugin/server.ts:860`（`start()` 发现 `isClosed` 就重建）+ `plugin/server.ts:905-910 / 934-937 / 941-944`（`stop()` 全程受预算截断）。回归用例 `tests/server-pipeline.test.ts:757`（`stop → start → 转写 200`，并断言没有 `closing` 错误码、`inflight()` 可继续用）与 `tests/main.test.ts:466`（启用→停用→再启用）。这两条在旧代码上必然红（旧 `acquire()` 直接命中 `ClosedError` → 503）。我的独立复现同样 200。无新问题：`start()` 失败路径、`stop()` 时 `srv === null` 的早退路径都会让下一次 `start()` 正确重建。 |
| **B2** | **已修复** | `plugin/main.ts:986-1017`（`dispose` 恢复后不再 `persistSnapshot(null)`）、`plugin/main.ts:272-283`（`ensureSnapshot`）、`plugin/main.ts:469`（重新对齐分支补抓）、`plugin/main.ts:879`（`activate` 补抓）、`plugin/main.ts:523-524`（只有停用成功恢复、或确认没指向本插件时才清快照）。回归用例三条（`tests/main.test.ts:617 / 659 / 678`）。**但有残余缺陷 N1**（见下）。 |
| **M1** | **已修复** | `plugin/main.ts:982-984`（`deadline` / `remaining()` / `budgetFor()`）、`1007-1012`（读设置与恢复各按剩余预算收紧）、`1018-1022`（`server.stop({ budgetMs: max(200, remaining()) })`），`plugin/server.ts:905-910 / 934 / 941` 让 `stop()` 自身也被预算截断。最坏 `1500 + 1500 + 1000 ≈ 4000ms < 5000ms`；顺带把 `stop()` 默认最坏从 4400ms 压到 2400ms。用例 `tests/main.test.ts:889`（预算 700 / 设置超时 400 / 挂着在途请求，断言 `<1600ms`，实测 761–772ms；旧代码此路径会跑到 3000ms+）。 |
| **M2** | **已修复** | `plugin/glossary.ts:306-338`（`readRawEntries`，不做词条校验）、`349-364`（`classifyRawEntries`：合法 / 违规 / 重名三类槽位）、`364-401`（`mergeMutatedEntries`：按原始槽位合并、顺序不变、违规条目原样写回）、`410-421`（`mutateGlossary` 合并 + `JSON.stringify` 相等则不写盘）。用例 `tests/glossary.test.ts:309 / 363 / 399` 与 `tests/main.test.ts:760`。我另外核对了「有效词条上的外部未知字段」不会因为整份重写而丢（`normalizeEntry` 用 `...source` 保留，`plugin/glossary.ts:110-127`）。 |
| **M3** | **已修复** | 新增 `tests/main.test.ts`（20 项）：假 context + 复刻深合并语义的回环 `/api/settings` + 回环桩上游，覆盖未启用、启用成功、端口占用、启停循环、用户改道、重新对齐、上游 401、写入失败回滚、回滚也失败、B2 三种、面板增删改与非法输入、损坏拒写、导入导出、`dispose` 释放与预算。注入点 `plugin/main.ts:88-100` 我逐个核对了默认值（`process.env`/`PORT`/`GLOSSARY_FILE`/`LOG_FILE`/`EXPORTS_DIR`/`DATA_DIR`/`SETTINGS_TIMEOUT_MS`/`DISPOSE_BUDGET_MS`），生产调用 `activate(context)` 全部取默认，**没有改变生产行为**；`HOST` 仍固定 `127.0.0.1`（`plugin/main.ts:211`）。所有 `mutateGlossary` / `readGlossary` / `exportGlossary` / `appendLogLine` 都已显式传注入路径（我 grep 过 `plugin/main.ts`，无裸调用）。 |
| **M4** | **已修复** | `plugin/main.ts:378-385`（三档 `failureNotice`）、`394-401`（`rollbackEnable` 返回三档结局）、`449-455`（重新对齐 + 上游不通 → `kept-running`，不关服务）、`439-443`（端口占用且原本启用 → 先回滚再定结局）。用例 `tests/main.test.ts:598`（重新对齐失败后 `/healthz` 仍 ok、设置仍指向本插件、通知不再写「保持原通道」、停用仍能恢复）与 `:531`（首次启用 401 仍写「保持原通道」）。裁定见下文①。 |
| **M5** | **已修复** | `tests/server-pipeline.test.ts` 新增：429 不降级（553）、403 不降级（570）、超时且预算不足不降级 → 504（587）、超时后预算够就降级且日志 `hotwords=0`（605）、`Content-Length` 413（659）、chunked 累计 413（679）、并发 1 / 队列 1 → 503 busy（703）、客户端断开中止在途上游 + 日志 `client_closed`（730）、`/healthz` `glossary:corrupt`（537）、`stop → start`（757）、`stop({budgetMs})`（787）。env 接线这条也补上了：`resolveUpstreamEndpoint` 在 `tests/main.test.ts:277` 做兜底断言（label 必须是 `stub`），「启用成功」用例另断言返回值与 `/healthz` 的 `upstream === "stub"` 以及日志里的 `upstream` 字段。 |

### Minor（round 1 的 13 条）

| # | 结论 | 说明 |
| --- | --- | --- |
| 1 `enabled` 缺省 true | 接受（保留行为 + 记档） | 行为未改（`plugin/glossary.ts:111`），`MEMORY.md` 决策里写明了「沿用宽松默认、没改成缺失即跳过」。符合我原来「二选一、记一句」的建议。 |
| 2 启用/停用互斥 | 已修复 | `plugin/main.ts:157 / 408 / 509`：`mutating` 守卫同时覆盖 enable 与 disable，且 `runDisable` 补了 `try/finally` 与 `postPanelState()`（旧代码里停用失败时不会推面板状态）。 |
| 3 `extractText` trim | 已修复 | `plugin/upstream.ts:263-273` 改走 `joinSegments`（每段 `trim()`、按中日韩规则决定插空格）；用例 `tests/upstream.test.ts:226` 三条断言覆盖英文、中文、中英混排。 |
| 4 降级成功日志 hotwords | 已修复 | `plugin/server.ts:695-701`：`tier === "enhanced"` 记真实注入数，`tier === "fallback"` 记 0；失败日志（`tier=none`）仍记主链路尝试注入的数量。裁定见下文②。 |
| 5 空 env 不 warn | 已修复 | `plugin/upstream.ts:31-49`：只有「没设这个变量」才静默回退；空串 / 纯空白给「为空，已忽略」，其他给「不是回环地址，已忽略」。用例 `tests/upstream.test.ts` 空串与纯空白两条。 |
| 6 损坏备份无界 | 已修复 | `plugin/glossary.ts:230-247`：`Set` 换成有界数组（上限 32，FIFO）。 |
| 7 原子写健壮性 | 已修复 | `plugin/glossary.ts:259-291`：写失败与改名失败都 `unlinkSync` 临时文件并抛出原始错误，改名后尽力 `fsync` 目录。用例 `tests/glossary.test.ts:279`（把目标路径做成目录造 `rename` 失败，断言不留 `.tmp-` 且目标未被破坏）。 |
| 8 `parseImportText` 的 `[` 前缀 | 已修复 | `plugin/glossary.ts:452-489`：`{` 必须先解析成 JSON（失败整次拒绝）；`[` 先试 JSON 数组，失败回落按行纯文本。 |
| 9 `install.mjs` 不清理旧文件 | 已修复 | `scripts/install.mjs:36-44` 先删「目标目录里仓库已不存在的文件」并打印清单。只删普通文件、不递归。**未运行**（本轮不装/卸插件），仅静态核对。 |
| 10 未用常量 | 已修复（留 1 个 Nit） | `GLOSSARY_DIR` 现在被 `DATA_DIR` 引用（`constants.ts:46-47`）、`UPSTREAM_TIMEOUT_CAP_MS` 现在被 `plugin/server.ts:351` 引用、`PROTECTED_FIELDS` / `GLOSSARY_KNOWN_FIELDS` 已删。仅剩 `STATUS_TEXT_PORT_BUSY`（`constants.ts:77`）导出后无人引用 → N4。 |
| 11 超时预算分档 | 接受（已加注释） | `constants.ts:18-21` 注明「取默认档（T ≥ 20 秒），等桌面端量到 T 后再按设计表收紧，单次超时不超过 CAP」。 |
| 12 `activate` 覆盖用户通道 | 接受（已加可见日志） | `plugin/main.ts:890-897`：`whisper.provider` 从非 `openai-compatible` 改成 `openai-compatible` 时写一条 `info` 日志。行为未变（仍是设计要求的对齐）。 |
| 13 `checkUpstream` 没注入 `fetchImpl` | 已修复 | `plugin/main.ts:317` 传 `fetchImpl`。 |

## 新发现问题

### N1（Major）`runEnable` 的首次启用分支无条件覆盖快照，会把「停用恢复失败后唯一的好快照」换成指向本插件的脏快照，此后停用反而「成功恢复」成打不通的端口

- 位置：`plugin/main.ts:461-467`（`if (!wasEnabled)` 分支，`await persistSnapshot(captureSnapshot(before.settings, now()))` 无条件覆盖）；对照 `plugin/main.ts:523-524`（停用时恢复失败**故意**保留快照，注释写着「恢复失败要留着，下次停用/激活还能再试」）、`plugin/main.ts:272-283`（`ensureSnapshot` 已经有「当前设置指向本插件时不要抓脏快照」的口径，但这个分支没走它）。
- 触发（三种，最后收敛到同一个状态）：①停用命令的恢复 PUT 失败（Alma 设置接口 5xx / 超时）；②`activate` 的 `abandonActivate` 恢复了脏指向但 PUT 失败；③启用流程在 `PUT` 成功后、`persistFeatureEnabled(true)` 之前被打断（崩溃/被杀）。三者都留下：`featureEnabled=false`、全局设置仍指向 `127.0.0.1:23901`、快照仍是启用前的原值（好快照）。
- 后果：用户这时点「启用」（不必重启 Alma，`activate` 的自愈分支就不会跑），`wasEnabled=false` → 第 6 步把好快照覆盖成 `{whisper.provider: "openai-compatible", openaiCompatible: {baseUrl: "http://127.0.0.1:23901", apiKey: <本地 token>}}`。再点「停用」，恢复 PUT **成功**，于是全局设置被写回这个脏快照：`whisper.provider=openai-compatible`、`baseUrl` 指向已关闭的端口、`featureEnabled=false`，插件还通知「语音术语库增强已停用，识别通道已恢复」。原 provider 值（`dashscope`）永久丢失，Alma 每次语音输入 502，直到用户手工到 Alma 语音设置里切回 dashscope——这正是 B2 要消灭的结尾。
- 复现（仓库外脚本，`FAIL_PUT` 一次）：
  ```
  停用（恢复 PUT 失败）: restored=false, warning="HTTP 500", provider=openai-compatible,
                         snapshotStillGood=true, featureEnabled=false
  再次启用:              ok=true
  启用后的快照:          whisper.provider=openai-compatible, openaiCompatible.baseUrl=http://127.0.0.1:52807,
                         dirtySnapshot=true（原好快照的 whisper.provider 是 dashscope）
  再次停用:              restored=true, provider=openai-compatible, openaiCompatible.baseUrl=http://127.0.0.1:52807
  ```
- 说明：这不是本次修复**新引入**的（旧代码第 6 步同样是无条件覆盖），但它与本次新增的 `ensureSnapshot` 口径不一致，而且直接抵消了 round 2 在停用侧刚立的规矩（「恢复失败要留着」）。现有 115 项测试没有覆盖这条路径。
- 建议修法（约 6 行，与 `ensureSnapshot` 同口径）：
  ```ts
  if (!wasEnabled) {
    const before = await readSettings();
    if (!before.ok) { await server.stop(); return fail(STATUS_TEXT_SETTINGS_UNREADABLE, "settings_unreadable", "untouched"); }
    if (snapshot && isLocalPointer(before.settings, localBaseUrl)) {
      // 上一次停用/激活的恢复没成功，设置还指向本插件：这份旧快照是唯一的原值，不能被脏值覆盖
      safeLog("warn", "启用：当前全局设置已指向本插件且已有快照，保留旧快照");
    } else {
      await persistSnapshot(captureSnapshot(before.settings, now()));
    }
  }
  ```
  并补一条回归测试：「`failPutTimes=1` 让停用的恢复失败 → 再次启用 → 断言快照仍指向 `dashscope` → 再次停用 → 断言 `whisper.provider === "dashscope"`」。

### N2（Minor）端口占用且原本启用着、回滚又失败时，通知写着「本地服务继续运行」，但这条路径本地服务根本没起来

- 位置：`plugin/main.ts:439-443`（`start()` 失败的 EADDRINUSE 分支 → `rollbackEnable(true)`）→ `plugin/main.ts:397-399`（恢复失败返回 `kept-running`）→ `plugin/main.ts:380-382`（文案固定为「本地服务继续运行，全局设置仍指向本插件」）。
- 原因：`kept-running` 的文案是按 `rollbackEnable` 的入参写的，没考虑「服务本来就没在监听」这种情况。此时全局设置确实仍指向本插件（用户语音 502 是真的），但「本地服务继续运行」是假话，用户可能以为服务还在、只是上游不通。
- 建议：给 `kept-running` 再拆一档（或在 `failureNotice` 里加 `serviceListening` 参数），文案改成「全局设置仍指向本插件，本地服务未在监听」；同时把这条也断言进 `tests/main.test.ts`。触发条件与 N1 同族（要连续两次失败），故列为 Minor。

### N3（Nit）同名违规词条与被删的合法词条并存时，删掉合法词条后违规词条留下

- 位置：`plugin/glossary.ts:364-401`（`mergeMutatedEntries`：`invalid` 槽位永远原样保留，不看 `nextKeys`）。
- 复现：文件里 `[{term:"Alma",weight:10},{term:"Alma",weight:3}]`，面板删除「Alma」后文件剩 `[{term:"Alma",weight:10}]`。功能上无害（读盘仍 skip，不进 vocabulary），但面板提示「已删除「Alma」」而文件里还有一条同名条目，验收时若直接 grep 文件会困惑。
- 建议：面板删除反馈里补一句「另有 N 条同名条目因违规被跳过，未删除」，或在技术设计的「写盘合并」段落里记一句这个语义。

### N4（Nit）`STATUS_TEXT_PORT_BUSY` 导出后无人引用

- 位置：`plugin/constants.ts:77`。`portBusyText(port)` 已经接管了所有用法（`plugin/main.ts:438 / 850`）。建议删掉这个常量，或至少注明只作兼容保留。

### N5（Nit，文档一致性）技术设计第 308 行与实现有偏差

- `docs/TechDesign-AlmaVoiceGlossary-MVP.md:308` 写「`featureEnabled` 已为 true 时走重新对齐分支，不重存快照」，实现的 `ensureSnapshot` 在快照**缺失**时会补抓（`plugin/main.ts:469 / 879`）。行为是对的（正是 B2 的修复），建议把设计那句补成「不重存快照；快照缺失时按当前设置补抓一次，已有快照不覆盖，当前设置已指向本插件时只 warn 不抓」。同理建议把日志字段口径（降级成功时 `hotwords/superHotwords` 记 0）同步到设计的日志表，免得验收按文档断言时对不上。本轮我不改其他文档。

## 对实现者 4 个拿不准点的裁定

1. **M4 选「重新对齐启用失败保持本地服务运行 + 如实通知」——同意，并建议顺手修 N2。** 全局设置本来就指向本插件，此时把端口关掉只会把本来还能用的本地服务也停掉（叠加 B1 修复前的 503 陷阱，代价更大）。保持运行 + 如实通知 + 停用命令仍可恢复，语义与 PRD「关键失败状态」一致，也让「设置指向哪里」与「服务在不在」不再自相矛盾。唯一要补的是 N2 那段文案。
2. **降级成功日志 `hotwords`/`superHotwords` 记 0——同意。** 字段语义收紧为「**这次成功响应**对应的请求实际带了多少热词」，`tier=enhanced` 记真实值、`tier=fallback` 记 0，失败日志（`tier=none`）仍记主链路尝试注入的数量。读日志的人不会再看到「带了 200 个热词还降级了」。建议把这条口径写进技术设计的日志字段表（N5）。
3. **`mutateGlossary` 重名条目「跟着主条目一起留/删」——同意。** 重名条目本来就被读盘 skip、面板根本看不见，让它跟着主条目走，避免了「面板上删不掉、文件里却一直在」的幽灵条目；保留原文也不违背「不删别人写的东西」（删的是用户在面板上明确删掉的术语）。代价只有 N3 那条同名违规条目的边角，可以接受。
4. **快照缺失且设置已指向本插件时只 warn 不抓脏快照——同意，这是四条里我最认同的一个。** 把已经指向本插件的值当「原值」存下来，会让停用命令「成功恢复」到一个打不通的端口，比现在更糟；不抓 + 停用时用 warning 通知如实告知（`plugin/main.ts:523-528`），至少把真相交到用户手上，而且以后真出现可恢复的设置时（比如用户手工切回 dashscope）还能再抓。可选加强（非必须）：这种情况在状态栏 tooltip 里加一句「没有可恢复的原始设置」会比只写日志更容易被看到，但那要动 `state.ts` 的 tooltip 文案，建议留到验收后再说。

## 安全 / 边界回归

- **没有新增密钥泄漏路径**：新增代码只把 `reason`、`describeError()` 结果与状态文案写日志/通知，全部经过既有 `redactSummary`；N1 的脏快照里会带上本地 token，但快照本来就只存在插件私有设置里（`context.settings`），与 `localToken` 同一处，不落盘到术语库、不进日志、不进通知。`tests/main.test.ts:429-432` 断言日志里既没有百炼密钥也没有本地 token。
- **权限未扩大**：`plugin/manifest.json` 与 `plugin/panel.html` 相对 `deec05b` **零改动**（`git diff --stat` 为空）。
- **监听边界未放宽**：`HOST` 仍固定 `127.0.0.1`（`plugin/main.ts:211`、`plugin/server.ts:348`）；测试里的 `listen` 全部绑 `127.0.0.1` 的临时端口（`port 0`）或注入端口，不占 23901。
- **测试不会打到真实 DashScope**：`tests/main.test.ts` 用 `deps.env` 覆写 `ALMA_VOICE_GLOSSARY_UPSTREAM` 为回环桩裸 origin，并在 `setup` 里对 `resolveUpstreamEndpoint(deps.env).label === "stub"` 做兜底断言（不满足直接抛错，后续 `enable()` 根本不会跑）；`tests/server-pipeline.test.ts` 直接给 `createTranscriptionServer` 注入桩 URL（不经 env）；`tests/upstream.test.ts` 只测 URL 字符串处理、无网络；`tests/settings-bridge.test.ts` 用注入的 `fetchImpl`。我 grep 过 `tests/` 里的所有 `fetch(` 与 `listen(`，目标全是 `h.localBaseUrl` / `env.base`（回环临时端口）。
- **测试不碰真实数据目录**：`tests/main.test.ts` 与 `tests/server-pipeline.test.ts` 的术语库/日志/导出全部在 `fs.mkdtempSync(os.tmpdir())` 里；`plugin/main.ts` 的所有路径都走 `deps.* ?? 常量` 且调用点都显式传参。实测 `~/.config/alma/voice-glossary/logs/voice-glossary.log` 的 mtime 在我两轮跑测试后保持不变（`2026-12-27 11:31:48`）。
- **`scripts/install.mjs`**：只做静态核对（本轮不装/卸插件）。新增的清理只删「目标目录里不在源列表中的**普通文件**」，不递归、不删子目录，且打印清单；唯一可议之处是用户若手工往 `~/.config/alma/plugins/voice-glossary/` 放了额外文件会被删——考虑到该目录本就是仓库 `plugin/` 的镜像，可接受。

## 复审后的最终结论

**需再改**（只剩 1 项，改动很小）。

- B1、B2、M1、M2、M3、M4、M5 **全部核实已修复**，且都有能抓住原缺陷的回归测试（不是空转：我逐条比对了旧代码路径，它们都会让新用例变红；另外用自己的独立脚本重跑了 B1/B2/M2 三条主路径）。
- round 1 的 13 条 Minor：10 条已修复、3 条我接受为「保留行为 + 记档」，剩余 2 个 Nit（N4 常量、N5 文档）。
- `node --test tests/` **115 项全绿**，连跑两次稳定；编排层从 0 项变成 20 项。
- **唯一需要再改的是 N1**（`plugin/main.ts:461-467`：首次启用分支无条件覆盖快照），修法约 6 行 + 1 条回归测试，见上文。

修完 N1（并建议顺手带上 N2 的文案）后，我认为**不需要再做一轮完整复审**：改动局限在 `runEnable` 的快照分支，用上面那条新用例就能自证；可以直接进入 `vibe-verify` 跑 AC1–AC11。届时 AC5/AC6 才具备「实现无缺陷、可以真机验收」的前提（round 1 时它们是被 B2 阻断的，现在只剩 N1 这条需要先制造失败才能触发的路径）。

### AC 判定变化（相对 round 1）

| AC | round 1 | round 2 |
| --- | --- | --- |
| AC5 停用恢复原设置 | 有缺陷（B2） | **实现具备，待运行时验收**（B2 已修；N1 是「先失败一次再启用」的残余路径，修掉后无已知缺陷） |
| AC6 在 Alma 设置里停用插件后仍能转写 | 有缺陷（B2 上游） | **实现具备，待运行时验收**（`dispose` 仍先恢复设置再关端口，且不再清快照） |
| AC1–AC4、AC7–AC11 | 见 round 1 表 | 判定不变；AC1 的「停用 → 再启用」段不再被 B1 阻断；AC9 的日志断言随 `tests/main.test.ts` 扩展到本地 token 与百炼密钥两条 |
