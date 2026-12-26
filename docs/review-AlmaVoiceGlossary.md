# Alma 语音术语库：需求阶段审阅报告

审阅对象：
- `docs/research-AlmaVoiceGlossary.md`（下称「研究」，引用格式 `research:行号`）
- `docs/PRD-AlmaVoiceGlossary-MVP.md`（下称「PRD」，引用格式 `PRD:行号`）

审阅依据：`vibe-review`、`vibe-prd`（含 `references/cli-output.md`）、`D:\Alma\alma-server\lib\server.mjs`、`D:\Alma\alma-server\lib\whisper.worker.js`、`D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`、`D:\Alma\Alma.exe`（原生桌面客户端 Go 二进制符号与静态反汇编字符串/调用点），以及只读接口 `GET /api/settings`、`GET /api/whisper/models`、`GET /api/plugins`。

边界声明：
- 本次审阅**没有修改任何原文档、Alma/Magpie 配置或服务端源码**，没有调用付费百炼接口，没有写入测试插件。
- 下文明确区分「已验证（本次实际跑了源码核查/只读接口核查）」与「证据缺口（仍需运行时实测，静态源码无法定案）」。
- 本报告所有结论均为规划文档审阅意见，未把任何验收标准当作已执行通过的证据。

---

## 一、总体判断

**结论：需修订（修订通过后再进入 `vibe-techdesign`）。**

方向是对的：放弃不支持热词的 `qwen3-asr-flash`、改用已实测热词有效的 `qwen-audio-3.1-asr-flash` + `parameters.vocabulary` 即时热词、通过 `openai-compatible` 通道接本地中间层，这条主路线与已验证事实一致；PRD 的 `Handoff Context` 和末尾 CLI JSON 元数据块在格式契约上也基本合规。

但当前版本有 5 个阻断级问题（P0）：
1. 把「端点不可达/停用后由 Alma 自动落本地 whisper 兜底」当成既定行为——源码已证伪，`openai-compatible` 不可达时服务端直接回 502，且本机根本没有下载任何本地 whisper 模型。
2. 本地服务内回退「本地 whisper small」无插件公开 API 支撑、无本地模型、与插件同进程架构冲突，属于不可交付的过度设计；`dashscope` 直连回退也缺错误分类与防递归，且未规定失败时必须返回非 2xx（返回 200 会被 Alma 静默吞成空文本）。
3. 改全局设置的通道未写清：`context.settings.update` 只写插件私有配置，改不到 `whisper.provider`；真正生效的 `PUT /api/settings` 链路（含 baseUrl 拼接规则）没有写进接口事实。
4. 插件生命周期（自动激活、`dispose` 5 秒超时、`refresh`、异常退出后残留指向死端口的持久化设置）与「启用/停用增强」状态没有闭环，按现状实现极易出现「重启后或停用插件后语音输入直接坏掉」。
5. 密钥只从 `DASHSCOPE_API_KEY` 环境变量读，既忽略本机已配置好的 `speechProviders.dashscope.apiKey`，又与「密钥不落明文」承诺冲突，也没有启用前 preflight（key 缺失/端口占用时先切设置会把语音链路直接切坏）。

---

## 二、已核对无误的事实（可保留，不需要推翻）

1. **百炼热词模型边界与模型选择**（research:9、48；PRD:9、33）：`qwen3-asr-flash` 不支持热词，`qwen-audio-3.1-asr-flash` 支持 `parameters.vocabulary` 即时热词且本机实测「奇源/洛科/玄枢 → 祺元/洛柯/璇枢」有效。与本次给定的已验证事实一致。
2. **Alma dashscope 通道不带热词参数**（research:9）：
   - `server.mjs:8984` `FUa`：`qwen3-asr-flash` 走 `qwen-asr` 分支（`mki`），请求体 `parameters` 为 `{ asr_options: { enable_itn: false, ...(language?{language}:{}) } }`；`asr_options` 在全文命中 2 次（另一处不在该分支），不传 `vocabulary`/`vocabulary_id`/`speech-biasing`。
   - `/^qwen-audio-\d/` 走 `qwen-audio-asr` 分支（`qUa`），`parameters` 只有 `format`、wav 时的 `sample_rate: "16000"`（字符串）和可选 `language_hints`。
   - 小修订建议：research:9 写「`qwen-audio-3.x` 走 qwen-audio-asr 分支」不够精确，源码正则是 `/^qwen-audio-\d/`（所有 `qwen-audio-<数字>` 开头模型），`sample_rate` 也只在 wav 分支写入；`enable_itn` 在 qwen-asr 分支固定为 `false`（不是透传用户开关）。
3. **`openai-compatible` 配置读取条件**（research:11；PRD:45）：`server.mjs:8987` `A_i` 对 `openai-compatible` 只强制 `baseUrl` 非空，`apiKey` 可选。服务端 `/api/speech/transcribe` 入口（`server.mjs:15163`）及 raw body 25MB 上限均与文档一致。
4. **响应结构差异**（PRD:47）：`server.mjs:8984` `hki` 与 `qUa` 确认 `qwen-audio-3.1` 的文本在 `output.sentence` 下，与 `qwen3-asr-flash` 的 `output.choices[0].message.content` 不同。注意 `hki` 对 `output.sentence` 同时兼容对象（`r.text`）和数组（`jG(r.map(i=>i.text))`），本地归一化建议两种都兼容。
5. **不用托管个人词典是对的**（research:25）：`VoiceDictationDictionary` 属另一套 permit/账号链路，与本机 `whisper.provider` 无关；「明确不做」里排除它是合理范围控制。

---

## 三、必改问题（按严重度排序）

### P0-1 服务端没有「openai-compatible 不可达自动落本地 whisper」的兜底，且本机未下载本地 whisper 模型

- **性质**：已验证缺陷（与现有事实冲突）。
- **位置**：
  - `research:20`（架构图把 `local → 本地 whisper small（兜底）` 画在 `/api/speech/transcribe` 服务端分发树下）、`research:70`（列为未验证）
  - `PRD:21`（MVP 回退档）、`PRD:39`（决策五「本地转写服务进程整体不可用时，语音输入依赖 Alma 自身兜底」）、`PRD:53`（失败状态「本地转写服务未启动或端口被占用：语音输入走 Alma 自身兜底」）、`PRD:68`（AC4「结束本地转写服务进程或停用插件后，语音输入仍然可用，状态栏显示服务未就绪或已停用」）、`PRD:121`（metadata `successMetrics`「识别失败或服务不可用时语音输入不中断」）。
- **触发条件**：`whisper.provider` 已被切到 `openai-compatible` 且 `baseUrl` 指向本地端口，而本地服务未监听（未启动、端口被占、插件停用、插件激活失败、或宿主进程崩溃后重启时插件尚未完成激活）。
- **影响**：语音输入直接报错（HTTP 502），用户口述内容丢失；AC4、research 架构图、metadata 成功指标在现状架构下必然失败。此外：
  - `deactivatePlugin`（`server.mjs:12267`）会调用 `gb.removePluginItems(e)` 移除该插件所有状态栏项，因此「停用插件后状态栏显示已停用」不可能由插件自己的状态栏项实现。
  - 端口被占用时若已把 `baseUrl` 指过去，Alma 会把用户录音 POST 给一个身份不明的本地进程（音频外泄给非预期接收方），而不是「走兜底」。
- **证据（本次已跑）**：
  - `server.mjs:15163` `transcribeSpeech` 只调用 `ML(r, {mimeType, fileName:"speech.wav", language})`；`ML`（`server.mjs:8987`）按 `Mpn` 分发到云端分支，其中 `openai-compatible` 走 `n_i`（`server.mjs:8985`）。`n_i` 遇到非 2xx 或网络错误直接 throw，`transcribeSpeech` 的 catch 固定 `n.status(502).json({error:u})` 并打 `console.warn("[speech] cloud transcription failed:", u)`。整条链路**没有任何本地 whisper 调用**。
  - `Mpn` 依赖 `STT_PROVIDER_IDS`（`g_i=["deepgram","soniox","dashscope","doubao","mimo","assemblyai","gladia","openai-compatible"]`），不含 `local`。
  - `server.mjs` 内的本地 `WhisperService`（`jRe` + `whisper.worker.js`）只被 Telegram 等 `MessageBridge` 语音处理调用，且有 `isModelDownloaded` 前置判断，不服务 `/api/speech/transcribe`。
  - 本地 whisper 实际由桌面客户端 `Alma.exe` 的 `spNodeWhisper`（`speech_whisper.go`）承担；`spStart.func1` 在未下载模型时报 `speech.modelNotDownloaded`（"Speech model not downloaded. Go to Settings > Speech to download."）。
  - 本次只读请求 `GET http://127.0.0.1:23001/api/whisper/models` 返回：`{"downloadedModels": [], "modelsDir": "C:\\Users\\17480\\AppData\\Roaming\\alma\\whisper_models"}` —— 本机一个本地 whisper 模型都没下载，`small` 兜底当前不可用。
- **建议修改**：
  1. 删掉所有「Alma 自身兜底会自动接住 openai-compatible 故障」的表述；research 第 20 行把 local whisper 从服务端 `/api/speech/transcribe` 分发图里移出去，注明它是桌面客户端在非云端 provider 下的独立本地路径，且当前本机模型未下载。
  2. 区分两种状态分别写需求和验收：
     - **本地 HTTP 服务仍在监听，但上游百炼失败**：由本地服务在进程内做受限回退（见 P0-2），此时状态栏由插件更新降级原因。
     - **本地 HTTP 服务不监听（端口不可达）**：Alma 服务端只会返回 502。插件能控制的只有「正常停用/停用插件时在 `dispose()` 里恢复全局设置」（见 P0-4）；对于宿主进程崩溃导致的残留设置，PRD 必须写明恢复策略（如下次启动 `activate` 时检测端口未就绪并先恢复/重绑，以及提供独立的一键恢复命令/操作说明），不能承诺「自动无感兜底」。
  3. 端口占用处理改为「保持原设置不变、启用失败并明确提示端口冲突（或换用新空闲端口）」，绝不把 `baseUrl` 指到未通过身份握手的端口。
  4. 删除 AC4 中「结束本地转写服务进程」和「停用插件后状态栏显示已停用」的不可实现组合（插件停用后其状态栏项已被移除），改成可测的「执行停用命令后恢复原设置，语音输入可用」与「在系统设置里停用插件后，语音输入仍可用（恢复原设置），且不再依赖插件状态栏项」。

### P0-2 本地服务内回退「本地 whisper small」不可交付；dashscope 直连回退缺边界，200 空响应会被静默吞掉

- **性质**：已验证缺陷（可行性/架构假设错误）+ 证据缺口（回退触发规则缺失）。
- **位置**：`PRD:21`（MVP 5）、`PRD:39`（决策五三档回退）、`PRD:54`（失败状态「百炼返回错误或超时：本地转写服务回退到 dashscope 直连或本地 whisper small」）、`PRD:67`（AC3「模拟百炼返回错误时，转写仍返回文本」）、`PRD:103`（metadata mustHave「三档回退与状态栏提示」）。
- **触发条件**：百炼 `qwen-audio-3.1-asr-flash` 返回 4xx/5xx/超时，触发本地服务回退；或用户在本地服务内尝试调用「本地 whisper small」。
- **影响**：
  - 插件拿不到公开的本地 whisper 接口。`PluginContext`（`server.mjs:9755` `FOi`）没有暴露 `WhisperService`；插件若自己调 `D:\Alma\alma-server\lib\whisper.worker.js` 或加载 `@fugood/whisper.node`，要自行解决模型下载（数百 MB，本机现在为 0 个）、PCM 解码与重采样、worker 生命周期，工作量远超 MVP。
  - 回退触发写的是「百炼返回错误或超时」一刀切：如果是 API Key 无效（401/403）、请求参数/热词非法（400）、额度耗尽或限流（429），用**同一个百炼账号/模型**做 dashscope 直连大概率继续失败，白付延迟甚至多扣一次费。
  - 若实现者想到「调用 Alma 自己的 `/api/speech/transcribe` 来回退」，由于当前 `whisper.provider` 已是 `openai-compatible` 指向本服务，会造成**无限递归**（自身请求打回自己）。
  - `n_i` 响应解析行为（`server.mjs:8985`）：拿到 HTTP 200 后 `JSON.parse`，若解析结果是对象但 `p.text` 不是字符串（例如返回 `{"error":"..."}` 但状态码是 200），`c` 会被置为 `""` 并当成功返回 `{text: ""}`，`transcribeSpeech` 以 200 返回空文本。错误被静默吞掉，用户看到「识别没出字」却不知道为什么。
- **建议修改**：
  1. MVP 砍掉「本地服务内回退本地 whisper small」，链路从「三档」改为「两档 + 显式失败」：
     - 档 1：术语库增强（本地服务 → `qwen-audio-3.1-asr-flash` + `vocabulary`）。
     - 档 2：本地服务内直接调百炼 `dashscope`（同模型 `qwen-audio-3.1-asr-flash` 但**不带热词**，或按明确规则指定的直连配置——建议写清是同模型不带热词还是回 `qwen3-asr-flash`，目前「dashscope 直连」没指明模型和参数）。仅对网络连接失败、超时、HTTP 5xx 回退一次。
     - 4xx（401/403/400/429）不做同接口盲重试；若因热词参数被 400 拒绝，可以考虑去掉 `vocabulary` 重试一次（这也应在 PRD 写明唯一允许的降级重试场景），其余 4xx 直接报错。
  2. 禁止回退逻辑调用 `/api/speech/transcribe`（防自递归），明确直接请求百炼 HTTPS 端点。
  3. 设定超时预算：本地服务调百炼单次超时（如 10–20s）和「主链路 + 回退」总超时预算必须小于 Alma 客户端转写超时，超时时本地服务返回 **非 2xx**（502/504）+ `{"error":"<简短错误码>"}`。强调：错误响应体不能带 API Key 或上游原始敏感信息（`n_i` 会把 `error`/`message`/`detail` 提取到错误消息里，`transcribeSpeech` 会 `console.warn` 打到服务端控制台日志）。
  4. AC3 同步拆成「主链路故障、回退成功」和「主链路与回退均失败（返回明确错误提示、不静默返回空文本）」两条可观测场景。

### P0-3 改全局设置的通道未指定：`context.settings.update` 改不到 `whisper.provider`

- **性质**：已验证缺陷（关键实现通道缺失，现有文字极易误导实现者用错 API）。
- **位置**：`research:11`、`research:69`；`PRD:20`（启用/停用命令改 Alma 设置）、`PRD:35`（决策三）、`PRD:39`（决策五「必要时让启用命令同时保留本地 whisper 兜底配置」）、`PRD:49`（只写权限需要 `network:localhost`）、`PRD:85`（Open question「插件写入 Alma 语音设置所需权限」）。
- **触发条件**：实现者按插件文档常识调用 `await context.settings.update("whisper.provider", "openai-compatible")` 来切换语音识别通道。
- **影响**：命令「执行成功」但 Alma 实际语音链路纹丝不动；停用命令也恢复不了全局设置，用户设置被悄悄污染或无法恢复。
- **证据（本次已跑）**：
  - `server.mjs:9755` `FOi`：`context.settings` 绑定的是 `getSettings:()=>n.settings` 与 `saveSettings`（`activatePlugin` 里 `n.settings=p` 并 `savePluginState` 存插件自身记录）。`context.settings.update`（`server.mjs:9778`）虽然检查 `settings:write`，但只读写**插件私有 settings 对象**，完全不写全局 `settingsData`。
  - 全局设置存在 SQLite `settingsData` JSON 里，HTTP 入口是 `PUT http://127.0.0.1:<port>/api/settings`（`updateSettings`，`server.mjs:14816`）。它做**深合并**（`p` 递归合并普通对象），不是整体替换 `speechProviders`；保存后调用 `broadcastSettingsSync("settings_updated", y)` 广播，并把返回 `{...y, needsEmbeddingRebuild:o}` 作为 HTTP 响应。
  - 客户端刷新机制已核查到（不是纯猜测）：`broadcastSettingsSync` 发 `{type:"settings_updated", data:n, timestamp:...}` 到 settings 同步客户端；`Alma.exe` 的 `(*App).syncSettingsEvent` 机器码里存在对 `settings` + `_updated`（长度 16）的立即数比较分支，命中后调用 `loadSettings` 重新拉取设置，`spCloud`/`settingAt` 随后从内存 settings 读取 `whisper.provider`。所以 `PUT /api/settings` 这条链路在机制上**能让运行中的桌面端刷新**，但 `loadSettings` 是异步拉取，PUT 刚返回的毫秒级窗口内立即口述存在竞态（见「证据缺口」一节）。
  - URL 拼接坑（`server.mjs:8985` `Dqa`）：`baseUrl` 若以 `/audio/transcriptions` 结尾（不区分大小写）则原样请求，否则去掉末尾 `/` 后追加 `/audio/transcriptions`。因此 `baseUrl=http://127.0.0.1:PORT` 会请求 `http://127.0.0.1:PORT/audio/transcriptions`；若 `baseUrl` 配成 `.../v1` 则会请求 `.../v1/audio/transcriptions`。PRD 只写「提供 `/audio/transcriptions` 兼容接口」没写 `baseUrl` 完整取值，容易两边路由对不上 404。
  - 端口发现：服务端默认监听 `127.0.0.1:23001`，读 `process.env.ALMA_PORT`（`XOn` 处确认），帮助文本注明只绑回环。插件与 server 同进程运行，`process.env.ALMA_PORT` 在进程内可读，但 `context` 对象本身没有 `serverBaseUrl` 字段。
- **建议修改**：
  1. 在 PRD「接口事实」中明确写出：
     - 改全局语音设置**不走** `context.settings.update`（那个只存插件自己的开关配置，配 `settings:write` 权限），而是插件内用 `fetch` 调 `PUT http://127.0.0.1:<ALMA_PORT||23001>/api/settings`。
     - 写入字段：`whisper.provider = "openai-compatible"`，`speechProviders["openai-compatible"]` 合并更新 `{ baseUrl: "http://127.0.0.1:<port>"（完整按 Dqa 规则对齐）, sttModel: <可选固定标识，或说明默认 whisper-1 的处理>, apiKey: <本地随机鉴权 token 或留空规则> }`，并注意 `A_i` 对 `openai-compatible` 的 `sttModel` 为空时 `n_i` 会默认发 `model="whisper-1"`——本地服务应忽略或自行固定上游模型，不盲信表单里的 `model`。
     - 启用前保存的原设置快照至少包含：`whisper` 子树（至少 `provider`，建议连 `language`/`model` 一并快照，恢复时按 `whisper` 对象写回）和 `speechProviders["openai-compatible"]` 原对象（因为 deep-merge 不会删除插件新加进去的键，恢复时若原对象原本不存在/为空，需把插件写入的 `baseUrl`/`apiKey`/`sttModel` 清回 `null` 或空串并验证——注意 deep-merge 对 `null` 会覆盖成 `null`，需在技术设计里实测恢复后的 `A_i` 判定是否符合预期）。
  2. 「插件写入 Alma 语音设置所需权限」从 Open questions 移除（结论：无需插件权限位，走回环 `PUT /api/settings`），替换为真正需要验证的「PUT 返回后桌面客户端异步 `loadSettings` 的生效时序确认」。
  3. 补充启用命令的顺序约束（先本地监听 + 健康检查 + preflight 通过 → 保存原设置 → PUT 新设置 → 确认设置已生效；任一步失败回滚到原设置，绝不留下半切状态）。

### P0-4 插件与本地服务同进程：自动激活、`activate` 无超时、`dispose` 5s、`refresh` 与设置恢复未闭环

- **性质**：已验证缺陷（PRD 的进程模型与生命周期假设和真实运行时不符）。
- **位置**：`research:23`（「插件能否常驻监听本地端口，留给技术设计阶段核实」）、`research:63`；`PRD:13`（重启后不做任何操作继续生效）、`PRD:20`（启用与停用）、`PRD:35`（决策三「假设插件可常驻监听本地端口、拥有 `network:localhost` 权限、并随 Alma 启动自动激活」）、`PRD:49`（权限需要 `network:localhost`）、`PRD:53`、PRD:68`、`PRD:70`（AC6）。
- **触发条件**：
  - 用户在 Settings → Plugins 里直接点「停用插件」（不点插件自己的停用命令）；
  - 插件热重载/更新/`POST /api/plugins/refresh`；
  - 插件 `dispose()` 关闭 server 但还有 keep-alive 连接没断开，超过 5 秒；
  - 其他已启用插件的 `activate()` 卡住或抛错，导致本插件激活延后/失败；
  - 卸载插件或更新插件版本。
- **影响**：
  - 停用插件或更新插件后，持久化的 `whisper.provider` 仍指向已关闭的本地端口 → 语音输入持续 502。
  - `refresh()` 先停用全部插件再重新激活，若 `dispose()` 每次都恢复原 `whisper.provider`，而 `activate()` 又假定自己开着、不重写设置，重载后功能处于「端口在听、设置却被恢复成 dashscope」的脱钩状态（反之亦然）。
  - 宿主进程崩溃/被任务管理器结束时 `dispose()` 根本不执行，磁盘里留下 `whisper.provider=openai-compatible`；下次启动若插件激活失败（`status="error"`）或用户手动禁用了插件，语音输入直接 502 且没有状态栏提示。
- **证据（本次已跑）**：
  - 插件不是独立子进程：`activatePlugin`（`server.mjs:12267`）在服务端进程内 `await import("file://...")` 后直接 `await c(r)`（调用 `activate(context)`），并且 `activatePlugin` **没有给 `activate()` 加超时**。`activateEnabledPlugins` 用 `for(let n of e) await this.activatePlugin(n.id)` 串行激活。
  - 启动链路：`server.mjs:14984` `ho.loadPlugins().then(()=>ho.activateEnabledPlugins())` —— 所有 `enabled` 插件启动时都会被激活。`activationEvents`（含 `onStartup`）在 `server.mjs` 中只出现 1 次（`manifest` 的 zod schema 定义处），运行时不读取它。
  - 新装插件默认开启且权限自动授予：`loadPlugins`（`server.mjs:12267`）里新插件 `enabled` 默认 `!0`（true），manifest 声明的权限自动以 `status:"granted"` 写入并落库（`savePluginPermission`），没有逐条弹窗确认。`deactivatePlugin` 会执行 `r.dispose()` 并把 `n.enabled` 置 false。
  - `dispose` 超时：`awaitPluginDispose`（`server.mjs:12267`）使用 `yos=5e3`（5 秒），超时只打 warn 继续走停用流程。`refresh()` = `deactivateAllPlugins()` → `loadPlugins()` → `activateEnabledPlugins()`。
  - `network:localhost` 在 `server.mjs` 全文命中 **0 次**（`network:fetch`、`shell:execute` 同样 0 命中）。权限检查 `Missing ... permission` 只覆盖 `tools:register`、`settings:write`、`notifications`、`chat:*`、`filesystem:*`、`providers:manage`。监听 localhost 端口没有任何权限沙箱拦截；插件上下文自己的 OAuth 回调功能就是在服务端进程里用 `http.createServer().listen(port, "127.0.0.1")` 实现的（`server.mjs:9755` `startOAuthFlow` 段）。
- **建议修改**：
  1. 把研究里「插件能否常驻监听端口/自激活」的结论改写为已核实的运行时事实：插件在 Alma server 进程内执行，通过 `node:http` 在 `activate` 中监听 `127.0.0.1` 技术上可行（无 `network:localhost` 权限闸门）；启动时所有 enabled 插件都会自动激活，无需依赖 `activationEvents`。真正留给技术设计验证的是：`.ts` 经 Bun 编译成 `userData/plugin-cache/<hash>.mjs` 后 `node:http` 导入是否正常、`dispose` 在 5s 内干净释放端口。
  2. 在 PRD 明确区分两层状态：
     - **插件是否安装并启用**（由 Alma 管，控制 `activate`/`deactivate`）；
     - **术语增强是否开启**（由插件的 `featureEnabled` 持久化字段管，决定 `whisper.provider` 是否指向本地服务）。单纯安装插件不应在未经用户执行启用命令前偷偷改掉全局 `whisper.provider`。
  3. 规定 `activate` / `dispose` 契约：
     - `activate`：幂等读取持久化 `featureEnabled` 与原设置快照；若 `featureEnabled=true`，启动本地 HTTP 监听并把全局设置对齐到本地服务（或先做健康检查再修正）；若 `featureEnabled=false`，确保不劫持全局设置。
     - `dispose()`：必须返回 `{ dispose() {...} }`（或 `activate` 返回该对象）并在 5 秒内完成：停止接收新请求、关闭所有 keep-alive 连接（如 `server.closeAllConnections()`）、若当前全局 `whisper.provider`/`baseUrl` 仍是本插件写入的值则恢复保存的原设置（避免覆盖用户在启用后手动改成别的 provider 的新选择）；**不要在 `dispose` 里把持久化的 `featureEnabled` 改成 false 后再让 `refresh` 无法恢复**，或把 `dispose` 区分「refresh 重启中」与「真正停用/卸载」（可用模块级标志位或启动时核对）。最简单且健壮的方案：模块顶层记录重启意图，或在 `activate` 每次都以持久化的 `featureEnabled` 为准强制对齐设置。
  4. 针对宿主崩溃留下的「脏指向」：`activate` 一开始就检查当前全局设置若指向本插件端口但本地尚未就绪，必须先完成监听或立即把设置恢复原值，消除启动窗口期 502；并给出一个不依赖插件激活的手动恢复路径（例如文档化恢复命令/用户在语音设置里切回原 provider 的指引）。
  5. 把 `spCloud` 的静态线索写进待验证项：本次在 `Alma.exe` 的 `(*App).spCloud` 中发现它在 `openai-compatible` 分支同时读取 `speechProviders` 下的 `baseUrl` 和 `apiKey` 键名。服务端 `A_i` 虽不要求 `apiKey`，但客户端 `spCloud` 是否要求 `apiKey` 非空才认为 openai-compatible 可用尚未逐指令定案——建议本地服务配置里始终给 `openai-compatible.apiKey` 写入一个随机本地 token（同时用于本地端口鉴权，一举两得），并在技术设计阶段实测确认。

### P0-5 密钥只从 `DASHSCOPE_API_KEY` 读取：忽略已有 key、环境变量明文与进程继承问题、缺启用前 preflight

- **性质**：已验证缺陷（配置现状与机制冲突）+ 内部矛盾。
- **位置**：`research:81`（Handoff Constraints「密钥不落明文」）；`PRD:41`（决策六「API Key 从环境变量 `DASHSCOPE_API_KEY` 读取」）、`PRD:59–61`（约束「音频只发往百炼识别接口…词条与密钥分离存放，密钥不写进术语库文件、日志与插件源码」）、`PRD:69`（AC5）、`PRD:82`（Handoff「密钥不落明文」）。
- **触发条件**：用户在正常桌面方式启动的 Alma 里执行启用命令，但系统/用户环境变量 `DASHSCOPE_API_KEY` 未设置、或用户刚用 `setx` 设置完但没重启 Alma。
- **影响**：
  - 本机明明已经在 `speechProviders.dashscope.apiKey` 配好了百炼 key，插件却读不到而报错或发出无鉴权请求；上游 401 后又触发 P0-2 里错误的「直连 dashscope 回退」，连续失败。
  - 「密钥不落明文」承诺无法兑现：Windows 用户环境变量（`setx`）以明文存于注册表 `HKCU\Environment` 并明文驻留进程环境块；而 `context.storage.secrets` 也不是绝对加密兜底（见下方证据）。文档内部 Handoff 与正文约束口径也不一致（正文写的是「不写进文件/日志/源码」，Handoff 写的是绝对化的「不落明文」）。
  - 启用命令没有规定「key 缺失/无效时禁止切换全局设置」，一旦先切了 `whisper.provider` 再发现 key 不对，语音输入直接坏掉。
- **证据（本次已跑）**：
  - 只读 `GET http://127.0.0.1:23001/api/settings`（本次未打印 key 原值，只确认存在性）显示当前 `whisper` 为 `{"enabled":true,"model":"small","language":"zh","provider":"dashscope"}`，`speechProviders.dashscope` 已有非空 `apiKey`，`sttModel` 为 `"qwen3-asr-flash"`，`region` 为 `"cn"`。`speechProviders` 里目前没有 `openai-compatible` 条目。
  - `context.storage.secrets` 的实现 `_cl`（`server.mjs:9755`）：`c=lM.isEncryptionAvailable()?lM:nu`，当 safeStorage 加密不可用时会 `console.warn("[Plugins] safeStorage unavailable; writing secrets ... unencrypted")` 并把 key 以**未加密 JSON 明文**写入 `secrets.json`（`mode:384` 即 0600，在 Windows NTFS ACL 上不能等同于加密保护）。
- **建议修改**：
  1. 明确密钥来源优先级并支持复用现有配置：例如「优先读 `DASHSCOPE_API_KEY`（若设置则作为显式覆盖），否则复用 `speechProviders.dashscope.apiKey`；都没有则在启用命令里提示用户先配置百炼 key（可选支持 `context.storage.secrets` 持久化，并注明 safeStorage 不可用时可能明文回退）」。技术设计要核实从插件内读 `speechProviders.dashscope.apiKey` 的方式（`GET /api/settings` 返回体包含该明文 key，插件进程内读取后严禁传给任何日志/错误响应）。
  2. 把「密钥不落明文」统一改成可验证表述：「密钥不写入术语库文件、元数据日志、错误响应体，不通过 `context.logger`/`console.*` 输出，不硬编码进源码」。同时注意 Alma 自身的 `transcribeSpeech` 失败日志会打印上游返回的 `message`（截 300 字符）——本地服务转发/构造错误消息时若回显请求头或原始响应，可能间接泄密，要求错误消息只保留安全摘要。
  3. 增加启用前 preflight（写进 MVP 范围与验收）：检查 API Key 存在、端口可绑定（或健康检查归属本插件）、百炼 `qwen-audio-3.1-asr-flash` 最小连通/鉴权可用；preflight 不通过则拒绝启用、保持原 `whisper.provider` 不变，并在面板/通知中给出可观测原因。
  4. 补充百炼地域约束：本机 `region` 为 `cn`、端点 `https://dashscope.aliyuncs.com`；PRD 写明直连固定走北京地域端点（与 `qwen-audio-3.1-asr-flash` 定价表一致），避免误读国际站 key 导致 401/403。

---

### P1-1 本地端口暴露、鉴权与请求体限制完全没写（隐私 + 费用风险）

- **性质**：已验证风险（本地服务无鉴权规范 + 宿主回环 API 无独立鉴权）。
- **位置**：`PRD:19`（MVP 3 本地端口服务）、`PRD:49`（`network:localhost`）、`PRD:59–61`（约束）、`PRD:69`（AC5）。
- **触发条件**：本地转写服务监听在 `127.0.0.1`（或更糟绑到 `0.0.0.0`）且未校验调用方身份。
- **影响**：本机任意恶意/流氓进程（甚至浏览器里恶意网页发起的简单跨源 POST——虽然 SOP 不让它读响应，但能消耗接口）可以向本地端口连续提交音频，转发到用户付费百炼账号，造成额度消耗与隐私风险；若绑定到非回环地址，局域网内其他设备都能白嫖该代理。上游每次转发还涉及用户本地术语表，外部进程可以探测/滥用接口。
- **证据（本次已跑）**：`server.mjs` 中 `PUT /api/settings` 等回环路由没有 bearer token 校验（本次不带任何 `Authorization` 头直接 `GET /api/settings` 成功；服务端 CLI 帮助也写明只监听 `127.0.0.1`）。插件的本地 HTTP 服务由插件自己实现，Alma 不会替它加鉴权或限流。
- **建议修改**：
  - PRD 约束强制写明：本地服务只监听 `127.0.0.1`（禁止 `0.0.0.0` 与局域网接口）；要求校验 `Authorization: Bearer <本地随机 token>`（token 由启用流程生成并写入 `speechProviders['openai-compatible'].apiKey`，`n_i` 会自动以 Bearer 头发送——源码 `n_i` 已确认：`t.apiKey&&(s.Authorization=\`Bearer ${t.apiKey}\`)`）。若 `spCloud` 要求 apiKey 非空，这步同时解决客户端就绪判断。
  - 限制请求体大小（与 Alma raw 上限一致或更小，如 ≤25MB）、单请求超时、并发上限；对携带非预期 `Origin` 头的浏览器跨域请求直接 403（实施前实测 `n_i`/`networkFetch` 不带 `Origin` 头）。
  - 权限清单补全说明：`network:localhost` 可以声明但它不控制监听权限；真正会被运行时检查的权限是 `notifications`（`FOi` 中 `showNotification` 在缺少 `notifications` 权限时只打 warn、不弹窗——PRD 多处「提示文件错误/降级原因」若依赖通知就必须声明）和 `settings:write`（仅当用 `context.settings` 存插件自己的开关配置时）。注意 manifest 声明权限会自动 granted。

### P1-2 openai-compatible 的请求与响应格式本次已查证，应从「未验证」升级为「接口事实」

- **性质**：证据缺口已被本次审阅填补（原文档标为未验证，但其实可以直接定案）。
- **位置**：`research:11`（只说「OpenAI `/audio/transcriptions` 风格」）、`research:64`（未验证事项）、`PRD:19`、PRD:45`、`PRD:85`（Open questions 继续保留）。
- **证据（本次已跑，`n_i` 与 `Dqa` 位于 `server.mjs:8985`）**：
  - **请求方法/编码**：`POST`，`FormData`（`multipart/form-data`，boundary 由 fetch 自动生成）。
  - **表单字段**：`file`（`Blob` 包音频字节，类型为 `e.mimeType`、文件名为 `e.fileName`）；`model`（`t.sttModel || "whisper-1"`）；`language`（仅当解析出的语言非空时 append）。服务端 `transcribeSpeech` 硬编码传 `fileName: "speech.wav"`，`mimeType` 取请求头 `x-alma-audio-type` 或 `content-type`（非 `application/octet-stream` 时），缺省 `audio/wav`。
  - **桌面客户端实际发送的音频格式**：`Alma.exe` 的 `spStop.func1` 在调用 `SpeechTranscribe` 前先调用 `spResample` 和 `spWAV`（把采集音频重采样并封装 WAV 后 POST `/api/speech/transcribe?language=...`）。因此本地服务收到的是 WAV 音频（尽管 multipart 里的 filename 被服务端写死为 `speech.wav`、Content-Type 受请求头影响），本地服务应解析 WAV 头（16-bit PCM、sample rate、channels）再决定发给百炼的 `format`/`sample_rate`，不要盲信文件名。
  - **响应格式**：`n_i` 先 `await o.text()` 再尝试 `JSON.parse`：
    - 是对象：取 `typeof p.text==="string" ? p.text : ""`；`language` 仅当匹配 `/^[a-z]{2,3}([-_][a-z0-9]+)*$/i` 时才保留（如 `"zh"`、`"en"` 合法，`"zh-CN"` 也合法，但建议直接返回 `"zh"`）。
    - 是 JSON 字符串：直接当文本；JSON 解析失败（非 JSON 响应）：直接把原始响应 body 文本当转写结果返回！
    - 非 2xx：`t_i` 提取响应 JSON 里的 `error`（或 `error.message`）、`message`、`detail` 生成错误消息抛给上层。
- **建议修改**：把以上请求字段、响应 JSON 结构（`{"text": "...", "language": "zh"}`）、非 2xx 要求、multipart `language` 字段处理写进 PRD「接口事实」与 research，从 Open questions 删除，避免下一阶段重复调研或自己发明非预期返回结构。

### P1-3 百炼 `qwen-audio-3.1` 请求模板未沉淀实测样本，漏 `language_hints`，备选 Fun-ASR 表述误导

- **性质**：证据缺口（实测样本未记录完整）+ 已验证的分支细节遗漏。
- **位置**：`research:40`（语言规则）、`research:48–53`（模型表与结论）、`research:67`、research:92（实测只写了一句话）；`PRD:33`（决策二「改用同样支持热词的 Fun-ASR 系列」）、`PRD:46`（接口事实）。
- **问题与证据**：
  1. `PRD:46` 写 `parameters` 传 `format`、`sample_rate`、`vocabulary`，漏了 `language_hints`。而 `research:40` 自己的表格写着「识别接口的 `language_hints` 决定哪些语种的热词生效」——中文热词若需要 `language_hints` 匹配语种，不传可能影响热词生效。上游请求应带上 `language_hints`（来源为 multipart 的 `language` 字段，本机配置 `whisper.language="zh"`）。
  2. 实测「奇源/洛科/玄枢 → 祺元/洛柯/璇枢」只留了结论，没留**脱敏后的完整请求 JSON**（`model`、`input.messages` 的 content 块类型——Alma `qUa` 用的是 `{type:"input_audio", input_audio:{data:"data:...;base64,..."}}` 加 `parameters`，而 research:46 没写 content 块内层结构；`vocabulary` 是 `{词: 整数权重}` 对象——PRD 写了键值形式但没给真实示例；`sample_rate` 是字符串还是数字；实际 HTTP 路径是否为 `https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`；响应里 `output.sentence` 是对象还是数组、有没有 `usage` 字段）。下一个实现 agent 只能靠猜补齐这些细节，极易出现「接口 200 但热词没生效」。
  3. `PRD:33` 决策二把 Fun-ASR 当备选说「改用同样支持热词的 Fun-ASR 系列」，但：
     - 按已验证的官方能力口径，百炼热词支持范围是 Qwen-Audio-ASR 系列、Fun-ASR、Paraformer；`research:67` 与 `PRD:33` 写成「核对 Fun-ASR 系列是否支持热词/即时热词」口径不准——未验证的是**Fun-ASR 具体型号对 `parameters.vocabulary` 即时热词的实测兼容性与计费**，不是整个 Fun-ASR 系列在官方文档里是否支持热词。
     - 更重要的源码事实：`server.mjs:8984` `FUa` 把 `/^(paraformer|fun-asr|sensevoice)/` 路由到 **`"file"` 分支**（`mki` → `WUa` 异步文件转写：先 OSS 上传音频、再 POST `/api/v1/services/audio/asr/transcription`、最多轮询 120 秒，参数只有 `channel_id`/`enable_itn`/`language`，同样不传 `vocabulary`）。所以**绝不能通过在 Alma 设置里把模型改成 Fun-ASR 来切换备选模型**——只能由本地服务自己直接调百炼 Fun-ASR 的 HTTP 同步接口（若有）并传即时热词。这一点必须写进 PRD 决策二，否则「改用 Fun-ASR」会被误解成改配置。
  4. `PRD:33` 的切换触发条件「准确率或延迟明显不如 `qwen3-asr-flash` 且热词收益不足以抵消」无法客观判定（「明显」无阈值、无测试集规模）。建议给一个可操作的 MVP 门槛（例如固定 N 句含术语测试音频，主模型目标词条准确率优于基线、单句 P50 延迟不超过某个毫秒数；具体数值在实测后填入，没测出阈值前标记为「待实测填入数值」而不是模糊形容词）。
- **建议修改**：research 补一节「已验证请求/响应样本（脱敏）」；PRD 接口事实补 `input.messages` 精确 content 结构、`language_hints`、响应 `usage` 提取与 `output.sentence` 兼容处理；决策二写明 Fun-ASR 只能由本地服务直连百炼（不能靠 Alma dashscope 模型切换），并把 Open questions 中 Fun-ASR 项改成具体型号与即时热词实测。

### P1-4 术语库文件外部编辑与损坏处理存在丢数据风险，文件加载时机未定义

- **性质**：已验证的逻辑缺口（PRD 内部承诺互相冲突但未定义同步机制）。
- **位置**：`PRD:17`（术语库 JSON 读写校验）、`PRD:37`（决策四「用户也可以直接编辑文件」）、`PRD:55`（文件损坏「本次使用空术语库并提示文件错误，转写不中断」）、`PRD:66`（AC2 只测面板新增，未测外部改文件）。
- **触发条件**：用户按决策四用外部编辑器直接改 `glossary.json`；或文件损坏后用户在面板里做了一次新增/导入触发插件回写。
- **影响**：
  - PRD 没规定插件何时读文件（`activate` 时读进内存并缓存？每次转写前读？还是 `fs.watch` 监听？）。如果插件把内存副本当真源并在面板操作时整文件覆盖写回，用户在外部编辑器里的修改会被旧内存静默覆盖丢失。
  - 文件损坏时用空术语库继续跑可以接受（保转写可用性），但如果插件随后允许面板写入并覆盖该损坏文件，原文件里还能抢救的词条就永久丢了。
  - Windows 上编辑器「写临时文件再 rename」的原子保存方式下，`fs.watch` 容易收到目录级 rename 事件或短暂 ENOENT，实现不好会频繁误报「文件损坏」。
- **建议修改**：
  - 明确事实来源与读取策略：MVP 建议**每次转写请求前同步读一次 `glossary.json`**（几千词 JSON 读取/解析为毫秒级，天然满足外部编辑下一次生效，也免去缓存一致性问题）；面板读取/写入也直接基于磁盘最新内容。
  - 写文件统一「读取最新 → 校验/合并单条变更 → 写临时文件 → 原子 rename」，禁止用长期驻留内存的旧副本整文件覆盖。
  - 文件损坏时：不覆盖原文件（或自动把原文件复制备份为 `glossary.corrupt-<timestamp>.json` 后再继续），本次转写退化为「不发送 `vocabulary` 字段」（避免空 `{}` 词表是否触发百炼参数报错的未知行为），面板显示持续可见的文件错误；文件修复前插件的「新增/删除」操作应拒绝写盘或基于恢复流程处理，不能覆盖损坏原文件。
  - AC 增加「用外部编辑器修改 `glossary.json` 后，下一次转写即使用新词条（不重启插件/Alma）」。

### P1-5 词条校验规则不全：权重范围、长度违规处理、只注入启用词条、截断顺序未定义

- **性质**：已验证的规格缺口（接口硬约束没有完整映射到产品规则与验收）。
- **位置**：`PRD:17–18`（字段与调整权重）、`PRD:33/37`（默认权重 4、调低权重）、`PRD:48`（15 字符 / 7 词段上限）、`PRD:56`（截断失败状态）、`PRD:72`（AC8）。
- **问题与触发/影响**：
  - **权重范围不明**：研究表格（research:38）写普通热词权重 1～5、常用 4，超级热词权重 50。PRD 允许「调整权重」「导入默认 4」「超级热词最多 50」，但没说普通权重允许取哪些值、权重 6～49 或 0、负数、小数是否拒绝、超级热词怎么设（权重填 50 还是单独勾选超级热词？）。用户「调低权重」若从 50 直接调低到任意数可能触发百炼 400。
  - **字段校验只列了长度没列后果**：`PRD:48` 写了「含非 ASCII ≤15 个字符，纯 ASCII ≤7 个片段」，但失败状态只写了「超过 2000/50 个上限」的截断，没写单个词条超长、空字符串、控制字符、重复词条（不同大小写 `Alma`/`alma` 或纯空格差异）时是拒绝保存、跳过导入还是发送给上游报错。注意「15 个字符」的计数口径（Unicode 码点还是 UTF-16 code unit？含非 ASCII 时混合 ASCII 怎么算）研究写的是「含非 ASCII 字符时与 ASCII 合计不超过 15 个字符」，PRD 简写成「含非 ASCII 的词条不超过 15 个字符」基本同义但建议保持研究原话避免歧义。
  - **启用状态与上限口径**：PRD 没写「`vocabulary` 只包含 `enabled=true` 的词条」和「2000/50 上限按启用词条计数」；停用 500 条是否占额度不明。
  - **截断算法顺序**：「按权重从高到低截断到 2000 个，超级热词截断到 50 个」——同一权重排序的并列次序（稳定保持导入顺序还是按名称）没定；是先选 50 个权重 50 再选普通词凑够 2000，还是先砍到 2000 再砍 50（若前 2000 里权重 50 的有 80 个，先砍后砍结果都是 50 超词 + 1950 普通词，但普通词选择会不同）。规则不写清，AC 无法断言具体哪几个词被保留。
- **建议修改**：加一张简短的词条字段校验表（字段、合法值、违规处理、是否阻塞保存/导入），建议权重做成离散档位 `{1,2,3,4,5}` + 独立的超级热词开关（映射到 50），这样「调低权重」语义明确；明确只注入 `enabled=true`、重复词规范化与去重、单条违规在新增时拒绝并在导入时跳过计数；定义稳定排序与「先取超级热词 ≤50，再从剩余启用词按权重降序取满 ≤2000」的确定顺序；AC 补对应断言（权重非法拦截、超长词条拦截/跳过、停用词条不出现在请求 `vocabulary` 中、超 50 超级热词截断）。

### P1-6 多条验收标准不可观测或依赖模型非确定性；元数据日志缺 token/延迟字段，日志路径未指定

- **性质**：已验证的可验证性缺陷（对照 `vibe-prd`「observable acceptance criteria」）。
- **位置**：`PRD:23`（元数据字段）、`PRD:41`（成本实测留技术设计）、`PRD:65–72`（AC1–AC8）。
- **逐条问题与修改建议**：

  1. **AC1（PRD:65）「同一音频在停用术语库时转写为原结果」**：
     - 触发/问题：「停用术语库」是指停用整个增强功能（切走本地服务/关闭热词注入）还是停用这几个词条？「为原结果」若理解为逐字等于另一次在线 ASR 返回，云端模型非严格确定性会导致偶发失败。
     - 建议：明确定义「停用术语库」的操作路径（例如执行停用命令恢复原 `whisper.provider`，或在本地服务测试开关下关闭 `vocabulary` 注入——两者测的东西不同，建议两个都写明或固定测产品级开关）；固定测试音频文本事先离线确认（记录基线转写文本 T0，断言基线不含目标写法或命中数低于增强组），增强组断言包含 5 个目标写法中的规定命中数（若允许云端偶发误差，写明允许的最少命中数与重测次数规则，不能含糊写「包含」又允许例外）。

  2. **AC2（PRD:66）「面板新增一个词条…转写文本包含该词条写法」**：
     - 问题：新增「任意词条」不可重复验证（如果音频里没读这个词，永远失败）。
     - 建议：绑定固定测试音频 T2 与固定目标词 W2（例如 T2 基线里把 `Magpie` 读成了 `make pie`，新加词条 `Magpie` 权重 4 后，下一次请求同一 T2 结果包含 `Magpie`）。

  3. **AC3（PRD:67）「模拟百炼返回错误时，转写仍返回文本」**：
     - 问题：没有可重复的故障注入方式（改哪里模拟？）；也没规定回退也失败怎么办（且 P0-2 指出 200 空文本会被 Alma 当成功）。
     - 建议：给出确定性的错误注入方法（例如本地服务支持仅测试用途的上游 base URL 覆盖，指向一个本地返回固定 HTTP 500 的桩服务；或配置无效测试模型名触发上游 4xx——注意 4xx 按修正后的策略不触发重试，所以测回退要用 5xx/超时桩）。断言：启用回退时返回非空 `text` 且状态栏显示含规定降级原因的文本；关闭回退或回退也失败时返回非 2xx、界面有明确错误提示、日志错误码符合规则。

  4. **AC4（PRD:68）**：按 P0-1 重写，删除「结束本地转写服务进程」和停用后插件状态栏显示的幻觉。

  5. **AC5（PRD:69）「日志文件与术语库文件中检索不到 API Key」**：
     - 问题：**元数据日志文件的路径全文从未定义**，验收者不知道去哪个目录 grep；只查这两个文件查不到 `context.logger`/`console.warn` 打到服务端控制台/日志文件里的泄漏（例如 `transcribeSpeech` 的 `console.warn("[speech] cloud transcription failed:", u)`）。
     - 建议：指定日志文件绝对路径（建议放 `~/.config/alma/voice-glossary/logs/` 或 `context.globalStoragePath` 下并在 PRD 写死其中一个，说明该路径在 Windows 上的展开位置）；AC5 明确检索范围包含「元数据日志文件 + 插件 logger/服务端控制台输出记录」，测试时往测试 key 位置放一个哨兵字符串（例如假 key `sk-test-sentinel-...` 配合桩上游）来验证不泄漏，比拿真实付费 key 去 grep 更安全也更可重复。

  6. **AC6（PRD:70）「重启 Alma 后不做任何操作，语音输入直接走术语库增强」**：
     - 建议：补可观测判据——重启后（在合理启动就绪时间内，例如 Alma 进程就绪后 15 秒内）`GET /api/settings` 的 `whisper.provider` 保持 `openai-compatible`、本地健康检查通过、状态栏项显示「术语增强」档位，并用固定音频实测含目标词；同时把「插件激活完成前/激活失败时的设置保护」纳入 P0-4 的失败处理。

  7. **AC7、AC8（PRD:71–72）**：
     - AC7 只测「导出再导入词条/权重/启用状态一致」，没覆盖损坏 JSON 导入拒绝且不污染现有词库（P1-4），可补一条。
     - AC8 只断言「转写仍成功，面板提示截断数量」，建议加「实际发往百炼请求的 `vocabulary` 键数 ≤2000、其中权重 50 的键数 ≤50，且停用词条数为 0」（可通过测试桩上游检查收到请求体直接观测，无需猜百炼行为）。

  8. **元数据日志字段（PRD:23）不支持成本目标**：
     - PRD 要求「技术设计阶段实测单次口述 token 用量与实际成本」，但日志字段只有时间、音频时长、模型、档位、错误码——没有 token 用量、延迟和热词数量，后面测成本还得另外临时插桩。
     - 建议：元数据日志增加 `latencyMs`（本地服务总耗时与上游耗时）、`vocabCount`（本次注入热词数，只记数量不记词内容）、`inputTokens`/`outputTokens`（若百炼响应 `usage` 返回，先由技术设计实测确认 `usage` 字段是否存在及口径）、`fallback`（布尔/目标档位）。PRD 明确「音频时长」来源（WAV 字节可精确算时长；非 WAV 若未解码可记 null 而不是估算错值）。
     - 成本风险补一句：单次注入几百到 2000 个热词不仅可能增加按 token 计的输入开销，也会增大请求体和热词互相干扰（权重过高误纠偏）的概率。虽然决策一已决定即时热词、不预编译，建议把「默认/推荐启用词条规模」和「注入词条数上限告警阈值（如 >500 时面板提示可能增加延迟与成本）」写进非阻塞提示，并把「固定测试音频测出的单次 token 用量与换算美元成本上限」列为技术设计必须回填 PRD 的数值项（当前 `Budget: 现有百炼账号按量付费，无额外预算` 等于没有任何成本上限约束——哪怕写一个单句成本上限或每日预算告警，也比完全无约束强）。

### P1-7 文档内部状态自相矛盾（「需要拍板」其实已拍板）与 Open questions 噪音

- **性质**：已验证的一致性/交接清晰度问题。
- **位置**：`PRD:29`（标题「## 需要拍板的决策」）vs `PRD:31–41`（六条全部是确定结论）及 `PRD:83`（Handoff `Decisions` 已写死这些决策）；`PRD:85`（Open questions 一长串）与 `research:63–71`（未验证事项）；`PRD:107–110`（metadata `niceToHave`）。
- **触发/影响**：
  - 标题「需要拍板」会让下一阶段实现者以为热词机制、模型、中间层形态还没定，不敢直接按 Handoff 执行。
  - Open questions 把三类东西混在一起：(a) 本次审阅已从源码回答的问题（监听端口、自激活、openai-compatible 字段、`PUT /api/settings` 权限）；(b) 与 MVP 明确不做范围有关的问题（「词表管理接口能否使用通用端点」——预编译词表已明确不做；「托管听写链路的个人词典能否在本机启用」——research:25 自己都判定与本链路无关且未验证，继续放进 Handoff `Open questions` 容易诱导下一阶段顺手去做托管个人词典，造成范围蔓延）；(c) 真正影响实现前 spike 的问题（`node:http` 在 Bun 编译插件下的可用性与 dispose 释放、PUT 后异步 `loadSettings` 生效时序、`spCloud` 对 `apiKey` 的非空要求、token `usage` 与单次成本）。
  - metadata `niceToHave` 写了「词条搜索与排序」「词条备注」（PRD:108–109），正文「MVP 范围」和「明确不做」均未提及这两项。虽然 `vibe-prd` 没强制 `niceToHave` 必须在正文单列，但正文完全不提导致范围来源不一致；另外对一个上限 2000 词的术语库，若未来用户加到几百词，「搜索」连正文都没提却进了 JSON，容易让下游工具优先级判断漂移。
- **建议修改**：
  - 标题改为「关键决策（已确定）」。
  - 重写 Open questions 为精简的「进入实现前必须完成的 Spike 验证项」（保留上面第 (c) 类，标清验证方法与通过标准），删掉与 MVP 无关的词表管理端点与托管个人词典两项；把本次已查证的 4 项源码结论写回 research 与 PRD 正文（不要留在未验证清单里）。
  - metadata 的 `niceToHave` 要么删掉「词条备注」（或两项都保留但同步在 PRD 加一行「MVP 内仅做面板基础列表与增删改；搜索排序/备注作为可选增强，不进验收」），保证正文与 JSON 一致；`successMetrics` 中「服务不可用时语音输入不中断」按 P0-1 改成可实现口径（如「正常停用或上游单次失败时，通过回退/设置恢复保持语音输入可完成转写」）。

---

### P2 低优先（顺手修正即可）

1. **权重与热词限制表中的「预编译」噪声**（research:31–41）：研究把预编译词表的更新 5 分钟间隔、`target_model` 绑定、50 词表配额写得很细，而 MVP 明确不做预编译词表——保留作为方案取舍理由没问题，但 PRD「接口事实」（PRD:48）只保留单次请求相关限制（2000、50 超级热词、字符/词段长度、权重范围）即可，避免实现者误写预编译管理代码。
2. **术语库路径硬编码与平台路径一致性**（`PRD:37`）：`~/.config/alma/voice-glossary/glossary.json` 写死在用户主目录下，符合本机现状，但插件上下文已提供 `context.globalStoragePath`（`server.mjs:9755` 实际位于 `Ge.getPath("userData")/plugin-global-storage/voice-glossary`）。MVP 坚持用用户可预期的 `~/.config/alma/voice-glossary/glossary.json` 也可以（便于外部编辑），但建议日志与备份文件跟它放同一目录下，别一部分在插件 `globalStoragePath`、一部分在 `.config`，否则 AC5 检索日志文件又会找不到地方。
3. **状态栏「档位」命名要固定**（`PRD:22`）：PRD 说状态栏显示「当前档位与最近一次降级原因」，但没给档位文案。建议直接在 PRD 固定 3–4 个可断言的状态文本（如 `术语库增强` / `直连降级（无热词）` / `未启用` / `错误：…`），这样 AC1/AC3/AC4 断言状态栏文本时不用让测试者猜关键词。

---

## 四、范围合理性小结（MVP 该砍什么、必须补什么）

**建议从 MVP 砍掉/降级的内容**：
- **本地服务内回退到本地 whisper small**（P0-2）：本机无模型、无公开 API、需自行处理下载与 PCM 解码重采样，明显过度设计。把本地 whisper 留到非 MVP 备选即可；Alma 自带的本地 whisper（客户端 `spNodeWhisper`）只有在 `whisper.provider` 切回本地值且模型已下载时才会被客户端使用，不应由插件在请求内调用。
- Open questions 里的「词表管理接口通用端点」「托管个人词典」两项与本 MVP 无关，从交接问题中移除（文档正文里对应的「明确不做预编译词表、上下文增强、自动学习、多设备同步、正则替换」范围控制很好，保持不动）。

**MVP 必须补上但目前漏掉的内容**：
1. 启用前 preflight（密钥可用、端口归属健康检查、上游模型可调）与失败回滚（P0-3、P0-5）。
2. 通过 `PUT /api/settings` 写/恢复全局设置的完整规则（含快照字段、deep-merge 注意点、`baseUrl` 与 `Dqa` 对齐、等待客户端刷新后再宣布启用完成）（P0-3）。
3. `activate`/`dispose`/`refresh` 生命周期与设置一致性契约（5 秒 dispose 内释放端口与恢复设置、同进程下启动窗口期与异常退出残留的防护）（P0-4）。
4. 本地端口安全四件套：只绑 `127.0.0.1`、Bearer token 鉴权、请求体大小上限、单请求/总超时与非 2xx 错误返回（P0-2、P1-1、P1-2）。
5. 术语库并发/外部编辑一致性（每次转写读盘或等价机制）与损坏文件不覆盖原文件的备份保护（P1-4）。
6. 词条完整校验表（权重合法值/超级热词表达、字符与词段长度违规处理、仅启用词条参与注入与计数、确定性截断顺序）（P1-5）。

MVP 里**保留是合理**的：术语库本地 JSON、面板 + 命令增删改停用、导入导出（验收 #7 直接覆盖）、状态栏档位显示、元数据日志。这些规模可控且直接服务核心旅程。

---

## 五、`vibe-prd` 格式契约核对结果

对照 `vibe-prd/SKILL.md` 与 `references/cli-output.md`（本次已完整读取）：

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 保存路径 | 符合 | 工作区无 `vibe.project.json`（本次已核查根目录只有 `.alma-snapshots`、`docs`、`outputs`、`work`），默认路径为 `docs/PRD-AlmaVoiceGlossary-MVP.md`，文件存在且位置正确。 |
| 内容要素（用户/问题/核心旅程/MVP/不做/失败状态/约束/验收） | 结构齐全，部分实质不达标 | 各章节标题都在；但失败状态与验收标准里有依赖错误兜底的条目（P0-1/P0-4），部分验收不可观测（P1-6），需修订实质内容而非补标题。 |
| 事实与假设区分 | 部分符合 | Open questions 单列了未验证项（好），但正文失败状态/AC 又把未验证假设写成了保证行为；且多条「未验证」本次已被源码证实或证伪，需更新。 |
| 不把计划验收伪装成已执行证据 | 符合 | AC1–AC8 均为未来验收措辞，未声称已通过；研究中的「本机实测（2026-12-26）」确为给定已验证事实，建议补脱敏请求/响应原文增强可追溯性。 |
| 末尾 `## Handoff Context` + `- Field: value` 字段 | 符合 | `PRD:74–86` 包含 App、User level、Platform、Budget、Timeline、Mode、Constraints、Decisions、Source files、Open questions，另附 Next stage（技术设计 `vibe-techdesign`），符合「未要求全流程时指明下一阶段」。 |
| 最后一个 `---` 之后跟 fenced JSON 元数据块 | 符合 | `PRD:88` 是最终 `---`，`PRD:90–124` 为 ` ```json ` 块，其后无正文。 |
| JSON 字段与占位符清理 | 字段齐全、无残留括号占位符；个别值需同步 | `schemaVersion:1`、`documentType:"prd"`、`appName`、`oneLiner`、`targetUsers`、`phase:"Foundation"`、非空 `mustHave`、`niceToHave`、`notInMvp`、`successMetrics` 均有；无 `[...]` 模板残留（已逐行检查）。需修正 `niceToHave` 与正文脱节、`mustHave` 的「三档回退」与 `successMetrics` 的错误不中断承诺（P0-2、P1-7）。 |

`vibe-prd` 格式骨架本身**合格**，不需要推倒重排格式；修订重点是同步修改 Handoff `Decisions`/`Constraints`/`Open questions` 与末尾 JSON 的 `mustHave`/`successMetrics`，使其与改正后的正文保持一致。

---

## 六、本次审阅实际运行过的检查 vs 仍未验证的事项

**本次实际运行/核查过（不是推测）**：
- 完整读取 `vibe-review/SKILL.md`、`vibe-prd/SKILL.md`、`references/cli-output.md`、`plugin-creator/SKILL.md`、两份待审文档、`whisper.worker.js`。
- 在 `D:\Alma\alma-server\lib\server.mjs` 中定位并阅读了 `transcribeSpeech`、`ML`/`Mpn`/`A_i`、`mki`/`qUa`/`hki`/`FUa`/`gki`/`yki`、`n_i`/`Dqa`/`t_i`、`FOi`（含 `context.settings`、`showNotification` 权限分支、`startOAuthFlow` 的 `http.createServer().listen(127.0.0.1)`）、`_cl`（secrets 加密回退）、`loadPlugins`/`activatePlugin`/`deactivatePlugin`/`activateEnabledPlugins`/`deactivateAllPlugins`/`refresh`/`awaitPluginDispose`/`checkPermission`/`requestPermission`/`compileTypeScript`、`updateSettings`/`broadcastSettingsSync` 的打包源码。
- 只读调用本机 `GET http://127.0.0.1:23001/api/settings`、`/api/whisper/models`、`/api/plugins`（均 200 返回；未做任何 PUT/POST 修改）。
- 对 `D:\Alma\Alma.exe` 做了 PE/pclntab 静态解析与反汇编片段字符串/调用点提取：`SpeechTranscribe` 调用方 `spStop.func1`（先 `spResample`/`spWAV` 再 `SpeechTranscribe`）、`spCloud`（读取 `whisper.provider` 与 `openai-compatible` 的 `baseUrl`/`apiKey`）、`spStart.func1`（`ggml-*.bin` 与 `speech.modelNotDownloaded`）、`settingAt`（内存 settings 读取）、`syncSettingsEvent`（含 `settings` + `_updated` 立即数比较并调用 `loadSettings`）。

**仍未验证（建议作为技术设计前的定向 Spike，不要凭猜写进 PRD 保证项）**：
1. 插件 `.ts` 经 Alma 自带 Bun 编译到 `userData/plugin-cache` 后，`import { createServer } from "node:http"` 等内建模块在 `await import("file://...cache.mjs")` 下的实际加载与监听是否正常（静态看 `bun build --target node` 内建模块应保持外部引用，风险低，但值得 10 分钟实测一次）。
2. 插件 `PUT /api/settings` 后，桌面端收到 `settings_updated` → 异步 `loadSettings` 完成的实际延迟：PUT 返回后立刻（0ms / 200ms / 500ms）发起一次真实语音输入，确认客户端 `spCloud`/`spStop` 何时用上新 `baseUrl`。以及 `spCloud` 对 `openai-compatible.apiKey` 是否强制非空。
3. `DASHSCOPE_API_KEY` 或复用 `speechProviders.dashscope.apiKey` 时，从本地服务直连 `qwen-audio-3.1-asr-flash` + `parameters.vocabulary` 的真实响应 JSON 细节：`output.sentence` 的对象/数组形态、`usage` token 字段是否存在及数值、单次典型口述（如 10 秒中文带 50/200/500 热词）的输入/输出 token 数、延迟分布与折算成本。只有这个跑出来，才能把单次口述成本上限和「准确率/延迟明显不如基线」的切换阈值写成数字。
