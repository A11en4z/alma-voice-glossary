# Alma 语音术语库 MVP 技术设计

## 设计依据与边界

本文档把 `docs/PRD-AlmaVoiceGlossary-MVP.md` 的需求落成可实现的结构。实现由编码 agent 完成，本文档只给组件边界、接口约定、时序与常量，不写实现代码。

本文档引用的 Alma 源码事实出自 `D:\Alma\alma-server\lib\server.mjs`（Alma 0.4.3077）：`transcribeSpeech`（转写入口与 400/502 出口）、`n_i`（`openai-compatible` 客户端）、`Dqa`（`baseUrl` 拼接）、`t_i`（非 2xx 摘要）、`mki`/`qUa`/`hki`（dashscope 两条分支的请求构造与文本提取）、`updateSettings`（`PUT /api/settings` 的递归深合并）、`activatePlugin`/`deactivatePlugin`/`awaitPluginDispose`/`refresh`（插件生命周期）、`compileTypeScript`（`bun build --target node --format esm`）。插件 API 形态出自 `D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`。未在这两处核实的行为一律标注「待实测」。

## 架构总览

插件在 Alma 服务端进程内运行。`activate(context)` 返回 `{ dispose() }`，内部起一个只绑回环的本地转写服务。Alma 的 `whisper.provider` 指向 `openai-compatible`、`baseUrl` 指向该服务之后，语音请求先到插件，插件再按术语库注入即时热词并调用百炼。

```
┌────────────────────────── Alma 服务端进程 ──────────────────────────┐
│                                                                     │
│  桌面客户端 ──POST /api/speech/transcribe──▶ transcribeSpeech       │
│                                                 │ whisper.provider  │
│                                                 ▼                   │
│                                   openai-compatible 客户端 n_i      │
│                                   multipart POST + Bearer           │
│                                                 │                   │
│  ┌──────────── voice-glossary 插件（同进程） ───┼───────────────┐   │
│  │                                            ▼                │   │
│  │   本地转写服务  127.0.0.1:23901                            │   │
│  │     ├─ Origin 拒绝 / Bearer 校验 / 25MB / 并发 2           │   │
│  │     ├─ multipart 解析 → WAV 头解析                        │   │
│  │     ├─ 术语库读盘、校验、截断                              │   │
│  │     ├─ 上游客户端 ──主链路──▶ qwen-audio-3.1-asr-flash     │   │
│  │     │              └─降级──▶ qwen3-asr-flash               │   │
│  │     └─ 归一化 {text, language}，失败一律非 2xx             │   │
│  │                                                             │   │
│  │   生命周期编排                                              │   │
│  │     ├─ 启用 / 停用命令     ├─ 快照与恢复（PUT /api/settings）│   │
│  │     ├─ 状态栏四态         ├─ 面板（createPanel）           │   │
│  │     └─ 元数据日志                                          │   │
│  └─────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
        │ HTTPS（百炼北京端点）              │ HTTP 回环
        ▼                                   ▼
  multimodal-generation 端点         Alma 自身 /api/settings
```

### 组件边界

| 模块 | 文件 | 职责 | 不做 |
| --- | --- | --- | --- |
| 生命周期编排 | `main.ts` | `activate`/`dispose`、注册面板与命令与状态栏、启用停用流程、启动竞态处理 | 不直接构造上游请求 |
| 本地转写服务 | `server.ts` | 监听、Origin 拒绝、Bearer 校验、体积上限、multipart 解析、并发与超时、响应归一化 | 不读写全局设置、不写术语库 |
| 上游客户端 | `upstream.ts` | 两条链路的请求构造、响应文本提取、错误分类 | 不决定降级与否 |
| 术语库 | `glossary.ts` | 读盘、校验、截断、原子写、损坏备份、导入导出 | 不缓存词条 |
| 设置桥 | `settings-bridge.ts` | `GET`/`PUT /api/settings`、快照保存与恢复、脏指向判定 | 不做业务判断 |
| 状态与日志 | `state.ts` | 状态栏四态、日志行写入与轮转、错误摘要脱敏 | 不记音频、文本、词条、密钥 |
| 常量 | `constants.ts` | 端口、路径、超时、上限 | — |

`upstream.ts` 只发请求与解析响应，降级决策放在 `server.ts` 的请求流水线里，这样并发、超时与预算只有一处计算。

### 数据归属

| 数据 | 位置 | 写入方 |
| --- | --- | --- |
| 术语库 | `~/.config/alma/voice-glossary/glossary.json` | 用户与插件 |
| 损坏备份 | 同目录 `glossary.corrupt-<时间戳>.json` | 插件 |
| 导出文件 | `~/.config/alma/voice-glossary/exports/` | 插件 |
| 元数据日志 | `~/.config/alma/voice-glossary/logs/voice-glossary.log` | 插件 |
| `featureEnabled`、快照、本地 token | Alma 插件私有设置（`context.settings`，落 SQLite） | 插件 |
| `whisper.*`、`speechProviders.*` | Alma 全局设置（落 SQLite，经 `PUT /api/settings`） | 插件写、Alma 存 |
| 百炼密钥 | `speechProviders.dashscope.apiKey` 或环境变量 `DASHSCOPE_API_KEY` | 用户 |

术语库与日志放在插件目录之外，插件升级不会覆盖词条，用户可以直接用外部编辑器改文件。

## 目录与路径

插件目录是 `~/.config/alma/plugins/voice-glossary/`。Alma 用内置 Bun 把 `main.ts` 编译到 `userData/plugin-cache` 再 `await import`，插件目录里任何 `.ts`/`.json` 文件变化都会让缓存失效，所以多文件拆分不需要额外构建步骤。实现不要用 `__filename` 与 `__dirname`，源码里出现这两个标识会让 Alma 生成包装文件。

| 文件 | 内容 |
| --- | --- |
| `manifest.json` | 插件清单 |
| `main.ts` | 入口，导出 `activate` |
| `server.ts`、`upstream.ts`、`glossary.ts`、`settings-bridge.ts`、`state.ts`、`constants.ts` | 见组件边界 |
| `panel.html` | 面板页面，由 `createPanel` 的 `html` 载入 |

数据目录是 `~/.config/alma/voice-glossary/`，首次写入前用 `fs.mkdirSync(dir, { recursive: true })` 建好 `exports/` 与 `logs/`。

## 本地转写服务

### 监听与端点

服务用 `node:http` 的 `createServer` 监听 `127.0.0.1:23901`。端口写死，不做动态分配：全局设置里存着 `baseUrl`，端口漂移会让设置指向错误目标。

| 端点 | 方法 | 用途 |
| --- | --- | --- |
| `/audio/transcriptions` | `POST` | 接收 Alma 的 multipart 转写请求 |
| `/healthz` | `GET` | 自检与验收，Alma 不调用 |

`/audio/transcriptions` 只接受 `multipart/form-data`，成功返回 `200` 与 `{"text": "...", "language": "zh"}`。`/healthz` 返回 `{"ok": true, "featureEnabled": true, "state": "enhanced", "glossary": "ok", "upstream": "dashscope"}`，字段只含状态，不含词条、密钥与本地 token。

`/healthz` 不校验 Bearer：它只绑回环、不返回敏感内容，验收时可以直接 `curl`。其余路径返回 `404`，`/audio/transcriptions` 收到非 `POST` 返回 `405`。

### 安全边界

服务在读请求体之前按顺序检查四件事，任何一项不过就返回非 2xx。

1. 请求带 `Origin` 头时返回 `403`。Alma 的 `n_i` 只在 `apiKey` 非空时加 `Authorization` 头，源码里没有设置 `Origin`；底层 fetch 是否自动补 `Origin` 属于待实测项。
2. `Authorization` 缺失或与本地 token 不一致时返回 `401`。比较用 `crypto.timingSafeEqual`，长度不同直接判失败。
3. `Content-Length` 大于 25MB 时返回 `413`。流式读取累计超过 25MB 同样返回 `413` 并销毁连接。
4. `Content-Type` 不是 `multipart/form-data` 或取不到 boundary 时返回 `400`。

本地 token 是回环防护凭据，不属于百炼密钥口径。它随插件私有设置持久化，重启后复用同一个值，避免启动窗口期里 Alma 用旧 token 打过来被拒。

### 请求处理流水线

一次请求按固定顺序走完，每一步的失败都直接变成非 2xx 响应。

```
收到请求
  → Origin / Bearer / 体积 / Content-Type 检查
  → 解析 multipart，取 file、model、language
  → 解析 WAV 头，取 format、sample_rate、音频时长
  → 读术语库，校验并截断，生成 vocabulary
  → 取得并发槽位（最多 2 个在途，队列最多 4 个）
  → 主链路请求（带 vocabulary）
  → 成功且文本非空 → 200
  → 可降级错误且剩余预算足够 → 降级链路一次
  → 仍失败 → 502 / 504
  → 写日志行、更新状态栏
```

multipart 解析器不引第三方依赖：取 `Content-Type` 里的 boundary，按 `--boundary` 切分，逐段解析头部，第一个 `name="file"` 的段作为音频并保留它的 `Content-Type` 与 `filename`，`model` 与 `language` 取文本段。缺 boundary、缺 `file` 段、`file` 段为空都返回 `400`。本地服务不解释 `model` 字段，Alma 缺省会发 `whisper-1`。

### 音频格式与采样率

Alma 的 `transcribeSpeech` 把 `x-alma-audio-type` 或 `content-type` 交给 `n_i`，缺省按 `audio/wav`，文件名写死 `speech.wav`。本地服务按 Alma `qUa` 的同一套判定识别格式：前 4 字节是 `RIFF` 且第 8–11 字节是 `WAVE` 记为 `wav`，mime 含 `mpeg` 或 `mp3` 记为 `mp3`，含 `ogg` 或 `opus` 记为 `opus`，其余返回 `415`。

WAV 头解析取 `fmt ` 块的 `audioFormat`、`channels`、`sampleRate`、`bitsPerSample` 与 `data` 块长度，音频时长按 `dataBytes / (sampleRate × channels × bitsPerSample / 8)` 计算并写进日志的 `audioMs`。解析失败不阻断请求：格式仍按 mime 判定，`audioMs` 记 `null`。

本地服务不做重采样。请求体里的音频字节原样 base64 发给上游，`sample_rate` 填 WAV 头里的真实采样率（字符串），mp3 与 opus 不带 `sample_rate`。Alma 自己的 `qUa` 会在 16 bit PCM 时重采样到 16 kHz 并固定写 `"16000"`；桌面客户端在 `spResample`/`spWAV` 之后才发请求（上一轮对 `Alma.exe` 的静态结论，本轮未复核），预期到达的已经是 16 kHz 单声道 16 bit。这条假设由实测 2 核对：客户端实际发来的不是 16 kHz、或上游拒绝其他采样率的 WAV 时，本地服务补一个「16 bit PCM 转 16 kHz 线性重采样并重新封装 WAV」的步骤，同时把 `sample_rate` 固定成 `"16000"`。

Alma 的 `qUa` 收到 400 时会把音频上传到 OSS 再用 URL 重试一次。本地服务不做这一步：音频只发往百炼识别接口，不发往第三方对象存储。

### 并发、超时与关闭

并发由一个计数信号量控制：在途上游请求最多 2 个，等待队列最多 4 个，队列满时新请求返回 `503 {"error": "busy"}`。排队等待计入总预算。

超时用 `AbortSignal.timeout` 控制单次上游请求，用整请求的截止时间控制总预算，数字见「超时预算」。Alma 的 `n_i` 调 fetch 时不带 `signal`，Alma 侧没有超时保护；本地服务必须自己兜住，否则一次上游卡死会挂住 Alma 的转写请求直到桌面客户端放弃。

`server.keepAliveTimeout` 设 5000 毫秒，`headersTimeout` 设 10000 毫秒。关闭顺序固定：`server.close()` 停止接收新连接，`closeIdleConnections()` 放掉空闲连接，等待在途请求最多 2000 毫秒，最后 `closeAllConnections()`。这个顺序让在途请求有机会写完响应。

## 上游契约

两条链路都发到同一个端点 `https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`（固定 `region=cn`），请求头是 `Authorization: Bearer <百炼密钥>` 与 `Content-Type: application/json`。

### 主链路请求

主链路用 `qwen-audio-3.1-asr-flash`，请求体形态照 Alma 的 `qUa`：

```json
{
  "model": "qwen-audio-3.1-asr-flash",
  "input": {
    "messages": [
      { "role": "user", "content": [ { "type": "input_audio", "input_audio": { "data": "data:audio/wav;base64,<音频>" } } ] }
    ]
  },
  "parameters": {
    "format": "wav",
    "sample_rate": "16000",
    "language_hints": ["zh"],
    "vocabulary": { "Magpie": 4, "祺元": 50 }
  }
}
```

`language_hints` 取 multipart 的 `language` 字段（本机为 `zh`），该字段缺失时省略。`vocabulary` 的键是术语、值是整数权重；启用词条为零或术语库损坏时整字段省略。校验与截断规则按 PRD 的「词条校验规则」执行。

### 降级链路请求

降级链路用 `qwen3-asr-flash`，请求体形态照 Alma `mki` 的 qwen-asr 分支：

```json
{
  "model": "qwen3-asr-flash",
  "input": {
    "messages": [ { "role": "user", "content": [ { "audio": "data:audio/wav;base64,<音频>" } ] } ]
  },
  "parameters": { "asr_options": { "enable_itn": false, "language": "zh" } }
}
```

降级请求不带任何热词字段。`language` 同样取 multipart 的 `language`，缺失时省略。

### 响应文本提取

两条链路共用一个提取函数，顺序照 Alma 的 `hki`。

1. `output.choices[0].message.content` 是数组时拼接各段 `text`。
2. `output.text` 是字符串时取它。
3. `output.sentence` 是数组时拼接各段 `text`，是对象时取 `text`。
4. 三处都取不到时返回空字符串，按失败处理。

数组拼接照 Alma 的 `jG`：每段先 `trim()`，段间按两侧是否中日韩标点决定是否插空格。实现直接复刻该判定；复刻不了时退化为「逐段 trim 后直接相连」，并用实测 3 的真实多段响应核对。

返回给 Alma 的 `language` 取上游的 `output.choices[0].message.annotations[0].language`，取不到就回填请求里的 `language`，再取不到就写 `zh`。Alma 的 `n_i` 用大小写不敏感的 `^[a-z]{2,3}([-_][a-z0-9]+)*$` 校验该字段，不合规会直接丢弃。

### 降级切换条件

| 主链路结果 | 是否降级 | 说明 |
| --- | --- | --- |
| 2xx 且文本非空 | 否 | 成功，状态栏 `术语库增强` |
| 2xx 但文本为空 | 是 | 空文本等于没转写 |
| 网络错误、连接失败 | 是 | |
| 单次超时 | 是 | 剩余总预算不足 3000 毫秒时不降级 |
| HTTP 5xx | 是 | |
| HTTP 400 且摘要命中热词特征 | 是 | 特征词是 `vocabulary`、`hotword`、`hot word`、`热词` |
| HTTP 400 且未命中特征 | 否 | 按非热词原因处理 |
| HTTP 401、403 | 否 | 同一把密钥，降级也会失败 |
| HTTP 429 | 否 | 限流，降级会加重限流 |
| 其他 4xx | 否 | |
| 降级也失败 | — | 返回非 2xx，不返回空文本 |

热词特征词判定是启发式，摘要取不到时按不降级处理。实测 3 会用一次真实的 400 响应校准这组特征词。

### 超时预算

PRD 约束给的是「单请求上游超时 15 秒、总预算小于客户端转写超时」，客户端转写超时目前未知。下表按实测 2 量出的客户端超时 T 决定取值，回填前先用默认档。

| 客户端转写超时 T | 单次上游超时 | 总预算 | 处理 |
| --- | --- | --- | --- |
| T ≥ 20 秒 | 9000 毫秒 | 15000 毫秒 | 默认档 |
| 15 秒 ≤ T < 20 秒 | ⌊(T − 2000) / 2⌋ | T − 2000 毫秒 | 收紧 |
| 10 秒 ≤ T < 15 秒 | ⌊(T − 1500) / 2⌋ | T − 1500 毫秒 | 降级余量很窄 |
| T < 10 秒 | — | — | 启用前置检查拒绝并提示客户端超时过短 |

单次上游超时任何情况下不超过 15000 毫秒。本地处理开销（读盘、base64、解析）按 1000 毫秒预留。

### 错误码与状态栏文案

| 场景 | 本地响应 | 状态栏 |
| --- | --- | --- |
| 主链路成功 | `200` | `术语库增强` |
| 降级成功 | `200` | `直连降级（无热词）` |
| 主链路与降级都失败 | `502 {"error":"upstream_failed","code":"<上游状态码>"}` | `错误：上游转写失败（<上游状态码>）` |
| 预算耗尽 | `504 {"error":"upstream_timeout"}` | `错误：上游超时` |
| 密钥缺失 | `500 {"error":"missing_api_key"}` | `错误：未配置百炼密钥` |
| Bearer 不匹配 | `401 {"error":"unauthorized"}` | 不改状态栏，只记日志 |
| 带 Origin | `403 {"error":"forbidden_origin"}` | 不改状态栏，只记日志 |
| 请求体超限 | `413 {"error":"payload_too_large"}` | `错误：录音过长` |
| 格式不支持 | `415 {"error":"unsupported_media_type"}` | `错误：不支持的音频格式` |
| 并发队列满 | `503 {"error":"busy"}` | `错误：本地服务繁忙` |
| 术语库损坏 | `200`（不带 `vocabulary`） | `错误：术语库文件损坏` |
| 端口被占用（启用时） | — | `错误：端口 23901 被占用` |

Alma 的 `n_i` 把非 2xx 摘要拼成 `HTTP <状态码> <摘要>`，`transcribeSpeech` 再统一变成 502。本地服务的状态码只影响 Alma 控制台里那句摘要和插件自己的日志，语音输入最终都会报错。真正危险的是本地服务返回 200 却给不出字符串 `text`，Alma 会静默当成空转写。

## 状态栏与通知

状态栏项 id 是 `voice-glossary-status`，右对齐，`priority` 取 10，`command` 指向打开面板的命令。`item.text` 只显示四种固定文本之一，完整原因放 `item.tooltip`（状态、原因摘要、日志文件路径、当前上游是百炼还是测试桩）。

| 文本 | 显示条件 |
| --- | --- |
| `未启用` | `featureEnabled` 为 false |
| `术语库增强` | 已启用，最近一次转写走主链路成功 |
| `直连降级（无热词）` | 已启用，最近一次转写靠降级成功 |
| `错误：<原因>` | 最近一次转写整体失败、术语库损坏、启用前置检查失败、端口被占用、密钥缺失 |

四态互斥，优先级是错误高于降级、降级高于增强、增强高于未启用。降级态不附原因，原因只写日志与 tooltip。清除规则有三条：下一次转写成功且术语库正常时回到增强或降级态；术语库损坏要等下一次读盘成功才清除；启用前置检查失败在重新启用成功后清除。

PRD 的 MVP 范围第 6 条与本节规则一致：降级成功只显示 `直连降级（无热词）`，原因写进元数据日志与状态栏 tooltip；整体失败、术语库损坏、启用前置检查失败时才显示 `错误：<原因>`。验收标准 4 断言的正是这条规则。

通知用 `context.ui.showNotification`，只在启用成功、启用失败、停用成功、导入导出结果、首次发现术语库损坏时弹。转写过程中的降级与失败只改状态栏和日志，不弹通知。

## 术语库存储与并发

术语库是 `~/.config/alma/voice-glossary/glossary.json`，结构如下。

```json
{
  "version": 1,
  "entries": [
    { "term": "Magpie", "weight": 4, "superHot": false, "enabled": true },
    { "term": "祺元", "weight": 4, "superHot": true, "enabled": true }
  ]
}
```

词条只含 PRD 定义的四个字段。读盘时保留词条上的未知字段并在写回时原样带回，外部编辑器加的备注不会被插件抹掉。`version` 不是 1 时按损坏处理。

读盘在每次转写请求前同步执行一次（`readFileSync`），不缓存。文件不存在视为空词库，不报错。单个词条违规时跳过该词条并计入跳过数量，不让整份词库失效。

写盘走「读最新 → 校验合并 → 写临时文件 → 原子改名」。临时文件名是 `glossary.json.tmp-<pid>-<随机串>`，写完 `fsync` 再 `fs.renameSync` 覆盖，Node 在 Windows 上用 `MOVEFILE_REPLACE_EXISTING` 语义。进程内所有写操作串行在一个 Promise 队列里，面板改动与导入共用。

外部编辑与面板写入的并发靠两处保证。写入前重新读盘并比较 `(mtimeMs, size)`，与上次读到的不同就以磁盘最新内容为基重新合并。合并只套用本次操作（新增、删除、改权重、改开关），其余词条保留外部改动。

术语库损坏（JSON 解析失败、结构不符、`version` 不为 1）时，插件把原文件复制成 `glossary.corrupt-<YYYYMMDDTHHMMSSZ>.json`，同一份内容只备份一次（按 `mtimeMs` 与 `size` 记在进程内）。损坏期间本次请求不带 `vocabulary`，状态栏显示 `错误：术语库文件损坏`，面板拒绝写盘直到文件修复。

导入支持两种文件：结构同导出的 JSON，以及每行一个词的纯文本（权重 4、启用、超级热词关）。导入语义是追加合并：与现有词条按术语去首尾空白后 ASCII 大小写不敏感判重，重复项保留先出现的一条并计入去重数量，不覆盖现有词条。导入文件解析失败时整次导入被拒绝，现有词库不被改写。

导出把当前词库写成 `~/.config/alma/voice-glossary/exports/glossary-<YYYYMMDDTHHMMSSZ>.json`，用通知给出完整路径。插件没有文件选择框 API，导入路径由面板输入框给出。

面板一次最多接收 500 条词条和总数，超出部分提示用外部编辑器改文件。面板用术语原文做键，判重规则已经保证唯一，不用数组下标，外部编辑后不会错位。

## 启用、停用与生命周期

### 启用

启用命令按固定顺序执行，任何一步失败都回滚到原设置。

1. 读插件私有设置里的 `featureEnabled`、快照与本地 token。`featureEnabled` 已为 true 时走重新对齐分支，不重存快照。
2. 读密钥：环境变量 `DASHSCOPE_API_KEY` 优先，其次 `GET /api/settings` 里的 `speechProviders.dashscope.apiKey`。两处都没有时拒绝启用，状态栏显示 `错误：未配置百炼密钥`。
3. 生成或复用本地 token（`crypto.randomBytes(32).toString("hex")`）。
4. 绑定 `127.0.0.1:23901`。`EADDRINUSE` 时失败并通知端口冲突，全局设置保持不变。
5. 上游连通校验：用内置的一段 1 秒、16 kHz、单声道静音 WAV 调主链路一次。判据只看连通与鉴权，不看文本：`2xx` 通过；`401` 与 `403` 判为密钥无效；网络错误、超时、`5xx` 判为上游不可用；其他 `4xx` 视为连通通过。
6. 保存快照（仅当 `featureEnabled` 由 false 变 true）：`GET /api/settings` 取 `whisper` 子树与 `speechProviders['openai-compatible']` 原对象，写进插件私有设置。
7. `PUT /api/settings` 写 `whisper.provider = "openai-compatible"`、`speechProviders['openai-compatible'].baseUrl = "http://127.0.0.1:23901"`、`.apiKey` 写本地 token。插件不改 `whisper.sttModel`，快照与恢复都不碰它。
8. 回读 `GET /api/settings` 确认三项写入生效，不一致按失败处理。
9. 写 `featureEnabled = true`，状态栏显示 `术语库增强`，通知成功。

回滚动作是固定的一套：已写设置就先 `PUT` 恢复快照，已绑端口就释放端口，`featureEnabled` 保持 false，状态栏显示 `错误：<原因>`，通知给出原因。快照只在 `featureEnabled` 由 false 变 true 时保存，重复启用不会把插件自己写的值存成快照。

### 停用

停用命令先读当前全局设置。`whisper.provider` 仍指向本插件端口时 `PUT` 恢复快照：`whisper` 子树整体写回，`baseUrl` 与 `apiKey` 恢复为启用前的值，原对象不存在时写 `null`。用户启用后手动改成别的通道时插件不覆盖用户的选择，只关本地服务。之后释放端口、写 `featureEnabled = false`、清空快照，状态栏显示 `未启用` 并通知。

### activate

`activate` 幂等，进程内已激活时直接返回。启动时按下列顺序走，读设置与绑端口排在最前面，缩短窗口期。

1. 读插件私有设置。
2. `GET /api/settings`。读不到时不监听端口，状态栏显示 `错误：读不到 Alma 设置`。
3. 判定脏指向：`whisper.provider` 是 `openai-compatible` 且 `baseUrl` 指向本插件端口。
4. `featureEnabled` 为 true 时先绑定端口，失败且存在脏指向时恢复快照、把 `featureEnabled` 置 false、状态栏显示 `错误：端口 23901 被占用`；随后自检 `GET /healthz`（不调上游，启动不花钱）；再 `PUT` 对齐 `whisper.provider` 与 `baseUrl`、`apiKey`，本地 token 缺失时重新生成；最后状态栏显示 `术语库增强`。
5. `featureEnabled` 为 false 时不监听端口，存在脏指向就立即 `PUT` 恢复快照，状态栏显示 `未启用`。
6. 注册面板、命令与状态栏。

### dispose

`dispose` 在 4000 毫秒内完成，小于 Alma 的 5000 毫秒等待上限，顺序是先恢复设置再关端口。

1. 标记正在停用，在途请求继续写完响应，不再接受新连接。
2. 当前全局设置仍指向本插件写入的值时 `PUT` 恢复快照，超时 1500 毫秒，失败记日志后继续。
3. `server.close()` 停止接收，`closeIdleConnections()` 放掉空闲连接。
4. 等在途请求最多 2000 毫秒，超时 `closeAllConnections()`。
5. 释放面板、命令与状态栏。

先恢复设置再关端口，是因为恢复设置才是让语音重新可用的关键路径；反过来会在恢复完成前把请求打到已关闭的端口上。`dispose` 不改 `featureEnabled`：插件刷新路径下 `activate` 会重新对齐，用户停用插件路径下设置被恢复成快照。

### 启动竞态

Alma 启动时 `loadPlugins().then(() => activateEnabledPlugins())` 是一条不 await 的后台链，紧接着就 `server.listen`，所以 HTTP 服务开始接受转写请求时本插件可能还没激活完。这段窗口里语音会报 502，插件消不掉，只能靠把读设置与绑端口放在 `activate` 最前面把窗口压到最小。

`activateEnabledPlugins` 是串行 `for…await`，排在前面的插件 `activate` 卡住时本插件永远不会被激活，脏指向会一直留着。用户在 Alma 语音设置里把识别通道切回 `dashscope` 是唯一的手动恢复路径，插件把这条路径写进面板与通知文案。

## 插件清单与权限

```json
{
  "id": "voice-glossary",
  "name": "Alma 语音术语库",
  "version": "0.1.0",
  "description": "让 Alma 语音输入按本地术语库正确转写中文专有名词",
  "author": "A11en4z",
  "main": "main.ts",
  "engines": { "alma": ">=0.4.3077" },
  "type": "ui",
  "permissions": ["notifications", "settings:write"],
  "activationEvents": ["onStartup"],
  "contributes": {
    "commands": [
      { "id": "enable", "title": "启用语音术语库增强" },
      { "id": "disable", "title": "停用语音术语库增强" },
      { "id": "openPanel", "title": "打开语音术语库面板" },
      { "id": "import", "title": "导入语音术语库" },
      { "id": "export", "title": "导出语音术语库" }
    ]
  }
}
```

`notifications` 是必需的：`context.ui.showNotification` 在缺权限时只 `logger.warn`，启用失败与端口冲突的通知会静默消失。`settings:write` 是必需的：`featureEnabled`、快照与本地 token 走 `context.settings.update`，那是插件私有设置，改不到全局 `whisper.provider`。

其余权限不声明。插件用 `node:http` 监听回环、用 `node:fs` 读写术语库、用 `fetch` 调百炼与 Alma 自身接口，源码里没有 `network:localhost` 权限位，这些行为也没有运行时闸门。`tools:register` 只有注册 AI 工具才需要，本插件不注册工具。清单不声明 `contributes.configuration`，避免本地 token 与快照出现在设置界面。实现时若 `context.settings.update` 不接受未声明的键，整体改用 `context.storage.local`，同时从清单里去掉 `settings:write`。

`activationEvents` 运行时不被读取，写上只为表达意图。

## 密钥、日志与测试接缝

### 密钥

百炼密钥只存在于内存与请求头。读取优先级是环境变量 `DASHSCOPE_API_KEY`，其次 `speechProviders.dashscope.apiKey`。密钥不写进术语库、日志、错误响应、面板消息与源码。本地 token 是回环防护凭据，单独存放，不与百炼密钥混用。

错误摘要在写日志和返回响应之前统一过一遍脱敏：把 `sk-[A-Za-z0-9_-]{8,}` 与 `Bearer\s+\S+` 替换成 `<redacted>`，再截断到 200 字符。这道过滤是验收标准 9 的兜底防线，上游 401 的响应体有可能回显密钥片段。

### 日志

日志写 `~/.config/alma/voice-glossary/logs/voice-glossary.log`，一行一个 JSON 对象，单文件超过 5MB 时重命名为 `voice-glossary.log.1`。

| 字段 | 含义 |
| --- | --- |
| `ts` | 请求开始时间（ISO 8601） |
| `audioMs` | 音频时长，来自 WAV 头；解析失败为 `null` |
| `model` | 实际使用的模型 |
| `tier` | `enhanced`、`fallback` 或 `none` |
| `hotwords` | 本次注入的热词数量 |
| `superHotwords` | 其中权重 50 的数量 |
| `localMs` | 本地总耗时 |
| `upstreamMs` | 上游耗时，含降级则累加 |
| `inputTokens`、`outputTokens` | 上游返回 `usage` 时记录，否则为 `null` |
| `degraded` | 是否降级 |
| `errorCode` | 失败时的上游状态码或本地错误码 |
| `errorSummary` | 脱敏后的摘要，截断 200 字符 |
| `upstream` | `dashscope` 或 `stub` |

日志不记音频字节、转写文本、词条内容、请求头与上游完整响应体。token 字段是否可用取决于上游是否返回 `usage`，字段名由实测 3 定案。

### 仅测试用的上游地址覆盖

环境变量 `ALMA_VOICE_GLOSSARY_UPSTREAM` 存在时，主链路与降级链路都改用它作为端点；未设置时固定用百炼北京端点。这个接缝只读环境变量，不进清单配置、不进插件设置、不进面板，生产路径没有界面能改它。值必须匹配 `^http://(127\.0\.0\.1|localhost):\d+$`，只允许回环桩；不匹配时忽略该变量并 `logger.warn`。Alma 自己就用 `ALMA_TEST_PLUGIN_REGISTRY_URL` 做同类的事。

覆盖生效时状态栏 tooltip 追加「（测试上游）」，日志的 `upstream` 记 `stub`，四态文本不变。

桩服务按请求体的 `model` 字段区分两条链路。验收标准 4 的桩对 `qwen-audio-3.1-asr-flash` 返回 500、对 `qwen3-asr-flash` 返回 200 与一段文本，改成 401 时两条链路都返回 401。验收标准 10 的桩把收到的 `parameters.vocabulary` 原样落盘供检查。验收标准 9 在同一个桩下把 `DASHSCOPE_API_KEY` 覆盖成哨兵字符串，分别跑一次桩 200 与一次桩 401，然后在术语库文件、日志文件、插件 logger 输出与服务端控制台日志里检索哨兵；环境变量要在 Alma 启动前设好，插件与 Alma 同进程读同一份 `process.env`。

## 常量与约定

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `PORT` | 23901 | 固定端口 |
| `HOST` | `127.0.0.1` | 只绑回环 |
| `ALMA_PORT` | `process.env.ALMA_PORT ?? 23001` | Alma 自身接口端口 |
| `MAX_BODY_BYTES` | 25 × 1024 × 1024 | 与 Alma 原始体上限一致 |
| `MAX_CONCURRENT` | 2 | 在途上游请求上限 |
| `MAX_QUEUE` | 4 | 等待队列上限 |
| `UPSTREAM_TIMEOUT_MS` | 9000（待实测回填） | 单次上游超时，上限 15000 |
| `TOTAL_BUDGET_MS` | 15000（待实测回填） | 整请求预算 |
| `MIN_FALLBACK_BUDGET_MS` | 3000 | 剩余预算低于它不降级 |
| `SETTINGS_TIMEOUT_MS` | 1500 | `GET` 与 `PUT /api/settings` 超时 |
| `DISPOSE_BUDGET_MS` | 4000 | 小于 Alma 的 5000 毫秒上限 |
| `DISPOSE_INFLIGHT_MS` | 2000 | 在途请求最长等待 |
| `MAX_HOTWORDS` | 2000 | 单次请求热词上限 |
| `MAX_SUPER_HOTWORDS` | 50 | 超级热词上限 |
| `SUPER_WEIGHT` | 50 | 超级热词权重 |
| `TERM_MAX_CHARS` | 15 | 词条字符上限 |
| `TERM_MAX_ASCII_SEGMENTS` | 7 | 纯 ASCII 词条片段上限 |
| `LOG_MAX_BYTES` | 5 × 1024 × 1024 | 日志轮转阈值 |
| `PANEL_MAX_ENTRIES` | 500 | 面板单次推送上限 |
| `GLOSSARY_DIR` | `~/.config/alma/voice-glossary` | 数据目录 |
| `UPSTREAM_URL` | 百炼北京端点 | 默认上游 |
| `UPSTREAM_TEST_ENV` | `ALMA_VOICE_GLOSSARY_UPSTREAM` | 仅测试用的覆盖 |
| `MODEL_PRIMARY` | `qwen-audio-3.1-asr-flash` | 主链路模型 |
| `MODEL_FALLBACK` | `qwen3-asr-flash` | 降级模型 |

## 验证与实测计划

三条实测都在技术设计阶段完成，不写实现代码也能跑。实测 1 与实测 2 是本机操作，不产生费用。实测 3 调付费百炼接口，是否执行由老板决定；执行之前，文档里的成本、阈值与 `usage` 字段一律保持「待实测」。

### 实测 1：编译后的内建模块与端口释放

目的：确认 Alma 用 `bun build --target node --format esm` 编译插件后，`node:http`、`node:fs`、`node:crypto`、`node:path` 在 `await import` 下可用，`dispose` 能在 5 秒内释放端口。

步骤：写一个最小插件，监听 23901 并返回固定 JSON，`dispose` 关闭服务；`POST /api/plugins/refresh` 加载；`curl /healthz` 确认响应；用带 keep-alive 的连接请求一次后停用插件，立刻 `curl` 确认端口已释放。

判据：全部通过则保持当前设计。`node:http` 不可用时改用 `Bun.serve`。端口 5 秒内不释放时，`dispose` 改成先 `closeAllConnections()` 再 `close()`。

回填位置：「监听与端点」与「并发、超时与关闭」。

### 实测 2：客户端时序与请求形态

目的：确认 `PUT /api/settings` 之后客户端生效延迟、客户端是否要求 `openai-compatible.apiKey` 非空、客户端转写超时、Alma 的 `openai-compatible` 请求是否带 `Origin`、桌面客户端实际发来的音频格式、正常退出 Alma 是否调用 `dispose`。

步骤：把 `ALMA_VOICE_GLOSSARY_UPSTREAM` 指向本地桩并启用；`PUT` 设置后分别在 0、200、500、1000 毫秒发起一次语音输入，记录首次命中桩的时间；把 `speechProviders['openai-compatible'].apiKey` 置空后再发一次语音输入；桩打印收到的全部请求头与 multipart 头部并把音频落盘；开启增强后正常退出 Alma 再重启，读 `GET /api/settings` 的 `whisper.provider`；让桩挂起 120 秒，观察客户端何时放弃。

判据与回填：生效延迟超过 1 秒时，启用流程在回读确认后加固定等待并提示「稍等一秒再说话」，回填「启用」。客户端要求 `apiKey` 非空时保持当前写 `apiKey` 的设计。请求带 `Origin` 时，把 Origin 拒绝改成白名单（只放行 Alma 自己的来源），回填「安全边界」。采样率不是 16 kHz 时补重采样步骤，回填「音频格式与采样率」。正常退出会调 `dispose` 时，验收标准 7 的口径需要改写，回填 PRD。客户端超时量出来后回填「超时预算」。

### 实测 3：上游真实响应与成本

目的：拿到 `qwen-audio-3.1-asr-flash` 加 `parameters.vocabulary` 的完整响应结构、`usage` 字段、10 秒口述在 50/200/500 热词下的 token 与延迟、单次成本，以及 `language_hints` 缺失时中文热词是否生效。

步骤：用固定测试音频 T1，分别在 0、50、200、500 个热词下各调 3 次，脱敏后留存完整请求与响应；再跑一次不带 `language_hints` 的 200 热词请求；再用故意超长的词条触发一次 400。

判据与回填：`usage` 存在时定案日志字段名与取值，不存在时 token 字段固定为 `null`、成本改用时长估算，回填「日志」与 PRD 的 Budget。热词规模与延迟、成本的关系回填 PRD 的切换阈值。`language_hints` 缺失导致热词失效时，缺 `language` 时强制补 `["zh"]`，回填「主链路请求」。400 的摘要形态校准热词特征词，回填「降级切换条件」。base64 载荷接近上游上限时设定本地体积阈值，回填「音频格式与采样率」。

### 验收标准 1 的基线口径

验收标准 1 的「转写三次，目标写法命中数不超过 2 次」先在实测 3 里取基线：同一段 T1 在停用增强的 `qwen3-asr-flash` 直连下转写 3 次，记 5 个目标写法合计命中次数 T0。判据固定为合计口径：增强组 3 次转写里 5 个写法全部命中，停用后 3 次合计命中不超过 2 次。基线本身超过 2 次（云端输出有波动）时，判据改成「增强组合计命中数大于停用后合计命中数」，并把口径写回 PRD 的验收标准 1。

## 取舍记录

不用独立进程。插件内起服务让面板、状态栏与设置天然打通，不需要开机自启与额外的健康检查；代价是插件激活顺序与 Alma 进程耦合，启动窗口期与前序插件卡住的风险只能缓解、不能消除。

不用预编译词表。即时热词改动即生效，不占每账号 50 张词表的配额，云端不保存用户词表；代价是每次请求都要带全部热词，token 成本随词条数上升，由实测 3 量化。

WAV 只解析头、不重采样。解析头是为了拿到采样率与音频时长，不重采样是为了不引入 DSP 代码与重采样质量风险；代价是上游若拒绝非 16 kHz 的 WAV，就要补一个重采样步骤。

每次请求同步读盘、不缓存。术语库是唯一事实来源，外部编辑要即时生效，缓存会引入失效逻辑与竞态；代价是每次请求多一次磁盘读。

状态栏只给四态固定文本，原因进 tooltip 与日志。固定文本让验收可以直接断言；代价是用户要多看一眼 tooltip 才知道降级原因。

未启用时不监听端口。端口只在启用后存在，攻击面与资源占用都更小；代价是未启用时 `/healthz` 不可用，验收标准 7 只在启用后测。

不写 `whisper.sttModel`。少写一个键就少一处恢复面，Alma 缺省发的 `whisper-1` 本地服务不解释；代价是设置界面里的模型名与实际使用的模型不一致。

不实现 Alma `qUa` 的 OSS 上传重试。音频只发往百炼识别接口，不发往第三方对象存储；代价是超长音频在 400 时不会像 Alma 那样自动换 URL 重试。

## 待实测确认的假设

1. 编译后的插件能加载 `node:http` 等内建模块，`dispose` 能在 5 秒内释放端口（实测 1）。
2. Alma 的 `openai-compatible` 请求不带 `Origin` 头（实测 2）。
3. 桌面客户端发来的音频是 16 kHz、单声道、16 bit 的 WAV（实测 2，沿用上一轮静态结论）。
4. 客户端在 `PUT /api/settings` 之后的生效延迟，以及是否要求 `apiKey` 非空（实测 2）。
5. 客户端单次转写的超时值（实测 2）。
6. 正常退出 Alma 不调用插件 `dispose`（实测 2）。
7. 上游返回 `usage` 字段及其字段名（实测 3）。
8. `language_hints` 缺失时中文热词是否生效（实测 3）。
9. 热词规模对 token、延迟与成本的影响，以及切换阈值（实测 3）。
10. 上游对 base64 音频载荷的体积上限（实测 3）。
11. 上游 400 的摘要形态是否包含热词特征词（实测 3）。

## Handoff Context

- App: Alma 语音术语库（插件 id `voice-glossary`）
- User level: Developer
- Platform: Windows，Alma 桌面版 0.4.3077
- Budget: 现有百炼账号按量付费；单次口述成本上限待实测 3 回填
- Timeline: 未指定
- Mode: Guided
- Constraints: 不修改 Alma 服务端源码；不用 OpenAI/GPT/Codex；术语库存本地；密钥不写入术语库文件、日志、错误响应与源码；本地服务只绑 127.0.0.1:23901；实现交给 herdr 里的编码 agent
- Decisions: 插件内本地转写服务；主链路 `qwen-audio-3.1-asr-flash` 加即时热词；降级 `qwen3-asr-flash` 直连一次；端口固定 23901；WAV 只解析头不重采样；每次请求同步读盘；未启用时不监听端口；测试用上游覆盖只认环境变量；状态栏四态固定文本
- Source files: `docs/PRD-AlmaVoiceGlossary-MVP.md`；`docs/research-AlmaVoiceGlossary.md`；`D:\Alma\alma-server\lib\server.mjs`；`D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`
- Open questions: 见「待实测确认的假设」
- Next stage: `vibe-agents` 生成实现指令；顺序是先实测 2、再实测 1、最后由老板决定是否执行实测 3

---

```json
{
  "schemaVersion": 1,
  "documentType": "techdesign",
  "appName": "Alma 语音术语库",
  "stack": {
    "frontend": "插件面板 HTML（Alma createPanel，无框架）",
    "backend": "Alma 插件（TypeScript，Alma 内置 Bun 编译到 node 目标）加 node:http 本地转写服务",
    "database": "本机 JSON 文件（术语库与日志）",
    "deployment": "本机 Alma 插件目录 ~/.config/alma/plugins/voice-glossary"
  },
  "commands": {
    "setup": "",
    "dev": "curl -fsS -X POST http://127.0.0.1:23001/api/plugins/refresh",
    "test": "",
    "typecheck": "",
    "lint": "",
    "build": ""
  },
  "aiScope": "none"
}
```
