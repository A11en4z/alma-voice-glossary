# Alma 语音术语库 MVP 技术设计

## 设计依据与边界

本文档把 `docs/PRD-AlmaVoiceGlossary-MVP.md` 的需求落成可实现的结构。实现由编码 agent 完成，本文档只给组件边界、接口约定、时序与常量，不写实现代码。

本文档引用的 Alma 源码事实出自 `D:\Alma\alma-server\lib\server.mjs`（Alma 0.4.3077）：`transcribeSpeech`（转写入口与 400/502 出口）、`n_i`（`openai-compatible` 客户端）、`Dqa`（`baseUrl` 拼接）、`t_i`（非 2xx 摘要）、`mki`/`qUa`/`hki`（dashscope 两条分支的请求构造与文本提取）、`updateSettings`（`PUT /api/settings` 的递归深合并）、`activatePlugin`/`deactivatePlugin`/`awaitPluginDispose`/`refresh`（插件生命周期）、`compileTypeScript`（`bun build --target node --format esm`）。插件 API 形态出自 `D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`。运行时行为另由三份实测报告核实：`docs/spike1-bun-plugin.md`（编译产物与端口释放）、`docs/spike2-client-timing.md`（`openai-compatible` 请求形态与服务端超时）、`docs/spike3-upstream-cost.md`（上游响应结构、热词规模与成本）。未在这四处核实的行为一律标注「待桌面客户端实测」。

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
| 词条字段 | `glossary.ts`（扩展） | `heard` 与 `note` 的规范化与校验、导入导出带字段 | 不把 `heard` 放进 `vocabulary` |
| 文本纠正 | `heard-fix.ts`（新增） | 替换规则构建与一次扫描的精确替换 | 不做拼音近似、不记文本 |
| 候选存储 | `candidates.ts`（新增） | `candidates.json` 与 `glossary-dismissed.json` 的读写、合并、去重、忽略、上限，以及面板达标过滤与排序 | 不存转写原文 |
| 候选提取 | `suggest.ts`（新增） | 提示词、请求体、响应解析、单次校验、并发与超时 | 不决定触发时机、不写词库 |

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
| 候选 | `~/.config/alma/voice-glossary/candidates.json`（只存 name、note、heard、计数与时间） | 插件 |
| 已忽略名单 | `~/.config/alma/voice-glossary/glossary-dismissed.json` | 用户与插件 |
| `suggestEnabled`、`heardFixEnabled` | Alma 插件私有设置（`context.settings`） | 插件 |

术语库与日志放在插件目录之外，插件升级不会覆盖词条，用户可以直接用外部编辑器改文件。

## 目录与路径

插件目录是 `~/.config/alma/plugins/voice-glossary/`。Alma 用内置 Bun 把 `main.ts` 编译到 `userData/plugin-cache` 再 `await import`，插件目录里任何 `.ts`/`.json` 文件变化都会让缓存失效，所以多文件拆分不需要额外构建步骤。实现不要用 `__filename` 与 `__dirname`，源码里出现这两个标识会让 Alma 生成包装文件。编译产物落在 `%APPDATA%\alma\plugin-cache\<16 位十六进制哈希>.mjs`，`node:*` 保持外部 import，源码变化会让缓存失效（实测 1）。

| 文件 | 内容 |
| --- | --- |
| `manifest.json` | 插件清单 |
| `main.ts` | 入口，导出 `activate` |
| `server.ts`、`upstream.ts`、`glossary.ts`、`settings-bridge.ts`、`state.ts`、`constants.ts` | 见组件边界 |
| `panel.html` | 面板页面，由 `createPanel` 的 `html` 载入 |

数据目录是 `~/.config/alma/voice-glossary/`，首次写入前用 `fs.mkdirSync(dir, { recursive: true })` 建好 `exports/` 与 `logs/`。

## 本地转写服务

### 监听与端点

服务用 `node:http` 的 `createServer` 监听 `127.0.0.1:23901`。端口写死，不做动态分配：全局设置里存着 `baseUrl`，端口漂移会让设置指向错误目标。实测 1 确认编译后的插件能加载 `node:http`、`node:fs`、`node:crypto`、`node:path`、`node:os`，`permissions` 为空数组时也能监听 `127.0.0.1:23901`；插件进程里没有 `Bun` 全局对象，`node:http` 是唯一可用路径。

| 端点 | 方法 | 用途 |
| --- | --- | --- |
| `/audio/transcriptions` | `POST` | 接收 Alma 的 multipart 转写请求 |
| `/healthz` | `GET` | 自检与验收，Alma 不调用 |

`/audio/transcriptions` 只接受 `multipart/form-data`，成功返回 `200` 与 `{"text": "...", "language": "zh"}`。`/healthz` 返回 `{"ok": true, "featureEnabled": true, "state": "enhanced", "glossary": "ok", "upstream": "dashscope"}`，字段只含状态，不含词条、密钥与本地 token。

`/healthz` 不校验 Bearer：它只绑回环、不返回敏感内容，验收时可以直接 `curl`。其余路径返回 `404`，`/audio/transcriptions` 收到非 `POST` 返回 `405`。

### 安全边界

服务在读请求体之前按顺序检查四件事，任何一项不过就返回非 2xx。

1. 请求带 `Origin` 头时返回 `403`。实测 2 确认 Alma 的 `openai-compatible` 请求不带 `Origin` 也不带 `Referer`，这条拒绝规则不会误伤 Alma 自己的请求，不需要改成白名单。Alma 的 `n_i` 只在 `apiKey` 非空时加 `Authorization` 头；`apiKey` 为空字符串时 Alma 仍会发出请求但不带 `Authorization`，所以启用流程必须写 `apiKey`，否则本地服务的 Bearer 校验会让语音直接报错。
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

multipart 解析器不引第三方依赖：取 `Content-Type` 里的 boundary，按 `--boundary` 切分，逐段解析头部，第一个 `name="file"` 的段作为音频并保留它的 `Content-Type` 与 `filename`，`model` 与 `language` 取文本段。缺 boundary、缺 `file` 段、`file` 段为空都返回 `400`。本地服务不解释 `model` 字段。实测 2 量到的请求形态是：字段顺序固定为 `file`、`model`、`language`；`file` 的 filename 恒为 `speech.wav`，它的 `Content-Type` 来自 `x-alma-audio-type` 请求头，缺省 `audio/wav`；`model` 在未设 `sttModel` 时是 `whisper-1`，设了 `sttModel` 就原样透传；`language` 总会发送，查询参数优先，缺省取 `whisper.language`，值为空串或 `auto` 时整个字段不发送；请求里没有 `Origin`、`Referer` 与任何 `x-alma-*` 头。

### 音频格式与采样率

Alma 的 `transcribeSpeech` 把 `x-alma-audio-type` 或 `content-type` 交给 `n_i`，缺省按 `audio/wav`，文件名写死 `speech.wav`。本地服务按 Alma `qUa` 的同一套判定识别格式：前 4 字节是 `RIFF` 且第 8–11 字节是 `WAVE` 记为 `wav`，mime 含 `mpeg` 或 `mp3` 记为 `mp3`，含 `ogg` 或 `opus` 记为 `opus`，其余返回 `415`。

WAV 头解析取 `fmt ` 块的 `audioFormat`、`channels`、`sampleRate`、`bitsPerSample` 与 `data` 块长度，音频时长按 `dataBytes / (sampleRate × channels × bitsPerSample / 8)` 计算并写进日志的 `audioMs`。解析失败不阻断请求：格式仍按 mime 判定，`audioMs` 记 `null`。

本地服务不做重采样。请求体里的音频字节原样 base64 发给上游，`sample_rate` 填 WAV 头里的真实采样率（字符串），mp3 与 opus 不带 `sample_rate`。Alma 自己的 `qUa` 会在 16 bit PCM 时重采样到 16 kHz 并固定写 `"16000"`；桌面客户端在 `spResample`/`spWAV` 之后才发请求（上一轮对 `Alma.exe` 的静态结论，实测 2 只覆盖服务端这一段），预期到达的已经是 16 kHz 单声道 16 bit。实测 2 确认服务端这一段不重采样：44.1 kHz 立体声的 176444 字节原样送达，长度与 SHA-256 都一致，本地服务按 WAV 头取真实采样率就够。桌面客户端真实录音路径仍待实测，客户端实际发来的不是 16 kHz、或上游拒绝其他采样率的 WAV 时，本地服务补一个「16 bit PCM 转 16 kHz 线性重采样并重新封装 WAV」的步骤，同时把 `sample_rate` 固定成 `"16000"`。实测 3 里 290446 字节的 WAV 编成 base64 后请求体是 378 KB 到 406 KB，全部被上游接受，体积上限没有测。

Alma 的 `qUa` 收到 400 时会把音频上传到 OSS 再用 URL 重试一次。本地服务不做这一步：音频只发往百炼识别接口，不发往第三方对象存储。

### 并发、超时与关闭

并发由一个计数信号量控制：在途上游请求最多 2 个，等待队列最多 4 个，队列满时新请求返回 `503 {"error": "busy"}`。排队等待计入总预算。

超时用 `AbortSignal.timeout` 控制单次上游请求，用整请求的截止时间控制总预算，数字见「超时预算」。实测 2 确认 Alma 服务端对 `openai-compatible` 请求套了响应头超时（`network.timeout`，默认 30000 毫秒）并重试 3 次（`network.retryAttempts`，间隔 250、500、1000 毫秒），全部挂起时约 121.8 秒后返回 502，401 与 403 不重试。由此有三条实现约束：本地服务必须在 30 秒内写出响应头，否则 Alma 断开重发会让上游调用重复、成本翻倍；本地服务要监听响应连接的 `close`，连接断开时立刻中止在途上游请求；总预算必须小于单次响应头超时，而不是小于未知的客户端超时。桌面客户端自己的转写超时仍未量到。

`server.keepAliveTimeout` 设 5000 毫秒，`headersTimeout` 设 10000 毫秒。关闭顺序固定：`server.close()` 停止接收新连接，`closeIdleConnections()` 放掉空闲连接，等待在途请求最多 2000 毫秒（调用方给了更小的预算时按预算收紧），最后 `closeAllConnections()`。这个顺序让在途请求有机会写完响应。实测 1 确认它成立：四个场景的 `dispose` 耗时分别是无连接 2 毫秒、空闲 keep-alive 2 毫秒、在途 1500 毫秒请求 1214 毫秒（响应完整写回 200）、在途 3000 毫秒请求 2009 毫秒（等满 2000 毫秒后强制断开，客户端收到 ECONNRESET）。端口释放分两层：`server.close()` 一调用，新连接约 30 毫秒后就被拒绝，与在途连接无关；在途连接继续写响应，直到写完或被 `closeAllConnections()` 强制断开。`closeIdleConnections()` 在 Node 24 上冗余但无害，`closeAllConnections()` 必须留在 2000 毫秒等待之后，提前调用会立刻打断在途请求。对照实验里只调 `server.close()` 时，在途连接让 `close` 回调一直不触发，`dispose` 时长没有上界，所以这个顺序不改。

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

`language_hints` 取 multipart 的 `language` 字段（本机为 `zh`），该字段缺失时省略；实测 3 确认缺 `language_hints` 时中文热词照常生效（200 热词不带该字段仍是 5 个写法全中，input tokens 与带该字段时相同），所以缺 `language` 时不必强制补 `zh`。`vocabulary` 的键是术语、值是整数权重；启用词条为零或术语库损坏时整字段省略。校验与截断规则按 PRD 的「词条校验规则」执行。这套请求体已被实测 3 原样接受（22 次 200）。实测 3 的规模数据是：input tokens 随热词数是 114（0 条）、315（50 条）、923（200 条）、2222（500 条）、2261（2000 条），500 条之后基本封顶；把 5 个目标词放到 2000 条末尾仍是 5 个写法全中，说明上游不是按插入顺序截断前 N 条，封顶机制本轮未确认。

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

降级请求不带任何热词字段。`language` 同样取 multipart 的 `language`，缺失时省略。这套请求体已被实测 3 原样接受。降级链路比增强贵：同一段 9 秒音频，降级 0.000288 美元，200 热词的增强调用 0.000115 美元，降级只在增强不可用时用。降级链路的 `enable_itn` 为 false，保留「十点」原写法，主链路默认做逆文本规范化输出「10点」，两条链路的输出格式不一致，用户能看出来。

### 响应文本提取

两条链路共用一个提取函数，顺序照 Alma 的 `hki`。

1. `output.choices[0].message.content` 是数组时拼接各段 `text`。
2. `output.text` 是字符串时取它。
3. `output.sentence` 是数组时拼接各段 `text`，是对象时取 `text`。
4. 三处都取不到时返回空字符串，按失败处理。

实测 3 核对了真实响应：主链路没有 `output.choices`，`output.sentence` 是对象（键为 `sentence_id`、`begin_time`、`end_time`、`text`、`channel_id`、`sentence_end`、`words`），`output.text` 是字符串且与 `output.sentence.text` 完全相同，所以提取顺序会先命中 `output.text`，对象分支是冗余但正确的兜底；降级链路的文本在 `output.choices[0].message.content[0].text`。

数组拼接照 Alma 的 `jG`：每段先 `trim()`，段间按两侧是否中日韩标点决定是否插空格。实现直接复刻该判定；复刻不了时退化为「逐段 trim 后直接相连」。实测 3 的 19 次主链路成功响应都是单句对象，数组形态没有实测到，多段拼接规则保留兼容。

返回给 Alma 的 `language` 要分链路：主链路取不到 `annotations`，固定回填请求里的 `language`；降级链路可以从 `output.choices[0].message.annotations[0].language` 取到 `zh`。两处都取不到时回填请求里的 `language`，再取不到就写 `zh`。Alma 的 `n_i` 用大小写不敏感的 `^[a-z]{2,3}([-_][a-z0-9]+)*$` 校验该字段，不合规会直接丢弃；实测 2 确认 Alma 会把 `zh-CN` 规范成 `zh`，非法值直接丢弃并回填请求里的 `language`，本地服务固定回 `zh` 即可。

### 降级切换条件

| 主链路结果 | 是否降级 | 说明 |
| --- | --- | --- |
| 2xx 且文本非空 | 否 | 成功，状态栏 `术语库增强` |
| 2xx 但文本为空 | 是 | 空文本等于没转写 |
| 网络错误、连接失败 | 是 | |
| 单次超时 | 是 | 剩余总预算不足 3000 毫秒时不降级 |
| HTTP 5xx | 是 | |
| HTTP 400 | 是 | 实测 3：热词型 400 的响应体只有 `code` 与 `message` 两个 `CLIENT_ERROR`，没有任何热词特征词，按摘要判定会漏判 |
| HTTP 401、403 | 否 | 同一把密钥，降级也会失败 |
| HTTP 429 | 否 | 限流，降级会加重限流 |
| 其他 4xx | 否 | |
| 降级也失败 | — | 返回非 2xx，不返回空文本 |

主链路 400 一律降级一次。按摘要里的热词特征词判定是已否决的方案：实测 3 把 `vocabulary` 传成数组触发的 400，响应体全文只有 `request_id`、`code` 与 `message`，`code` 与 `message` 都是 `CLIENT_ERROR`，摘要里没有 `vocabulary`、`hotword`、`hot word`、`热词` 里的任何一个词，特征词表会漏判，用户直接拿到失败。代价是音频本身有问题时多一次降级调用（约 0.0003 美元），降级也失败时仍返回非 2xx，行为不变。

### 超时预算

PRD 约束给的是「单请求上游超时 15 秒、总预算小于客户端转写超时」。实测 2 量到的硬边界是 Alma 服务端的 30 秒响应头超时，总预算必须小于它；桌面客户端转写超时 T 仍未量到，下表按 T 决定取值，量到之前用默认档。实测 3 里主链路 19 次成功调用的耗时是 432 到 1599 毫秒（中位 748 毫秒），9000 毫秒的单次超时余量充足，热词规模不需要单独调超时。

| 客户端转写超时 T（服务端硬上限 30 秒） | 单次上游超时 | 总预算 | 处理 |
| --- | --- | --- | --- |
| T ≥ 20 秒 | 9000 毫秒 | 15000 毫秒 | 默认档 |
| 15 秒 ≤ T < 20 秒 | ⌊(T − 2000) / 2⌋ | T − 2000 毫秒 | 收紧 |
| 10 秒 ≤ T < 15 秒 | ⌊(T − 1500) / 2⌋ | T − 1500 毫秒 | 降级余量很窄 |
| T < 10 秒 | — | — | 启用前置检查拒绝并提示客户端超时过短 |

单次上游超时任何情况下不超过 15000 毫秒，总预算任何情况下不超过 Alma 服务端的 30 秒响应头超时。本地处理开销（读盘、base64、解析）按 1000 毫秒预留。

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

Alma 的 `n_i` 把非 2xx 摘要拼成 `HTTP <状态码> <摘要>`，`transcribeSpeech` 再统一变成 502。实测 2 量到的摘要形如 `OpenAI Compatible: HTTP 401 unauthorized`，摘要取响应体里的 `error`、`message`、`detail` 之一，截断到 300 字符；`baseUrl` 不可达时 Alma 在 1778 毫秒后返回 502 与 `fetch failed`。本地服务的状态码只影响 Alma 控制台里那句摘要和插件自己的日志，语音输入最终都会报错。真正危险的是本地服务返回 200 却给不出字符串 `text`，Alma 会静默当成空转写，实测 2 已复现。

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

词条含 PRD 定义的术语、权重、超级热词开关与启用状态，v2 增量再加可选的 `heard` 与 `note`。读盘时保留词条上的未知字段并在写回时原样带回，外部编辑器加的备注不会被插件抹掉。`version` 不是 1 时按损坏处理；旧文件没有 `heard` 与 `note` 时按空数组与空串处理。

读盘在每次转写请求前同步执行一次（`readFileSync`），不缓存。文件不存在视为空词库，不报错。单个词条违规时跳过该词条并计入跳过数量，不让整份词库失效。实测 3 确认上游只校验 `vocabulary` 的类型，不校验词条长度、权重范围与词条数量：18 个字符的超长词条、权重 100 与权重 0、2001 个词条都被上游返回 200，所以本地词条校验是唯一防线，不能省。

写盘走「读最新 → 校验合并 → 写临时文件 → 原子改名」。临时文件名是 `glossary.json.tmp-<pid>-<随机串>`，写完 `fsync` 再 `fs.renameSync` 覆盖，Node 在 Windows 上用 `MOVEFILE_REPLACE_EXISTING` 语义。进程内所有写操作串行在一个 Promise 队列里，面板改动与导入共用。

外部编辑与面板写入的并发靠两处保证。每次写盘前都重新读盘，把磁盘上的原始数组按读盘口径分成三类槽位（合法词条、解析不了或违规的原始条目、与前面合法词条重名的原始条目），再把本次操作的结果按术语套回这些槽位：文件顺序不变，合法词条上的未知字段保留，外部编辑器写入的违规条目原样保留不删，重名条目跟着它对应的术语一起留或删，新增词条追加在末尾。本次操作没改动任何词条时不写盘。删除合法词条时如果文件里还留着同名的违规条目，面板反馈会如实写「另有 N 条同名条目因违规被读盘跳过，原样留在文件里」。

术语库损坏（JSON 解析失败、结构不符、`version` 不为 1）时，插件把原文件复制成 `glossary.corrupt-<YYYYMMDDTHHMMSSZ>.json`，同一份内容只备份一次（按 `mtimeMs` 与 `size` 记在进程内）。损坏期间本次请求不带 `vocabulary`，状态栏显示 `错误：术语库文件损坏`，面板拒绝写盘直到文件修复。

导入支持两种文件：结构同导出的 JSON，以及每行一个词的纯文本（权重 4、启用、超级热词关）。导入语义是追加合并：与现有词条按术语去首尾空白后 ASCII 大小写不敏感判重，重复项保留先出现的一条并计入去重数量，不覆盖现有词条。导入文件解析失败时整次导入被拒绝，现有词库不被改写。

导出把当前词库写成 `~/.config/alma/voice-glossary/exports/glossary-<YYYYMMDDTHHMMSSZ>.json`，用通知给出完整路径。插件没有文件选择框 API，导入路径由面板输入框给出。

面板一次最多接收 500 条词条和总数，超出部分提示用外部编辑器改文件。面板用术语原文做键，判重规则已经保证唯一，不用数组下标，外部编辑后不会错位。

## 启用、停用与生命周期

### 启用

启用命令按固定顺序执行，任何一步失败都回滚到原设置。

1. 读插件私有设置里的 `featureEnabled`、快照与本地 token。`featureEnabled` 已为 true 时走重新对齐分支：不重存快照，快照缺失时按当前全局设置补抓一次，已有快照不覆盖；当前全局设置已经指向本插件时只记一条 warn，不把插件自己写的值存成快照。
2. 读密钥：环境变量 `DASHSCOPE_API_KEY` 优先，其次 `GET /api/settings` 里的 `speechProviders.dashscope.apiKey`。两处都没有时拒绝启用，状态栏显示 `错误：未配置百炼密钥`。
3. 生成或复用本地 token（`crypto.randomBytes(32).toString("hex")`）。
4. 绑定 `127.0.0.1:23901`。`EADDRINUSE` 时失败并通知端口冲突：首次启用时全局设置保持不变，原本就启用着时按回滚动作处理。
5. 上游连通校验：用内置的一段 1 秒、16 kHz、单声道静音 WAV 调主链路一次。判据只看连通与鉴权，不看文本：`2xx` 通过；`401` 与 `403` 判为密钥无效；网络错误、超时、`5xx` 判为上游不可用；其他 `4xx` 视为连通通过。上游对这段静音 WAV 返回 400 `ASR_RESPONSE_HAVE_NO_WORDS`，按「其他 `4xx` 视为连通通过」判为通过，启用成功，元数据日志的 `enableCheck` 行照实记 `errorCode: 400`。
6. 保存快照（仅当 `featureEnabled` 由 false 变 true，且当前全局设置尚未指向本插件）：`GET /api/settings` 取 `whisper` 子树与 `speechProviders['openai-compatible']` 原对象，写进插件私有设置。全局设置仍指向本插件说明上一次停用或激活的恢复没有成功，读到的是插件自己写的值：已有快照时保留旧快照并记一条 warn，没有快照时同样不抓这份值。
7. `PUT /api/settings` 写 `whisper.provider = "openai-compatible"`、`speechProviders['openai-compatible'].baseUrl = "http://127.0.0.1:23901"`、`.apiKey` 写本地 token。插件不改 `whisper.sttModel`，快照与恢复都不碰它；实测 2 确认用户在设置界面填了 `sttModel` 时 Alma 会原样透传，本地服务不解释它。
8. 回读 `GET /api/settings` 确认三项写入生效，不一致按失败处理。
9. 写 `featureEnabled = true`，状态栏显示 `术语库增强`，通知成功。

回滚优先 `PUT` 恢复快照，状态栏一律显示 `错误：<原因>`，通知文案随结局分四种。恢复成功时释放端口、写 `featureEnabled = false`，通知写「已把 Alma 语音设置恢复为启用前的原值」。原本就启用着、恢复又失败时不关本地服务，`featureEnabled` 保持原值，通知写「本地服务继续运行，全局设置仍指向本插件，语音转写可能失败；可执行停用命令恢复原设置，或在 Alma 语音设置里把识别通道切回 dashscope」。端口被占用导致本地服务根本没起来、恢复又失败时，通知写「本地服务未在监听，语音转写会失败；若全局设置仍指向本插件，可执行停用命令恢复原设置，或在 Alma 语音设置里把识别通道切回 dashscope」。首次启用时恢复失败只关本地服务、写 `featureEnabled = false`，通知写「语音识别保持原通道」。快照只在 `featureEnabled` 由 false 变 true、且当前全局设置尚未指向本插件时保存，重复启用不会把插件自己写的值存成快照。

### 停用

停用命令先读当前全局设置。`whisper.provider` 仍指向本插件端口时 `PUT` 恢复快照：`whisper` 子树整体写回，`baseUrl` 与 `apiKey` 恢复为启用前的值，原对象不存在时写 `null`。用户启用后手动改成别的通道时插件不覆盖用户的选择，只关本地服务。之后释放端口、写 `featureEnabled = false`、清空快照，状态栏显示 `未启用` 并通知。快照只在全局设置已经恢复、或本来就没指向本插件时清空；恢复失败时保留快照，下次停用或激活还能再试。快照缺失而全局设置仍指向本插件时，停用命令无从恢复原值，只能如实告警「缺少设置快照」并提示在 Alma 语音设置里把识别通道切回 dashscope。实测 2 确认 `PUT /api/settings` 的深合并只能覆盖键、不能删除键：停用后 `speechProviders` 里会留下一个 `openai-compatible: null`，读配置时 `null` 等同未配置，功能上等于没启用，验收标准 5 的「原对象不存在时为 `null`」与此一致。

### activate

`activate` 幂等，进程内已激活时直接返回。启动时按下列顺序走，读设置与绑端口排在最前面，缩短窗口期。

1. 读插件私有设置。
2. `GET /api/settings`。读不到时不监听端口，状态栏显示 `错误：读不到 Alma 设置`。
3. 判定脏指向：`whisper.provider` 是 `openai-compatible` 且 `baseUrl` 指向本插件端口。
4. `featureEnabled` 为 true 时先绑定端口，失败且存在脏指向时恢复快照、把 `featureEnabled` 置 false、状态栏显示 `错误：端口 23901 被占用`；端口被占用但全局设置本来就没指向本插件时只把状态栏点亮为 `错误：端口 23901 被占用`，不改 `featureEnabled`。随后自检 `GET /healthz`（不调上游，启动不花钱）；再按启用第 1 步的同一口径补抓缺失的快照，`PUT` 对齐 `whisper.provider` 与 `baseUrl`、`apiKey`，本地 token 缺失时重新生成；最后状态栏显示 `术语库增强`。
5. `featureEnabled` 为 false 时不监听端口，存在脏指向就立即 `PUT` 恢复快照，状态栏显示 `未启用`。
6. 注册面板、命令与状态栏。

### dispose

`dispose` 在 `DISPOSE_BUDGET_MS`（4000 毫秒）内完成，小于 Alma 的 5000 毫秒等待上限，顺序是先恢复设置再关端口。读设置、恢复写入与关端口共用这份总预算：读设置与恢复写入各按 `min(1500, 剩余预算)` 收紧超时，剩余预算整体交给 `server.stop({ budgetMs })`，在途等待与 `closeAllConnections()` 都从这份预算里出。

1. 标记正在停用，在途请求继续写完响应，不再接受新连接。
2. 读当前全局设置，仍指向本插件写入的值时（读不到时按仍指向处理）`PUT` 恢复快照，两步超时各按 `min(1500, 剩余预算)` 收紧，失败记日志后继续。
3. `server.stop({ budgetMs: 剩余预算 })`：`server.close()` 停止接收，`closeIdleConnections()` 放掉空闲连接，等在途请求写完响应，在途等待与 `closeAllConnections()` 共用这份预算。
4. 释放面板、命令与状态栏。

先恢复设置再关端口，是因为恢复设置才是让语音重新可用的关键路径；反过来会在恢复完成前把请求打到已关闭的端口上。实测 1 支持这个顺序：停用瞬间在途超过 2000 毫秒的转写会被强制断开（客户端收到 ECONNRESET），实测 2 确认 Alma 会重试 3 次，先恢复设置正好让重试打到恢复后的通道。`dispose` 的耗时上界就是 `DISPOSE_BUDGET_MS`：读设置与恢复写入各最多 1500 毫秒，剩余预算整体交给关端口，在途等待超过 2000 毫秒的部分由 `closeAllConnections()` 强制断开。`dispose` 不改 `featureEnabled`，也不清空快照：插件刷新路径下 `activate` 会重新对齐，用户停用插件路径下设置被恢复成快照，快照要留给之后的停用命令用。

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

其余权限不声明。插件用 `node:http` 监听回环、用 `node:fs` 读写术语库、用 `fetch` 调百炼与 Alma 自身接口，源码里没有 `network:localhost` 权限位，这些行为也没有运行时闸门。实测 1 确认 `permissions` 为空数组时监听回环、`node:fs` 写盘与回环 `fetch`（打 Alma 自身 `/api/plugins-path` 与本服务 `/healthz`）都正常。`tools:register` 只有注册 AI 工具才需要，本插件不注册工具。清单不声明 `contributes.configuration`，避免本地 token 与快照出现在设置界面。实现时若 `context.settings.update` 不接受未声明的键，整体改用 `context.storage.local`，同时从清单里去掉 `settings:write`。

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
| `hotwords` | 这次成功响应对应的请求实际带的热词数量：`tier=enhanced` 记真实注入数，`tier=fallback` 记 0；失败日志（`tier=none`）记主链路尝试注入的数量 |
| `superHotwords` | `hotwords` 里权重 50 的数量，口径同上 |
| `fixed` | 本次易听成写法替换的命中次数；主链路与降级链路都做替换，只记数字不记文本 |
| `heardSkipped` | 本次被剔除的纠正规则数（写法与任一词条术语相同、写法被两个术语声明）；`heardFixEnabled` 关闭时恒为 0 |
| `localMs` | 本地总耗时 |
| `upstreamMs` | 上游耗时，含降级则累加 |
| `inputTokens`、`outputTokens` | 上游返回 `usage` 时记录，否则为 `null` |
| `degraded` | 是否降级 |
| `errorCode` | 失败时的上游状态码或本地错误码 |
| `errorSummary` | 脱敏后的摘要，截断 200 字符 |
| `upstream` | `dashscope` 或 `stub` |

日志不记音频字节、转写文本、词条内容、请求头与上游完整响应体。token 字段名已由实测 3 定案：两条链路都返回 `usage`，`inputTokens` 填 `usage.input_tokens`，`outputTokens` 填 `usage.output_tokens`，上游没返回 `usage` 时记 `null`。主链路可以另记 `usage.duration`（整数秒），降级链路可以另记 `usage.seconds` 与 `usage.audio_tokens`；主链路的 `usage` 拆不出音频 token 与文本 token，日志里不编造这个拆分。

### 仅测试用的上游地址覆盖

环境变量 `ALMA_VOICE_GLOSSARY_UPSTREAM` 存在时，主链路与降级链路都改用它作为端点；未设置时固定用百炼北京端点。这个接缝只读环境变量，不进清单配置、不进插件设置、不进面板，生产路径没有界面能改它。值必须匹配 `^http://(127\.0\.0\.1|localhost):\d+$`，只允许回环桩的裸 origin，不能带路径；覆盖生效时插件自己把两条链路的标准路径接在裸 origin 后面，识别走 `/api/v1/services/aigc/multimodal-generation/generation`，候选提取走 `/api/v1/services/aigc/text-generation/generation`；不匹配时忽略该变量并 `logger.warn`，此时插件照常打真实百炼端点。该变量只读 Alma 进程的环境，必须在 Alma 启动前设好。Alma 自己就用 `ALMA_TEST_PLUGIN_REGISTRY_URL` 做同类的事。

覆盖生效时状态栏 tooltip 追加「（测试上游）」，日志的 `upstream` 记 `stub`，四态文本不变。

桩服务按请求路径与请求体的 `model` 字段区分两条链路。验收标准 4 的桩对 `qwen-audio-3.1-asr-flash` 返回 500、对 `qwen3-asr-flash` 返回 200 与一段文本，改成 401 时两条链路都返回 401。验收标准 10 的桩把收到的 `parameters.vocabulary` 原样落盘供检查。验收标准 9 在同一个桩下把 `DASHSCOPE_API_KEY` 覆盖成哨兵字符串，分别跑一次桩 200 与一次桩 401，然后在术语库文件、日志文件、插件 logger 输出与服务端控制台日志里检索哨兵；环境变量要在 Alma 启动前设好，插件与 Alma 同进程读同一份 `process.env`。

## 常量与约定

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `PORT` | 23901 | 固定端口 |
| `HOST` | `127.0.0.1` | 只绑回环 |
| `ALMA_PORT` | `process.env.ALMA_PORT ?? 23001` | Alma 自身接口端口 |
| `MAX_BODY_BYTES` | 25 × 1024 × 1024 | 与 Alma 原始体上限一致 |
| `MAX_CONCURRENT` | 2 | 在途上游请求上限 |
| `MAX_QUEUE` | 4 | 等待队列上限 |
| `UPSTREAM_TIMEOUT_MS` | 9000 | 单次上游超时，上限 15000；实测 3 最大耗时 1599 毫秒 |
| `TOTAL_BUDGET_MS` | 15000 | 整请求预算；必须小于 Alma 服务端 30 秒响应头超时 |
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
| `HEARD_MAX_PER_TERM` | 8 | 每个词条的易听成写法上限 |
| `NOTE_MAX_CHARS` | 60 | 说明截断长度 |
| `SUGGEST_MODEL` | `qwen-flash` | 候选提取的文本模型；`qwen-turbo` 在该账号实测返回 404 `Model not exist`，`qwen-plus` 与 `qwen-flash` 可用，取更快的 `qwen-flash` |
| `SUGGEST_URL` | 百炼文本生成端点 | `https://dashscope.aliyuncs.com/api/v1/services/aigc/text-generation/generation` |
| `SUGGEST_TIMEOUT_MS` | 8000 | 单次候选提取超时 |
| `SUGGEST_TEXT_MAX_CHARS` | 2000 | 发给文本模型的转写文本上限 |
| `SUGGEST_TERMS_MAX` | 200 | 随文本一起发的术语条数上限 |
| `SUGGEST_MAX_PER_RUN` | 5 | 单次候选条数上限 |
| `CANDIDATES_MAX` | 200 | 候选文件总条数上限 |
| `CANDIDATE_MIN_COUNT` | 3 | 候选出现在面板的最小出现次数；`heard` 非空的候选不受它限制 |
| `CANDIDATES_FILE` | `~/.config/alma/voice-glossary/candidates.json` | 候选存储 |
| `DISMISSED_FILE` | `~/.config/alma/voice-glossary/glossary-dismissed.json` | 已忽略名单 |
| `SETTING_SUGGEST_ENABLED` | `suggestEnabled` | 候选推荐开关，默认 true |
| `SETTING_HEARD_FIX_ENABLED` | `heardFixEnabled` | 易听成写法纠正开关，默认 true |

## v2 增量设计

本节把 PRD 的「v2 增量：易听成写法与转写后候选词推荐」落成组件、接口、算法与常量。原 MVP 的组件边界、时序、状态栏四态与常量不变，v2 只做增量。

### 组件边界增量

| 模块 | 文件 | 职责 | 不做 |
| --- | --- | --- | --- |
| 词条字段 | `glossary.ts`（扩展） | `heard` 与 `note` 的规范化与校验、导入导出带字段 | 不把 `heard` 放进 `vocabulary` |
| 文本纠正 | `heard-fix.ts`（新增） | 替换规则构建与一次扫描的精确替换 | 不做拼音近似、不记文本 |
| 候选存储 | `candidates.ts`（新增） | `candidates.json` 与 `glossary-dismissed.json` 的读写、合并、去重、忽略、上限，以及面板达标过滤与排序 | 不存转写原文 |
| 候选提取 | `suggest.ts`（新增） | 提示词、请求体、响应解析、单次校验、并发与超时 | 不决定触发时机、不写词库 |
| 触发与面板 | `server.ts`（加接缝）、`main.ts`（扩展） | `onTranscribed` 接缝、两个开关的持久化、候选区面板消息、加入词库 | 不在响应路径上等待模型 |

`server.ts` 只在响应写出之后把文本交给回调，候选提取与词库写入都由 `main.ts` 编排，`server.ts` 不写候选文件、不写词库。

### 词条字段

`normalizeEntry` 保持单条词条内校验，`version` 仍是 1，`heard` 与 `note` 按下表处理。

| 情形 | 处理 |
| --- | --- |
| `heard` 缺失或为 `null` | 视为空数组 |
| `heard` 不是数组 | 词条违规 |
| 数组元素不是字符串 | 词条违规 |
| 元素 trim 后为空串 | 丢弃该元素 |
| 元素与本词条术语相同（按 `termKey`） | 丢弃该元素 |
| 元素之间按 `termKey` 重复 | 保留先出现的一个 |
| 元素未通过 `validateTerm` | 词条违规 |
| 规范化后超过 `HEARD_MAX_PER_TERM` | 词条违规 |
| `note` 缺失或不是字符串 | 视为空串 |

违规词条的处理与现有口径一致：读盘跳过并计入跳过数量，写盘时原样保留外部编辑器写的原始条目，面板计入跳过数量并给出原因。`normalizeEntry` 把规范化后的 `heard` 写回词条对象，所以面板或候选触发的写盘会落规范化后的数组。

跨词条判断只有一处：同一个写法被两个不同术语声明，或者写法与任一词条的术语相同。这两种情形不判词条违规，只在构建替换规则时剔除该规则；面板提交与候选加入时拒绝并提示原因。读盘不做跨词条判断，`normalizeEntries` 的单条校验口径不变。

说明字段 `note` 在四条写入路径上共用同一个截断 `clampNote`：读盘规范化、面板 `add`、面板 `update{note}` 与候选写入都 trim 后截断到 `NOTE_MAX_CHARS`（60 个字符），空串表示没有说明。面板把 `note` 改成空串时词条不再带这个字段，文件里不留空值。

### 文本纠正

规则在每次转写请求里、读盘之后构建一次，只取启用词条。

1. 开关 `heardFixEnabled` 为 false 时不构建规则，文本原样返回。
2. 收集每个启用词条的 `heard` 项，生成「写法 → 术语」规则。
3. 剔除写法与任一词条术语（含停用词条）相同的规则：用户把 A 的写法写成 B 的正词时，不能把 B 改成 A。
4. 剔除写法被两个不同术语声明的规则：歧义不猜。歧义判断把停用词条的声明也算进去：停用词条自己不产生规则，但它声明过的写法会让别的词条同写法的规则不生效。
5. 剩余规则按写法长度降序排列，按首字符分桶。

替换用一次从左到右的扫描：每个位置按长度降序尝试当前桶里的规则，命中就写出术语并跳过写法的长度，未命中就原样写一个字符。一次扫描保证替换结果不会被再次替换。中文按子串精确匹配；纯 ASCII 写法按整词边界匹配（两侧不能是 ASCII 字母或数字）且大小写不敏感，与术语判重的口径一致。

纠正发生在 `respondSuccess` 里、文本 trim 之后、写响应之前，主链路与降级链路都走这一步。转写日志多两个字段：`fixed` 记本次命中替换的次数，`heardSkipped` 记被剔除的规则数（写法与任一词条术语相同、写法被两个术语声明）。两个字段只记数字，不记词条与文本；`heardFixEnabled` 关闭时不构建规则，`heardSkipped` 恒为 0。状态栏四态不变。

### 候选提取

**触发。** `ServerDeps` 增一个可选回调 `onTranscribed?: (info: TranscribedInfo) => void`，`TranscribedInfo` 带 `text`、`tier`、`language` 与 `responseEnded`。回调在 HTTP 响应写出之后触发（`respondSuccess` 把它挂在 `sendJson` 的写出完成回调上），`responseEnded` 恒为 true，单测用这个字段抓住把回调挪到响应路径上的改动。回调里的异常全部吞掉，不影响已经写出的响应。`main.ts` 在回调里判断开关与并发，再调 `suggest.ts`。主链路与降级成功都触发，失败转写不触发。

**请求。** 端点是 `https://dashscope.aliyuncs.com/api/v1/services/aigc/text-generation/generation`，与识别端点同 host、同 `region=cn`、同一把密钥，请求头与识别请求相同。调用与解析复用 `upstream.ts`：`callUpstream` 发请求，`extractText` 按 `output.choices[0].message.content` 与 `output.text` 两处取文本。

```json
{
  "model": "qwen-flash",
  "input": {
    "messages": [
      { "role": "system", "content": "<提示词>" },
      { "role": "user", "content": "<转写文本与现有术语>" }
    ]
  },
  "parameters": { "result_format": "message" }
}
```

**提示词要点。** 只提冷门、不常见、没有术语库时容易识别错的词，范围是专有名词、人名、地名、产品名、项目代号与行业内部术语。提示词写明排除口径：常见词、通用技术词、界面常用名词（按钮、页面、列表、看板、图表、清单、弹窗、抽屉、术语库、候选词条、录音、转写这一类）与日常动词形容词都不提；这段文本里已经写对、不靠术语库也能识别对的词不提；拿不准就不提，宁可输出空数组。`name` 用这段文本里实际出现的写法，`heard` 只放这段文本里实际出现、读音或字形与 `name` 相近的错写，没有就空数组，不编造，不放整句，不放包含 `name` 本身的片段。已在术语库里的词不重复提，除非这段文本里出现了它的错写，这时 `name` 用术语库里的写法、`heard` 填错写。`note` 用几个词说明是谁或是什么。最多 5 条，宁缺毋滥。只输出 JSON 数组，不改写整句，不加解释与代码块。

**输入。** 本次转写文本截断到 `SUGGEST_TEXT_MAX_CHARS`（2000 个字符），加上当前启用词条里按文件顺序的前 `SUGGEST_TERMS_MAX`（200）条术语，每条只发术语名，有 `note` 的附截断到 30 个字符的说明。权重、超级热词开关、启用状态与 `heard` 不发。

**解析。** 取回复文本里第一个 `[` 到最后一个 `]` 之间的内容做 `JSON.parse`，解析失败整次丢弃。`validateSuggestItems` 增一个 `text` 入参，值是发给模型的同一段截断文本，校验按下列规则执行，不合格的项丢弃。`name` 必须通过 `validateTerm`。`heard` 不是数组时视为空数组，每项必须通过 `validateTerm`，去重并剔除等于 `name` 的项；每项必须在这段文本里出现（用 `asciiLower` 折叠大小写后做子串包含），不出现的丢掉；包含 `name` 本身的项丢掉。`name` 命中现有词条时，只有带上词库里还没有的 `heard` 才保留，`name` 用词库写法；`name` 不在词库里时，模型给的 `heard` 全部丢掉，并且 `name` 必须在这段文本里出现，否则整条丢弃。与已忽略名单相同的 `name` 丢弃。同一批里两个不同候选声明同一个写法时，先出现的那个保留这项写法，后出现的只丢掉这一项写法（不丢整条候选），免得两个候选共享写法到「加入所选」时才被跨词条冲突整批拒掉。`note` 不是字符串时视为空串，超过 `NOTE_MAX_CHARS` 截断。单次最多保留 `SUGGEST_MAX_PER_RUN`（5）条，按出现顺序截断。同一批里同名候选合并成一条，出现次数只加一次。

**限流与失败。** 进程内一个布尔位保证同一时刻只跑一次提取，运行中再来的转写直接跳过并记一行日志。单次超时 `SUGGEST_TIMEOUT_MS`（8000 毫秒），用 `AbortSignal.timeout`。`dispose` 时中止在途提取。提取失败、超时、解析失败、校验后为空都只写一行 `event=suggest` 的元数据日志，不改状态栏、不弹通知、不影响已经写出的转写响应。

**疑似认错复核（不做）。** 插件没有「这段文本里某个词疑似被听错」的判定能力：识别前的热词、识别后的 `heard` 精确替换与异步候选提取都不做这件事，本轮也不加。HuiYi 的做法分两步：先用拼音把文本里读音接近词库术语、但没到自动替换程度的窗口挑出来（每个字的读音至少相近、最多一个字只是相近、至少一个字读音相同，每个窗口只报一次），再把整句、这些窗口与启用术语交给大模型逐词判断「按现在的写法放在句子里合不合适」，只采纳改成词库写法的改动，不让模型改写整句；它的开关默认关闭，因为要消耗用户的大模型额度。要做的话先得解决一个问题：词库里没有的词没有正确写法可核对，模型判错了也无从验证。

### 候选存储

`~/.config/alma/voice-glossary/candidates.json` 的结构如下，只存这六个字段，不存转写原文。

```json
{
  "version": 1,
  "entries": [
    { "name": "核信接口", "note": "内部接口名", "heard": ["和信接口"], "count": 3, "firstSeen": "2026-12-27T07:30:00.000Z", "lastSeen": "2026-12-27T07:40:00.000Z" }
  ]
}
```

合并按 `termKey(name)`：`count` 累加，`heard` 合并去重，`note` 保留先出现的非空值，`firstSeen` 保留最早，`lastSeen` 取最新。总数超过 `CANDIDATES_MAX`（200）时淘汰 `lastSeen` 最旧的一条。

`candidates.ts` 增一个纯函数 `selectPanelCandidates(entries, minCount)`：只保留 `count >= minCount` 或 `heard` 非空的条目，返回排好序的达标条目与未达标条数。排序是 `heard` 非空的在前，再按 `count` 降序，再按 `termKey(name)` 升序。`main.ts` 的 `buildPanelCandidates` 用它生成面板状态：达标条目进 `entries`，`total` 是文件里的全部条数，`shown` 是达标条数，`pending` 是未达标条数，另带 `minCount`。没到门槛的候选继续留在文件里累加次数，不因为没显示就被清掉，也不提供手动清理入口，只能靠累计达标或被 200 条上限淘汰。面板只渲染 `entries`，过滤只做这一处。

文件损坏时按空候选处理，并把原文件改名为 `candidates.corrupt-<时间戳>.json`，同一份内容只备份一次（按 `mtimeMs` 与 `size` 记签名，与术语库同一口径）。写盘走与术语库相同的「临时文件 → `fsync` → 原子改名」，实现时把 `writeGlossaryAtomic` 里的原子写抽成通用函数共用。

本机现有的 `candidates.json` 是旧口径的产物：23 条里多数 `count` 为 1，两条的 `heard` 是整句话。改版时由实现者删除这个文件一次，插件按空候选重新累计；`glossary-dismissed.json` 不动。

已忽略名单 `~/.config/alma/voice-glossary/glossary-dismissed.json` 存 `{"version":1,"names":["…"]}`，判重按 `termKey`，名单里的名字不再进候选文件。

加入词库走 `mutateGlossary`，与面板改动共用同一个写队列与合并口径。新术语按默认权重 4、非超级热词、启用写入，带上 `heard` 与 `note`；已有同名术语只补 `heard`（去重）与空 `note`，不改动权重、超级热词开关与启用状态。候选里的写法与任一词条术语相同时，该写法不写入并提示。跨词条冲突整次拒绝并给出原因，不做部分写入。所选候选没有带来新内容（词库里已有这些名字与写法）时不写盘，面板如实反馈「所选候选没有带来新内容，词库未改动」，不报「新增 0 条」。加入成功后从候选文件移除该候选。

### 面板

面板状态消息 `state` 新增三处。`glossary.entries[]` 每项带 `heard` 与 `note`。`candidates` 带 `total`、`shown`、`pending`、`minCount`、`corrupt`、`reason` 与 `entries[]`，`entries[]` 只含达标候选，每项含 `name`、`note`、`heard`、`count`、`lastSeen`。`settings` 带 `suggestEnabled` 与 `heardFixEnabled`。

面板到插件的消息新增四种，原有消息不变。`update` 与 `add` 增加可选 `heard`（字符串数组）。`candidateAdd { names: string[] }` 加入所选。`candidateDismiss { names: string[] }` 忽略所选。`setSuggestEnabled { enabled: boolean }` 与 `setHeardFixEnabled { enabled: boolean }` 写插件私有设置。

候选区的行沿用现有 `.entry` 结构与 `--alma-*` 变量：有 `heard` 的候选默认勾选，按钮是「加入所选（N）」与「忽略所选」。候选区标题右侧写「共 N 条达标」，卡片底部写「出现 3 次以上的词、或词库里的词被听错时才会出现在这里；另有 M 条出现不足 3 次，达标后出现」。空态在有未达标候选时写「暂时没有达到门槛的候选词（M 条出现不足 3 次）」，没有未达标候选时写「没有新的候选词」。候选文件损坏时（`corrupt` 为 true）候选区上方显示横幅，写明损坏原因与「已改名备份并按空候选处理」。词条行下方多一行「可能被识别成：xxx、yyy」，行内一个文本框编辑写法。

写法输入框的约定：多个写法用顿号、逗号、竖线、分号与换行分隔，半角与全角都认。写法本身含这些分隔符或反斜杠时前面加反斜杠转义，回填按同一规则转义，解析与回填可逆，带分隔符的写法不会被切成两项。

### 日志

转写日志行新增 `fixed`（本次命中替换次数，主链路与降级链路都记，不记文本）与 `heardSkipped`（本次被剔除的纠正规则数，不记词条，`heardFixEnabled` 关闭时恒为 0）；失败日志也带这两个字段，`fixed` 为 0。候选提取单独写一行，不与转写日志混在一起。

| 字段 | 含义 |
| --- | --- |
| `ts` | 触发时间 |
| `event` | 固定 `suggest` |
| `model` | 文本模型名 |
| `upstreamMs` | 文本模型耗时 |
| `inputTokens`、`outputTokens` | 文本模型返回 `usage` 时记录，否则 `null` |
| `candidates` | 本次通过校验的候选条数 |
| `merged` | 合并进候选文件的条数 |
| `errorCode` | 失败时的状态码或本地错误码，取值含 `skipped_busy`、`timeout`、`bad_json`、`empty` |
| `errorSummary` | 脱敏后的摘要 |
| `upstream` | `dashscope` 或 `stub` |

### 测试接缝

文本模型与识别端点共用同一个测试环境变量 `ALMA_VOICE_GLOSSARY_UPSTREAM`：覆盖值只认回环桩的裸 origin，两条链路的标准路径由插件自己接在后面；桩服务按请求路径与请求体的 `model` 字段区分，`/api/v1/services/aigc/multimodal-generation/generation` 是识别，`/api/v1/services/aigc/text-generation/generation` 是候选提取。`suggest.ts` 另收 `fetchImpl`、`endpointUrl`、`model`、`timeoutMs` 注入点，只给单测用，生产调用取默认值；`main.ts` 的 `PluginDeps` 增 `candidatesFile`、`dismissedFile` 与候选提取的注入点，避免单测写到真实数据目录。

### 新增测试

现有 125 项测试的语义不变，v2 的用例单列在新文件里。

`tests/heard-fix.test.ts` 覆盖中文子串替换、ASCII 整词边界与大小写不敏感、最长优先、一次扫描不二次替换、停用词条不参与、写法与术语同名剔除、写法歧义剔除、开关关闭不替换。`tests/candidates.test.ts` 覆盖 `heard` 与 `note` 的规范化与违规、候选合并去重与计数、忽略名单、200 条上限与淘汰、损坏文件处理、加入词库的合并规则，以及面板达标过滤与排序（门槛、`heard` 直通、`count` 降序、名字次序）。`tests/suggest.test.ts` 覆盖请求体与提示词（提示词含排除口径与 `heard` 规则）、响应解析（纯 JSON、代码块包裹、多余文字、非法 JSON）、单次 5 条截断、校验丢弃（`name` 不在文本里、`heard` 不在文本里、`heard` 含 `name`、词库里没有的词丢掉 `heard`、词库术语的错写保留）、并发跳过、超时、注入的假响应。

`tests/glossary.test.ts` 追加旧文件无 `heard` 的兼容、导入导出带 `heard`、写盘保留外部违规条目里的 `heard`。`tests/server-pipeline.test.ts` 追加响应文本经过纠正、`fixed` 日志字段、`onTranscribed` 在响应写出之后触发且回调抛错不影响响应。`tests/main.test.ts` 追加面板消息（`candidateAdd`、`candidateDismiss`、两个开关的持久化、行内编辑 `heard`）、候选提取失败静默、`dispose` 中止在途提取、面板状态只下发达标候选并带 `pending` 与 `minCount`、没到门槛的候选留在文件里累加次数、同一段文本里重复出现只加一次。

### 隐私与成本

候选提取开启时，本次转写文本会发给同一个百炼账号的文本模型。文本只在进程内从 `server.ts` 传到 `main.ts` 再到 `suggest.ts`，不落盘、不进日志、不进错误响应与通知；`candidates.json` 只存候选字段。音频仍然只发识别端点。关掉「转写后自动推荐候选词」后，插件不再发文本给文本模型，音频链路不变。

成本按公开单价估算（待核实）：单次输入约 600 tokens、输出约 150 tokens，`qwen-flash` 的公开单价尚未核实，核实后按实际单价折算。模型名与响应形态已由真实调用确认：`parameters.result_format = "message"` 被接受，`output.choices[0].message.content` 是字符串，`usage` 含 `input_tokens`、`output_tokens` 与 `total_tokens`。

## 验证与实测计划

三条实测已完成并回填本文档，报告是 `docs/spike1-bun-plugin.md`、`docs/spike2-client-timing.md`、`docs/spike3-upstream-cost.md`。实测 1 与实测 2 是本机操作，没有产生费用；实测 3 调付费百炼接口 25 次，约 0.0033 美元。下面每条只留判据与结论，步骤与原始数据看报告。

### 实测 1：编译后的内建模块与端口释放（已完成）

判据是编译后的插件能加载 `node:http`、`node:fs`、`node:crypto`、`node:path`、`node:os` 并监听 23901，`dispose` 能在 5 秒内释放端口。

结论：全部成立，五个模块可用，`permissions` 为空数组时也能监听回环，四个场景的 `dispose` 耗时是 2、2、1214、2009 毫秒。`Bun.serve` 这条备选路径删掉，插件进程里 `globalThis.Bun` 是 `undefined`。端口 5 秒内不释放的判据不需要启用，现有关闭顺序正确。

回填位置：「监听与端点」「并发、超时与关闭」「目录与路径」「dispose」「插件清单与权限」。步骤与原始数据见 `docs/spike1-bun-plugin.md`。

### 实测 2：客户端时序与请求形态（服务端部分已完成）

本轮只覆盖能在本机服务端自动化完成的部分：请求形态、`apiKey` 空值、服务端超时与重试、502 出口与设置恢复。桌面客户端的生效延迟、真实录音格式、客户端转写超时与正常退出是否调 `dispose` 仍待老板在桌面端实测。

结论：请求不带 `Origin` 与 `Referer`，Origin 拒绝规则不用改；`apiKey` 为空字符串时 Alma 仍发请求但不带 `Authorization`，写 `apiKey` 的设计必要；服务端有 30 秒响应头超时与 3 次重试，全挂起约 121.8 秒后 502；服务端这一段不重采样；`PUT /api/settings` 深合并不能删键，停用后残留 `openai-compatible: null`。步骤与原始数据见 `docs/spike2-client-timing.md`。

回填位置：「安全边界」「请求处理流水线」「音频格式与采样率」「并发、超时与关闭」「超时预算」「错误码与状态栏文案」「停用」。

### 实测 3：上游真实响应与成本（已完成）

结论：设计样例的请求体原样可用；两条链路都返回 `usage`，日志 token 字段定案为 `usage.input_tokens` 与 `usage.output_tokens`；主链路文本在 `output.text`，降级链路文本在 `output.choices[0].message.content[0].text`；热词有效，50 条即可 5 个写法全中，0 热词 3 次都只中 2 个；`language_hints` 缺失时中文热词照常生效；热词型 400 的摘要只有 `CLIENT_ERROR`，没有热词特征词；降级基线 T0 是 3 次合计命中 3 次，超过设计里「不超过 2 次」的阈值。本轮调付费接口 25 次，约 0.0033 美元。

回填位置：「主链路请求」「降级链路请求」「响应文本提取」「降级切换条件」「超时预算」「日志」「术语库存储与并发」「取舍记录」与 PRD 的决策二、决策六、验收标准 1。步骤与原始数据见 `docs/spike3-upstream-cost.md`。

未测项留待后续：上游对 base64 载荷的体积上限、token 在 500 条后封顶的机制、`output.sentence` 的数组形态。

### 验收标准 1 的基线口径（已定案）

实测 3 在停用增强的 `qwen3-asr-flash` 直连下转写 3 次，5 个目标写法合计命中 T0 = 3 次，3 次命中的全是 `Magpie`，`Alma` 被写成 `Omer`，`祺元` 被写成 `奇源` 或 `奇缘`，`洛柯` 被写成 `洛科`，`璇枢` 被写成 `玄殊`。基础模型本来就能写对 `Magpie`，把它算进判据会抬高基线，所以判据把它排除。最终判据是：增强组 3 次转写里 5 个写法全部命中；停用后 3 次转写里 `祺元`、`洛柯`、`璇枢`、`Alma` 四个写法合计命中 0 次（实测 0/12）。固定测试音频用 `spikes/spike3/T1.wav`（Huihui 合成，9.075 秒，16 kHz 单声道 16 bit，朗读文本是「帮我核对一下 Magpie 和 Alma 的配置，再通知祺元、洛柯和璇枢明天上午十点开会。」）。PRD 的验收标准 1 已按这条改写。

## 取舍记录

不用独立进程。插件内起服务让面板、状态栏与设置天然打通，不需要开机自启与额外的健康检查；代价是插件激活顺序与 Alma 进程耦合，启动窗口期与前序插件卡住的风险只能缓解、不能消除。

不用预编译词表。即时热词改动即生效，不占每账号 50 张词表的配额，云端不保存用户词表；代价是每次请求都要带全部热词，token 成本随词条数上升，由实测 3 量化。

WAV 只解析头、不重采样。解析头是为了拿到采样率与音频时长，不重采样是为了不引入 DSP 代码与重采样质量风险；代价是上游若拒绝非 16 kHz 的 WAV，就要补一个重采样步骤。

每次请求同步读盘、不缓存。术语库是唯一事实来源，外部编辑要即时生效，缓存会引入失效逻辑与竞态；代价是每次请求多一次磁盘读。

状态栏只给四态固定文本，原因进 tooltip 与日志。固定文本让验收可以直接断言；代价是用户要多看一眼 tooltip 才知道降级原因。

未启用时不监听端口。端口只在启用后存在，攻击面与资源占用都更小；代价是未启用时 `/healthz` 不可用，验收标准 7 只在启用后测。

不写 `whisper.sttModel`。少写一个键就少一处恢复面，Alma 缺省发的 `whisper-1` 本地服务不解释；代价是设置界面里的模型名与实际使用的模型不一致。实测 2 确认用户在设置界面填了 `sttModel` 时 Alma 会原样透传，本地服务同样不解释。

不实现 Alma `qUa` 的 OSS 上传重试。音频只发往百炼识别接口，不发往第三方对象存储；代价是超长音频在 400 时不会像 Alma 那样自动换 URL 重试。

降级不是省钱路径。同一段 9 秒音频，降级链路 0.000288 美元，200 热词的增强调用 0.000115 美元，降级只在增强不可用时用；代价是音频本身有问题时，400 一律降级会多一次调用。

增强与降级的输出格式不一致。主链路默认做逆文本规范化，「十点」输出成「10点」，降级链路 `enable_itn` 为 false 保留「十点」；代价是用户能看出两条链路的差别，降级时数字写法会变。

易听成写法只做精确替换、不做拼音近似。拼音近似要一张拼音表加模糊音规则；我们是识别前注入热词，精确替换已经覆盖用户列过的错写，模糊匹配会改出用户没列过的写法。

候选词只推荐、不自动写词库。模型给的候选带错写与说明，自动写入会把错词灌进热词并影响后续识别；人工勾选的成本是一次面板操作。

候选提取在响应写出之后异步跑。转写响应不等待模型，候选晚到不影响输入框；代价是候选出现的时间晚于转写，用户要回到面板才看得到。

## 待实测确认的假设

已由实测确认、不再列为假设：编译后的插件能加载内建模块与释放端口（实测 1）；`openai-compatible` 请求不带 `Origin`（实测 2）；上游返回 `usage` 及其字段名、`language_hints` 缺失时热词仍生效、热词规模对 token 与延迟的影响、热词型 400 的摘要形态（实测 3）；文本模型 `qwen-flash` 在当前百炼账号下可用并接受 `parameters.result_format = "message"`（真实调用 3 次：`qwen-turbo` 返回 HTTP 404 `InvalidParameter / Model not exist`，`qwen-plus` 200 / 1448 毫秒，`qwen-flash` 200 / 702 毫秒，取更快的 `qwen-flash`）；回复里 `output.choices[0].message.content` 是字符串，`usage` 含 `input_tokens`、`output_tokens` 与 `total_tokens`；候选提取走插件链路已真机跑通（v2 验收 3 次真实提取，第 1 次 `upstreamMs=786`、`inputTokens=292`、`outputTokens=86`、`candidates=3`、`merged=3`）。

仍待确认：

1. 桌面客户端在 `PUT /api/settings` 之后的生效延迟（需桌面端实测）。
2. 桌面客户端是否在界面上强制 `openai-compatible.apiKey` 非空（需桌面端实测；服务端只要求 `baseUrl` 非空）。
3. 桌面客户端单次转写的超时值（需桌面端实测；服务端这一段是 30 秒响应头超时加 3 次重试）。
4. 桌面客户端真实语音输入的音频格式与请求头（需桌面端实测；服务端这一段不重采样）。
5. 正常退出 Alma 是否调用插件 `dispose`（需桌面端实测）。
6. 上游对 base64 音频载荷的体积上限（实测 3 只发了 290446 字节的音频，请求体 378 KB 到 406 KB）。
7. 上游 token 在 500 条热词后封顶的机制（实测 3 调用次数用尽，机制未确认）。
8. 候选提取的稳定性：真机 3 次提取里有 1 次 `qwen-flash` 只回 1 个输出 token（`errorCode=empty`、`candidates=0`，同一次转写仍正常返回），提示词里「只输出 JSON 数组」的约束是否够稳、要不要换模型或改提示词，待观察。
9. 文本模型 `qwen-flash` 的公开单价（设计里的成本估算按公开价口径，单价待核实）。

## Handoff Context

- App: Alma 语音术语库（插件 id `voice-glossary`）
- User level: Developer
- Platform: Windows，Alma 桌面版 0.4.3077
- Budget: 现有百炼账号按量付费；10 秒口述、200 热词约 0.00012 美元（1000 次约 0.83 元），500 与 2000 热词单次约 0.0019 元，降级单次约 0.0023 元；候选提取用 `qwen-flash`，单次约 600 输入 tokens 与 150 输出 tokens，单价待核实
- Timeline: 未指定
- Mode: Guided
- Constraints: 不修改 Alma 服务端源码；不用 OpenAI/GPT/Codex；术语库存本地；密钥不写入术语库文件、日志、错误响应与源码；本地服务只绑 127.0.0.1:23901；转写文本只发百炼文本生成端点且不落盘；实现交给 herdr 里的编码 agent
- Decisions: 插件内本地转写服务；主链路 `qwen-audio-3.1-asr-flash` 加即时热词；降级 `qwen3-asr-flash` 直连一次；端口固定 23901；WAV 只解析头不重采样；每次请求同步读盘；未启用时不监听端口；测试用上游覆盖只认环境变量；状态栏四态固定文本；v2 的 `heard` 只做精确替换且不进热词；候选提取用百炼文本模型 `qwen-flash`、响应后异步触发、用户勾选后才写词库；v2.1 候选只提冷门易错词，`name` 必须在文本里出现（词库术语的错写除外），词库里没有的词不带 `heard`；面板只显示 `count >= 3` 或 `heard` 非空的候选
- Source files: `docs/PRD-AlmaVoiceGlossary-MVP.md`；`docs/research-AlmaVoiceGlossary.md`；`docs/spike1-bun-plugin.md`；`docs/spike2-client-timing.md`；`docs/spike3-upstream-cost.md`；`D:\Alma\alma-server\lib\server.mjs`；`D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`；`D:\HuiYi\work\src\src\HuiYi.Core\Glossary.cs`、`GlossaryCandidates.cs`、`GlossaryCandidatesWindow.cs`（只读参考）
- Open questions: 桌面客户端 5 项（生效延迟、是否强制 `apiKey` 非空、转写超时、真实录音格式、正常退出是否调 `dispose`）加上游 base64 体积上限与 token 封顶机制，见「待实测确认的假设」；文本模型 `qwen-flash` 的公开单价待核实；候选推荐与易听成写法纠正的默认开关取值待老板拍板；转写后疑似认错复核要不要做，见「疑似认错复核（不做）」
- Next stage: v2.1 需求与设计已写完，待实现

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
