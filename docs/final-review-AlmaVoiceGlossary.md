# Alma 语音术语库：需求阶段终审报告

审阅对象（修订后版本，commit `a1a2976`，前序 commit `84d3fbc`）：

- `docs/research-AlmaVoiceGlossary.md`（下称「研究」，引用 `research:行号`）
- `docs/PRD-AlmaVoiceGlossary-MVP.md`（下称「PRD」，引用 `PRD:行号`）
- `docs/review-AlmaVoiceGlossary.md`（上一轮 K3.2 审阅报告，P0/P1/P2 逐条意见）

审阅依据：`vibe-review`、`vibe-prd`（含 `references/cli-output.md`）、`D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`、`D:\Alma\alma-server\lib\server.mjs`、`D:\Alma\alma-server\lib\whisper.worker.js`，以及只读接口 `GET /api/settings`、`GET /api/whisper/models`、`GET /api/health`。

边界声明：

- 本轮没有修改除本报告外的任何文档，没有写实现代码，没有修改 Alma / Magpie 配置，没有调用付费百炼接口。
- 下文明确区分「本轮源码/只读接口已核实」「沿用上一轮 `Alma.exe` 静态分析结论（本轮未复核）」「未复核（第三方资料 / 需运行时 Spike）」。
- 本报告没有把任何验收标准当作已执行证据。

---

## 一、总体结论

**需再改（仅限 PRD 的文字级小修，不返工；修完即可进入 `vibe-techdesign`）。**

- 上一轮 5 条 P0、7 条 P1、3 条 P2 已**全部实质闭环**（其中 2 条带非阻断残留：P1-2 的「桌面客户端实际发送 WAV」事实未入档、P1-3 的完整请求/响应样本未留存但已诚实列进「实现前实测项」；P1-6 本身已闭环，但重写验收时引入了新缺陷，计入 M1/F4）。
- 主路线、MVP 范围、六条决策、生命周期与状态约定、验收体系彼此自洽，且与本轮源码核实结果一致；`vibe-prd` 的格式契约（Handoff Context 字段、文末 CLI 元数据块、无占位符）合规。
- 但本轮发现 **5 项须在进入技术设计前修订的文档问题（M1–M5，见第四节）**。其中 **M1 会让 11 条验收标准里的 3 条（AC4、AC9、AC10）无法执行，AC9 按字面不可能通过**：它们都依赖一个「可把上游地址指向本地桩」的测试接缝，而这个能力在 MVP 范围与约束里都没有定义；AC9 还要求用哨兵密钥「完成一次成功转写」，对真实百炼不可能成立（哨兵 → 401 → 按 PRD:88 的规则 401 不降级，直接失败）。
- 以上均为局部文字修改（预计 < 10 行改动，不涉及重新调研或架构调整），修完即通过；其余问题留给技术设计 / Spike，列在第五节。

---

## 二、上一轮审阅意见逐条闭环核对

判定口径：「闭环」= 修订稿对意见做了实质修改且与源码/事实一致，不是只加一句话。

### P0（5 条，全部闭环）

| 编号 | 上一轮核心要求 | 修订稿落点 | 本轮核实 | 判定 |
| --- | --- | --- | --- | --- |
| P0-1 | 删掉「Alma 会自动兜底本地 whisper」；区分本地服务不监听只能 502；端口占用不得指向身份不明端口；重写 AC4 | `research:7–13`（现状段，旧的架构图与本地 whisper 兜底已移除）、`research:63–69`；`PRD:42`（决策五）、`PRD:85`（失败状态）、`PRD:105–107`（AC5–AC7） | `transcribeSpeech` 读 `x-alma-audio-type`/`content-type` 缺省 `audio/wav`、`fileName:"speech.wav"`、失败 `console.warn("[speech] cloud transcription failed:")` + `502`；`g_i` 八个 provider 无 local；`GET /api/whisper/models` → `downloadedModels: []` | 闭环 |
| P0-2 | 砍掉本地 whisper 回退，改「两档 + 显式失败」；4xx 不盲重试（仅热词 400 去词重试一次）；禁止自递归；失败必须非 2xx | `PRD:23`、`PRD:42`、`PRD:87–89`、`PRD:104`；`research:69` | `n_i` 2xx JSON 对象且 `text` 非 string → 返回 `""`（静默空转写）属实；`t_i` 非 2xx 提取 `error`/`error.message`/`message`/`detail` 截 300 字拼 `HTTP <状态码> <摘要>`；主链路走百炼 HTTPS 端点，不经 `/api/speech/transcribe`，无递归风险 | 闭环 |
| P0-3 | 写明改全局设置走 `PUT /api/settings`（不是 `context.settings.update`）；快照/恢复/深合并/null 语义；`baseUrl` 拼接；启用顺序与回滚 | `PRD:22`、`PRD:54`、`PRD:62–63`、`PRD:105`；`research:15–21`、`research:23–29` | `updateSettings` 确为递归深合并（普通对象递归，其余直接覆盖，`null` 覆盖），写后 `broadcastSettingsSync("settings_updated", …)`；`this.app.put("/api/settings", …)` 存在；`A_i` 对 openai-compatible 只要求 `baseUrl` 非空，缺失 → `Mpn` 返回 null → `transcribeSpeech` 返回 **400** `No speech provider is set up`（与 `PRD:63`「报 400」一致）；`context.settings` 只读写插件私有 settings | 闭环 |
| P0-4 | 同进程生命周期闭环：`featureEnabled` 两层状态、`activate` 幂等、`dispose` 5 秒内恢复设置/释放端口、刷新与残留脏指向、手动恢复路径 | `PRD:46–54`（生命周期与状态约定）、`PRD:84–86`、`PRD:106–107`；`research:23–29` | `activatePlugin`：`await import` → `await c(r)` 无超时；抛错时 `status="error"` 并 `removePluginItems`/`removePluginPanels`；`deactivatePlugin` → `awaitPluginDispose`（`yos=5e3`），超时只 warn；`refresh` = `deactivateAllPlugins` → `loadPlugins` → `activateEnabledPlugins`（串行 `for…await`）；`loadPlugins` 默认 `enabled ?? true`，manifest 权限自动 `granted` 落库；`activationEvents` 仅出现在 manifest 的 zod schema（1 处）；`disablePlugin`/`deactivate`/`uninstall` 均走 `deactivatePlugin` | 闭环 |
| P0-5 | 密钥默认复用 `speechProviders.dashscope.apiKey`、环境变量显式覆盖、缺失拒绝启用；统一「不落文件/日志/错误响应/源码」口径；preflight；固定 `region=cn` | `PRD:44`（决策六）、`PRD:90`、`PRD:97`、`PRD:109`；`research:23`、`research:77–88` | 只读 `GET /api/settings`：`whisper.provider=dashscope`、`sttModel=qwen3-asr-flash`、`region=cn`、`language=zh`、dashscope `apiKey` 非空、`speechProviders` 无 `openai-compatible` 条目；`storage.secrets` 在 safeStorage 不可用时明文写盘并 `console.warn` 属实 | 闭环 |

### P1（7 条，全部闭环；P1-2/P1-3 带非阻断残留，P1-6 重写引入新缺陷）

| 编号 | 上一轮核心要求 | 修订稿落点 | 本轮核实 | 判定 |
| --- | --- | --- | --- | --- |
| P1-1 | 本地端口安全四件套：只绑回环、Bearer token、请求体上限、超时/并发 | `PRD:97`；`PRD:68` | 约束已写入只监听 `127.0.0.1`、拒绝 `Origin`、校验 Bearer token（token 写入 `speechProviders['openai-compatible'].apiKey`，`n_i` 确会加 `Authorization: Bearer`）、25MB、15 秒、并发 2 | 闭环（`Origin` 假设未列 Spike，见 F13） |
| P1-2 | 把 openai-compatible 请求/响应格式从「未验证」升级为接口事实 | `research:15–21`、`PRD:59–61` | 字段 `file`→`speech.wav`/`model`(`sttModel`，缺省 `whisper-1`)/可选 `language`、`Dqa` 拼接规则、响应三分支、`language` 正则均与源码一致 | 基本闭环；残留：上一轮建议写入的「桌面客户端实际发送 WAV（`spResample`/`spWAV` 之后）本地服务应解析 WAV 头」未入任何文档（见 F7） |
| P1-3 | 补 `language_hints`；补上游请求形态；Fun-ASR 只能本地服务直连百炼；切换阈值标「待实测」 | `PRD:36`、`PRD:64`；`research:59–61`、`research:71–75` | `FUa` 路由确为 `/^(paraformer\|fun-asr\|sensevoice)/` → 异步文件分支（不传热词）；`qUa` 只带 `format`、wav 时 `sample_rate:"16000"`（并把 16bit PCM 重采样到 16k）、`language_hints`；`qwen-asr` 分支 `parameters.asr_options={enable_itn:false, language?}` | 闭环（完整请求/响应样本未留存，已作为「实现前实测项 3」诚实披露，不造假） |
| P1-4 | 术语库外部编辑一致性：每次转写前读盘、原子写、损坏不覆盖原文件并备份 | `PRD:19`、`PRD:91`、`PRD:103`（AC3） | 与意见一致（代码未实现，属需求条文） | 闭环 |
| P1-5 | 词条校验规则表、超级热词独立开关、只注入启用词条、确定性截断顺序 | `PRD:70–80`、`PRD:110`（AC10） | 规则表覆盖术语/权重/超级热词/启用状态/重复；截断顺序「先超级热词（文件顺序前 50）→ 其余按权重降序、同权重按文件顺序到 2000」确定 | 闭环 |
| P1-6 | 验收可观测化（固定音频 T1/T2、桩上游注入、哨兵密钥、日志路径、重启判据）；日志补 token/延迟/热词数 | `PRD:25`、`PRD:99–111` | AC1–AC11 已重写；日志字段补齐；哨兵与桩上游写法已出现 | 基本闭环；但重写引入了新缺陷：AC9 不可执行（见 M1/F1）、AC4/AC10 依赖的桩上游接缝未定义（M1）、AC1 阈值口径不明（F4） |
| P1-7 | 「需要拍板」改名；Open questions 精简为真 Spike；niceToHave 与正文对齐；successMetrics 改写 | `PRD:32`、`PRD:124`、`PRD:20`、`PRD:147–150`、`PRD:160–165` | 标题已改「关键决策（已确定）」；Open questions 只剩 3 类 Spike；niceToHave 与正文「可选增强，不进验收」一致；successMetrics 4 条可实现 | 闭环 |

### P2（3 条，全部闭环）

| 编号 | 意见 | 修订稿落点 | 判定 |
| --- | --- | --- | --- |
| P2-1 | PRD 接口事实只保留单次请求相关限制 | `PRD:66`（只剩 2000 / 50 / 字符与词段长度 / 权重 1～5，无预编译管理细节） | 闭环 |
| P2-2 | 日志、备份与术语库放同一目录树 | `PRD:19`、`PRD:25`、`PRD:40`、`PRD:91`（`~/.config/alma/voice-glossary/` 下） | 闭环 |
| P2-3 | 状态栏档位文案固定 | `PRD:24` 固定四个文案；`PRD:87`、`PRD:104`、`PRD:107` 引用一致 | 闭环（语义留一处歧义，见 F5） |

---

## 三、自洽性核对

### 3.1 一致项（已逐项对照）

- **术语/状态名**：`术语库增强`、`直连降级（无热词）`、`未启用`、`错误：<原因>` 在 `PRD:24/87/104/107` 用词一致；`featureEnabled`、`术语库增强` 概念在 `PRD:46–54` 统一。
- **路径**：`~/.config/alma/voice-glossary/glossary.json`、`~/.config/alma/voice-glossary/logs/voice-glossary.log`、`glossary.corrupt-<时间戳>.json` 全部位于同一目录树；插件目录 `~/.config/alma/plugins/voice-glossary/` 与 plugin-creator SKILL 的全局插件目录规则一致。
- **端口/端点**：`127.0.0.1` + `http://127.0.0.1:<ALMA_PORT||23001>/api/settings`（源码 `XOn` 默认 `23001`，帮助文本一致）；上游端点 `https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation` 与研究一致；`region=cn` 与 `lki.cn` 一致。
- **模型名**：`qwen-audio-3.1-asr-flash`（主链路）、`qwen3-asr-flash`（降级与原通道）两文一致，没有残留「三档」「本地 whisper small」「dashscope 直连」等旧表述（全文检索为 0）。
- **数值上限**：2000 / 50 / 15 字符 / 7 片段 / 权重 1～5 在两文和词条校验表、AC10 一致。
- **决策与 Handoff**：`PRD:121–122` 的 Constraints/Decisions 与正文六条决策、`research:77–88` 的 Handoff 一致；`research` 的 Open questions 指向「实现前实测项」三条，与 `PRD:124` 列出的一致。
- **元数据块**：`mustHave` 8 项与 MVP 范围 1–8 一一对应；`niceToHave` 2 项与 `PRD:20` 一致；`successMetrics` 4 条与 AC1/AC2–3/AC4/AC5–6 对应。

### 3.2 不一致 / 不精确项（F1–F15，M1–M5 为必改）

#### M1（=F1）AC9 按字面不可执行；AC4/AC9/AC10 依赖的「桩上游」测试接缝没有写进需求

- **位置**：`PRD:109`（AC9）、`PRD:104`（AC4）、`PRD:110`（AC10）；`PRD:17–26`（MVP 范围无此能力）、`PRD:95–97`（约束）。
- **事实**：`sk-sentinel-voice-glossary` 不是有效百炼密钥。以它请求真实上游会得到 401；而按 `PRD:23` / `PRD:88` 的规则，401 不降级、直接返回非 2xx。因此 AC9 的「完成一次成功转写与一次失败转写」在真实上游下不可能同时发生。AC4（把本地服务的上游地址指向返回 500 的本地桩服务）与 AC10（用桩上游检查请求体）同样要求本地服务支持可配置的上游地址，但 MVP 范围与约束里既没有这个配置项，也没有说明它是「仅测试用」。
- **影响**：11 条验收标准中 3 条无法执行；技术设计也拿不到这个需求点，可能整个测试体系落空。
- **建议**（二选一或并用）：
  1. 在 `PRD:21`（MVP 3）或约束补一句：「本地服务支持仅测试用的上游地址覆盖（例如环境变量 / 测试配置，默认固定为百炼北京端点）」；
  2. 改写 AC9：「在 AC4 的桩上游下，把 `DASHSCOPE_API_KEY` 覆盖为哨兵字符串 `sk-sentinel-voice-glossary`，分别完成一次成功（桩返回 200）与一次失败（桩返回 401）转写后，在……检索不到该哨兵」。

#### M2（=F2）PRD 接口事实没有写降级模型 `qwen3-asr-flash` 的请求/响应契约

- **位置**：`PRD:64–65` vs `research:11`、`research:57`、`research:71–75`。
- **事实**：`PRD:65` 无条件写「上游响应文本在 `output.sentence` 下……本地服务两种都要兼容」——这只是主链路 `qwen-audio-3.1-asr-flash` 的形态。降级目标 `qwen3-asr-flash` 的文本在 `output.choices[0].message.content`（`research:57` 写了），请求走 qwen-asr 分支：`{audio:"data:<mime>;base64,…"}` + `parameters.asr_options = { enable_itn:false, language? }`（`research:11`）。按 `PRD:65` 字面实现，降级路径会读不到文本。
- **建议**：`PRD:64–65` 补一句降级模型的请求体与响应路径，或注明「降级请求/响应契约见 research 的接口事实」。

#### M3（=F3）「任何失败都返回 HTTP 502」不准确，且与 `PRD:63` 自相矛盾

- **位置**：`PRD:58`、`research:9`；对照 `PRD:63`。
- **事实**：`transcribeSpeech` 在 `ML(...)` 返回 null（provider 未配置，含 openai-compatible 的 `baseUrl` 为空）时返回 **400** `No speech provider is set up`；空音频返回 400 `No audio`；只有上游通道调用抛错才进 catch → `502` + `console.warn("[speech] cloud transcription failed:")`。`PRD:63` 自己已经写了「只清 `baseUrl` …会让语音输入直接报 400」。
- **建议**：两文都改成「上游通道调用失败（含网络错误、非 2xx、超时）统一 502 并打 `[speech] cloud transcription failed:`；provider 未配置或 `baseUrl` 为空时返回 400」。

#### M4（=F9）「消除启动窗口期的 502」过强；「activate 失败时全局设置已由 dispose 恢复」只对刷新路径成立

- **位置**：`PRD:50`、`PRD:84`。
- **事实（本轮源码核实）**：`start()` 里 `ho.loadPlugins().then(()=>ho.activateEnabledPlugins())` 是一条**不 await 的后台链**，紧接着就执行 `n("Finding available port...")` → `server.listen("127.0.0.1")`。也就是说 HTTP 服务开始接受 `/api/speech/transcribe` 时，本插件的 `activate` 可能还没跑完——正常重启（`whisper.provider` 持久化为 `openai-compatible`）时，这段窗口里语音仍会 502，插件无法「消除」它，只能在 `activate` 开始后尽快绑定或恢复快照。另外 `activateEnabledPlugins` 是串行 `for…await`，若排在前面的某个 enabled 插件的 `activate` 卡住（无超时），本插件永远不会被激活，脏指向会一直保留到用户手动处理。
- **建议**：把「消除启动窗口期的 502」改为「不再扩大窗口：`activate` 一开始先完成监听或立即恢复快照」；`PRD:84` 的「`activate` 失败时全局设置已由 `dispose` 恢复」限定为「插件刷新路径下」；「关键失败状态」补一条「其他插件的 activate 卡住 / 本插件激活失败：设置残留指向本插件端口，语音报 502；按 `PRD:42` 的手动恢复路径在 Alma 语音设置里切回 `dashscope`」。

#### M5（=F10+F11）两处一致性小修

- `PRD:105`（AC5）写「`speechProviders['openai-compatible']` 里插件写入的键**恢复为原值**」，而 `PRD:54` 写「原对象不存在时……**恢复为 `null`**」。建议 AC5 改成「恢复为启用前的值（原对象不存在时为 `null`）」。
- `PRD:151–159` 的 `notInMvp` 只有 7 项，`PRD:30`「明确不做」有 9 项：少了「非 Alma 平台支持」和「任何 OpenAI/GPT/Codex 相关服务」。建议补齐，或把后者归入 Constraints 说明。

---

## 四、必须在进入技术设计前解决的问题（M1–M5，汇总）

| 编号 | 一句话 | 改动位置 | 性质 |
| --- | --- | --- | --- |
| M1 | AC9 按字面不可执行；AC4/AC9/AC10 依赖的「测试用上游地址覆盖」接缝没写进需求 | `PRD:21` 或 `PRD:95–97`；`PRD:109` | 验收缺口（阻断 3 条 AC） |
| M2 | 接口事实缺降级模型 `qwen3-asr-flash` 的请求/响应契约 | `PRD:64–65` | 文档遗漏（会导致降级解析错误） |
| M3 | 「任何失败都返回 502」不准确，与 `PRD:63` 的 400 矛盾 | `PRD:58`、`research:9` | 事实精度 |
| M4 | 「消除启动窗口期的 502」过强；「activate 失败时已由 dispose 恢复」只对刷新成立 | `PRD:50`、`PRD:84`、`PRD:85` | 事实精度 + 失败状态补全 |
| M5 | AC5「恢复为原值」与「恢复为 null」措辞对齐；`notInMvp` 补 2 项 | `PRD:105`、`PRD:151–159` | 一致性 |

以上五项都是局部文字修改（预计 < 10 行），不改变任何决策、范围或架构；修完即可进入 `vibe-techdesign`，无需再做完整一轮审阅。

---

## 五、留给技术设计 / Spike 处理（不阻断进入技术设计）

| 编号 | 事项 | 说明 / 建议 |
| --- | --- | --- |
| F4 | AC1「转写三次，目标写法命中数不超过 2 次」没有统计口径（三次合计还是每次？5 个写法怎么计？）也没有基线数据支撑，云端输出有波动 | 由 Spike / 技术设计先记录 qwen3-asr-flash 对 T1 的基线 T0，再固定口径与阈值；可改写成「增强组命中数 > 停用后基线」 |
| F5 | 状态栏文案规则有歧义：`PRD:24` 说「最近一次降级或失败原因写进 `错误：` 文本」，但 `PRD:104` 断言降级时显示的是 `直连降级（无热词）`；`错误：<原因>` 何时出现也没定义 | 技术设计固定四态文案与切换规则（例如降级态不附原因、原因只进日志；或写成 `直连降级（无热词）：<原因>` 并同步 AC4） |
| F6 | 超时预算未定数字：`PRD:97`「单请求上游超时 15 秒，主链路加降级总预算小于客户端转写超时」，而客户端超时值仍是 Open question（`PRD:124`）；若客户端超时 ≤ 30 秒则 15+15 超预算 | Spike 2 测出客户端超时后，技术设计回填单请求超时/总预算具体数值 |
| F7 | 上一轮 P1-2 的残留：桌面客户端实际发送 WAV（`spResample`/`spWAV` 之后）的事实未写入修订后文档；`PRD:64` 写了 `format`、`sample_rate` 但没写取值来源 | 技术设计确认收到的音频格式、是否按 Alma `qUa` 的做法做 16k 重采样、`sample_rate` 取值；日志「音频时长」来源也从 WAV 头算 |
| F8 | 权限：`PRD:68` / `research:29` 的「运行时真正检查的权限」清单不完整（源码还包括 `chat:read`、`chat:write`、`providers:manage`）；且 PRD 要求「通知给出原因」（`PRD:90`、AC8），但没写 manifest 必须声明 `notifications`（否则 `context.ui.showNotification` 只 `console.warn` 不弹窗，源码已核）；若用 `context.settings.update` 持久化 `featureEnabled` 还需要 `settings:write` | 技术设计列出 `manifest.permissions`；文档把清单改成「与本插件相关的运行时检查权限」或列全 |
| F12 | `PRD:25` 把「输入输出 token 数」写成确定的日志字段，但上游是否返回 `usage` 仍是 `PRD:124` 的 Open question | 改成「上游返回 `usage` 时记录，否则记 null；Spike 3 实测定案」 |
| F13 | 具体端口号未定（`PRD:21` 只写「固定端口」）；`PRD:97`「拒绝带 `Origin` 头的请求」依赖 Alma 服务端 fetch 不带 Origin（`networkFetch` 是包装过的原生 fetch，预期不带，但未列入实测项） | 技术设计选定端口号并写死；把「`n_i`/`networkFetch` 不带 `Origin` 头」加进 Spike 2 |
| F14 | 「正常退出 Alma 不调用插件 `dispose`」未核实，而 AC7 依赖它（若退出时调用了 `dispose`，`dispose` 会把 `whisper.provider` 恢复成 dashscope，重启后就不该再是 `openai-compatible`） | 本轮源码只确认 `deactivateAllPlugins` 仅被 `refresh` 调用、`disable/uninstall` 走 `deactivatePlugin`；桌面端退出路径未核。Spike 2 增加：开启术语增强后正常退出并重启，确认 `whisper.provider` 仍为 `openai-compatible` |
| F15 | 第三方资料未复核：模型对比表里本轮新改的 `streaming`/`message` RPM 1200 与输出单价（`research:54–55`）本轮没有联网复核 | 沿用文档标注的模型页来源；如要用于成本结论，需在 Spike 3 时一并对照官方页面 |
| — | 上一轮 `Alma.exe` 静态分析结论（`spCloud` 读 `baseUrl`/`apiKey`、`spStop.func1` 先 `spResample`/`spWAV` 再 POST、`syncSettingsEvent` 命中 `settings_updated` 后 `loadSettings`）本轮**未重新做**，沿用上一轮结论，已列入 Spike 2 验证 | — |

---

## 六、`vibe-prd` 格式契约核对

对照 `vibe-prd/SKILL.md` 与 `references/cli-output.md`（本轮已读）：

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| 保存路径 | 符合 | 工作区无 `vibe.project.json`，默认路径 `docs/PRD-AlmaVoiceGlossary-MVP.md` 存在且位置正确 |
| 内容要素（目标用户与问题、核心旅程、MVP 范围、明确不做、失败状态、约束、可观测验收标准） | 符合 | 各章节齐全；验收标准有 M1 所述可执行性缺陷，属内容问题不是格式问题 |
| 事实与假设区分 | 符合 | 未验证项集中在「实现前实测项」与 Handoff Open questions；没有把假设写成保证（除 M4 的「消除」措辞过强） |
| 不把计划验收伪装成已执行证据 | 符合 | AC1–AC11 均为未来验收措辞；研究里标注的「本机实测（2026-12-26）」是此前已给定的实测事实 |
| 末尾 `## Handoff Context` + `- Field: value` 字段 | 符合 | `PRD:113–125`：App、User level、Platform、Budget、Timeline、Mode、Constraints、Decisions、Source files、Open questions，另附 Next stage（`vibe-techdesign`）；`PRD:115` 起均为 `- 字段: 值` |
| 最后一个 `---` 之后跟 fenced JSON 元数据块 | 符合 | `PRD:127–167`：`---` → ```` ```json ```` → 合法 JSON（已实际解析通过），其后无正文 |
| JSON 必填字段与占位符 | 符合 | `schemaVersion:1`、`documentType:"prd"`、`appName`、`oneLiner`、`targetUsers`、`phase:"Foundation"`、非空 `mustHave`、`niceToHave`、`notInMvp`、`successMetrics` 齐全；无 `[App Name]` 类模板残留（方括号匹配到的只是 JSON 数组本身） |
| JSON 与正文一致性 | 基本符合 | `mustHave` 8 项 ↔ MVP 1–8；`niceToHave` ↔ `PRD:20`；`successMetrics` ↔ AC；`notInMvp` 比「明确不做」少 2 项（M5） |

`vibe-prd` 格式骨架**合格**，无需重排格式。

---

## 七、本轮实际核验 vs 未复核

**本轮实际运行 / 核实过**：

- 完整读取三份文档、`vibe-review/SKILL.md`、`vibe-prd/SKILL.md`、`vibe-prd/references/cli-output.md`、`plugin-creator/SKILL.md`、`whisper.worker.js` 头部与 `server.mjs` 相关片段。
- 在 `D:\Alma\alma-server\lib\server.mjs` 中定位并核对：`transcribeSpeech`（`x-alma-audio-type`/`content-type`/缺省 `audio/wav`/`speech.wav`/400/502/`[speech] cloud transcription failed:`）、`ML` 分发、`g_i`（8 个 provider）、`Mpn`/`A_i`（openai-compatible 只要求 baseUrl）、`Dqa`/`n_i`/`t_i`（multipart 字段、baseUrl 拼接、响应三分支、Bearer 头）、`FUa`（模型路由）、`mki`/`qUa`/`hki`（qwen-asr 与 qwen-audio-asr 请求形态、`sample_rate`、`language_hints`、`output.sentence` 兼容提取）、`updateSettings`（深合并/null/广播）、`/api/settings` GET/PUT 路由、`XOn`（`ALMA_PORT` 缺省 23001）、`FOi`（`context.settings`、`showNotification` 权限分支、`storage`/`secrets`）、`activatePlugin`（`await import` → `await c(r)` 无超时、catch → `error` 并移除状态栏/面板）、`deactivatePlugin`/`awaitPluginDispose`（`yos=5e3`）、`disablePlugin`/`uninstallPlugin`/`refresh`/`activateEnabledPlugins`/`deactivateAllPlugins`、`loadPlugins`（默认 `enabled ?? true`、权限自动 `granted`）、`activationEvents`（仅 schema 1 处）、启动顺序（后台链 `loadPlugins().then(activateEnabledPlugins)` 后立即 `server.listen`）、权限字符串计数（`network:localhost` 0 次；`chat:read`/`chat:write`/`providers:manage`/`settings:write`/`tools:register`/`filesystem:read`/`filesystem:write`/`notifications` 均有运行时检查）、`vocabulary_id`/`speech-biasing` 命中 0 次。
- 只读调用本机 `GET http://127.0.0.1:23001/api/settings`、`/api/whisper/models`、`/api/health`（返回 `version:"0.4.3077"`，与两文标注一致）；未做任何 PUT/POST。
- 对 PRD 末尾 JSON 做了实际解析校验，确认字段齐全、无模板占位符、文件在 JSON 块后结束。

**本轮未复核（如实披露）**：

1. 需要运行时 Spike 才能定案的三项（`research:71–75` 的三条）：Bun 编译插件下 `node:http`/`node:fs` 的加载与 `dispose` 释放端口；`PUT /api/settings` 后客户端 `loadSettings` 的生效延迟、客户端是否要求 `openai-compatible.apiKey` 非空、客户端转写超时值；`qwen-audio-3.1-asr-flash` 加 `parameters.vocabulary` 的真实响应 JSON、`usage` 字段、50/200/500 热词的 token 与延迟、成本、`language_hints` 缺失时中文热词是否生效。**以上任一项本轮都未声称通过。**
2. 上一轮对 `D:\Alma\Alma.exe` 的静态分析结论（`spCloud`、`spStop.func1`、`syncSettingsEvent`、`spStart.func1`）本轮未重做，沿用上一轮。
3. 百炼模型的 RPM、价格、热词限额、`qwen3-asr-flash` 的 `asr_options.context` 被忽略等第三方/实测数据本轮未复核（按文档标注的来源沿用）。
4. 未调用付费百炼接口、未安装/启动测试插件、未改任何配置。

---

## 八、遗留风险（修订后仍需关注）

1. **启动窗口期 502 无法被插件完全消除**（本轮源码核实）：`server.listen` 与后台插件激活并发。`whisper.provider` 持久化为 `openai-compatible` 时，Alma 刚起来、本插件 `activate` 尚未完成的那段时间，语音输入会 502。若排在前面的其他 enabled 插件 `activate` 卡住（无超时），本插件可能永不激活，用户只能走 `PRD:42` 的手动恢复路径。
2. **客户端生效时序未知**：`PUT /api/settings` 返回后客户端 `loadSettings` 是异步拉取（上一轮 `Alma.exe` 静态线索）；启用命令「回读确认」只能确认服务端存储，不能证明客户端已生效；客户端是否要求 `openai-compatible.apiKey` 非空也未知。→ Spike 2。
3. **超时预算**：客户端转写超时未知，`PRD:97` 的「15 秒单请求 + 总预算小于客户端超时」目前无法验证，存在数字打架风险（F6）。
4. **成本与切换阈值仍空着**：`Budget` 写「单次口述成本上限待实测回填」，`PRD:36` 的切换阈值待实测；且日志的 token 字段依赖上游是否返回 `usage`（尚未确认）。
5. **`usage`/token 日志口径未定**（F12），热词规模 50/200/500 的 token 与延迟未测，热词互相干扰的上限（面板提示阈值）未写进 PRD。
6. **测试接缝缺位**：M1 修好前，AC4/AC9/AC10 无法执行；修好后，技术设计需要把「仅测试用上游地址覆盖」正式设计出来并确保生产默认不可被随意改动。
7. **正常退出不复位设置这一前提未验证**（F14）：若桌面端退出时触发 `dispose`/deactivate，AC7 的「重启后仍 `openai-compatible`」将失败，需要调整 `dispose` 语义或验收。
8. **`dispose` 5 秒窗口内要做的事情不少**（停新请求、关 keep-alive、释放端口、PUT 恢复设置）：若 5 秒超时只 warn 继续，可能出现「设置未恢复但插件已被视为停用」的中间态；技术设计要让恢复优先于端口释放（或并行）。
9. **权限声明不完整**（F8）：`notifications` 不声明则「通知给出原因」（`PRD:90`、AC8）只会变成 `console.warn`。
10. **第三方数据未复核**（F15）：模型 RPM/单价若用于成本上限，需要与官方页面再对一次。

---

## 九、下一步建议

1. **先做 M1–M5 一轮小修**（只改 PRD，M3 顺带改 research:9 / research:29；预计 < 10 行），重点是：
   - 在 MVP 3 / 约束补「仅测试用的上游地址覆盖」这一能力；
   - 改写 AC9（桩上游下用哨兵完成一次成功（桩 200）+ 一次失败（桩 401））；
   - `PRD:64–65` 补降级模型 `qwen3-asr-flash` 的请求与响应契约；
   - `PRD:58` 与 `research:9` 的「任何失败都返回 502」改为「上游调用失败 502；provider 未配置/baseUrl 为空 400」；
   - `PRD:50`/`PRD:84` 的措辞修正 + 关键失败状态补一条「其他插件 activate 卡住 / 本插件激活失败」；`PRD:105` 与 `notInMvp` 对齐。
2. **然后进入 `vibe-techdesign`**。技术设计至少要把第五节中的 F5（状态栏四态规则）、F6（超时数字）、F7（音频格式/WAV/采样率）、F8（`manifest.permissions`，含 `notifications`）、F12（token 日志字段条件化）、F13（端口号 + `Origin` 验证）写成明确设计。
3. **Spike 顺序建议**（都在技术设计阶段内做，不要先写实现）：
   - 先 Spike 2（客户端时序：`PUT → loadSettings` 延迟、`apiKey` 非空要求、客户端超时、退出不 `dispose`）——它影响启用流程、超时与 AC7 的写法；
   - 再 Spike 1（Bun 编译后 `node:http`/`node:fs` 加载、`dispose` 5 秒内释放端口）；
   - 再 Spike 3（10 秒中文口述在 50/200/500 热词下的响应 JSON、`usage`、延迟与折算成本，以及 `language_hints` 缺失时的热词生效情况）——回填 Budget、切换阈值与日志字段。
4. M1–M5 修完后无需再来一轮完整审阅：可由原规划会话对照本报告第四节逐条核对差异，确认后直接进入技术设计。
