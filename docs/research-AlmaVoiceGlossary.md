# Alma 语音术语库：研究结论

## 研究要回答的决策

本次研究服务于六个决策：热词走哪种机制、识别模型选哪个、中间层放在 Alma 插件内还是独立进程、术语库怎么维护、切换与回退怎么设计、密钥与日志怎么处理。结论写进 `docs/PRD-AlmaVoiceGlossary-MVP.md`，实现阶段直接引用。

## Alma 语音链路的现状

Alma 桌面端把录音交给本地服务端的 `POST /api/speech/transcribe`。服务端 `transcribeSpeech` 读 `x-alma-audio-type` 或 `content-type` 判定音频类型，缺省按 `audio/wav`，文件名单侧写死为 `speech.wav`，再把 `?language=` 查询参数交给 `transcribeCloud`（源码：`D:\Alma\alma-server\lib\server.mjs`）。`transcribeCloud` 按 `whisper.provider` 分发，允许的识别通道只有 deepgram、soniox、dashscope、doubao、mimo、assemblyai、gladia、openai-compatible 八个，列表里没有本地通道。上游通道调用失败（网络错误、非 2xx、超时）走同一个出口：控制台打 `[speech] cloud transcription failed:` 并返回 HTTP 502；provider 未配置或 `openai-compatible` 的 `baseUrl` 为空时返回 HTTP 400。这条链路里没有本地 whisper 调用，本机也没有下载任何本地 whisper 模型（`GET /api/whisper/models` 返回 `downloadedModels: []`）。桌面客户端自带的本地 whisper 只在识别通道不是云端通道时使用，与服务端转写接口无关。

dashscope 通道按模型名路由，规则写在 `FUa`：模型名含 `realtime` 且以 `qwen` 开头走实时分支，含 `filetrans` 或以 `paraformer`、`fun-asr`、`sensevoice` 开头走异步文件转写分支，匹配 `/^qwen-audio-\d/` 走 qwen-audio-asr 分支，其余走 qwen-asr 分支。qwen-asr 分支的请求体只带 `parameters.asr_options`，其中 `enable_itn` 固定为 `false`，有语言时加 `language`。qwen-audio-asr 分支只带 `format`、wav 时的 `sample_rate: "16000"` 和可选的 `language_hints`。全文检索 `vocabulary_id` 与 `speech-biasing` 命中 0 次。Alma 现有通道无法携带热词参数，只改配置换模型也用不上热词。

两个分支都把请求发到 `https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`（`region` 为 `cn` 时；`intl` 走 `dashscope-intl.aliyuncs.com`）。qwen-audio-asr 分支的音频块是 `{type:"input_audio", input_audio:{data:"data:<mime>;base64,<音频>"}}`，qwen-asr 分支的音频块是 `{audio:"data:<mime>;base64,<音频>"}`。响应文本由同一个函数提取：优先 `output.choices[0].message.content` 数组，其次 `output.text` 字符串，最后 `output.sentence`（数组时拼接各段 `text`，对象时取 `text`）。本机当前设置是 `whisper.provider=dashscope`、`sttModel=qwen3-asr-flash`、`region=cn`、`language=zh`，`speechProviders.dashscope.apiKey` 已配置，`speechProviders` 里没有 `openai-compatible` 条目。

## openai-compatible 通道的请求与响应

Alma 支持把识别通道设成 `openai-compatible`，该通道只要求 `baseUrl` 非空，`apiKey` 可以为空。请求是 `POST` 加 `multipart/form-data`：`file` 字段装音频字节，文件名由服务端写死为 `speech.wav`，`model` 字段取 `sttModel`、缺省发 `whisper-1`，`language` 字段只在语言非空时追加。`apiKey` 非空时 Alma 自动加 `Authorization: Bearer <apiKey>` 头。

`baseUrl` 的拼接规则固定：去掉末尾斜杠后，已以 `/audio/transcriptions` 结尾就原样使用，否则追加 `/audio/transcriptions`。`baseUrl` 写 `http://127.0.0.1:<端口>` 时，Alma 请求 `http://127.0.0.1:<端口>/audio/transcriptions`。

响应处理分三条分支。返回 2xx 且响应体是 JSON 对象时，Alma 取 `text` 字段，类型不是字符串就当空字符串，并按 `^[a-z]{2,3}([-_][a-z0-9]+)*$` 校验 `language`。返回 2xx 但响应体不是 JSON 时，Alma 把整段响应体当转写文本。返回非 2xx 时，Alma 从响应体的 `error`、`error.message`、`message`、`detail` 里取一段（截断到 300 字符）拼成 `HTTP <状态码> <摘要>` 抛给上层，`transcribeSpeech` 再把它变成 502 和控制台警告。本地服务必须用非 2xx 表达失败：返回 200 但 `text` 不是字符串，Alma 会静默当成空转写。

## 插件运行时

Alma 插件在服务端进程内执行。`activatePlugin` 用 `await import("file://…")` 加载入口（`.ts` 先经内置 Bun 编译），然后直接 `await activate(context)`，整个调用没有超时保护。`activate` 抛错时插件状态变成 `error`，状态栏项和面板被移除。启动时 `loadPlugins()` 之后串行激活所有 `enabled` 插件，`activationEvents` 只在 manifest 的 schema 里出现，运行时并不读取。新装的插件默认 `enabled=true`，manifest 声明的权限自动以 `granted` 落库，没有逐条确认。停用插件时 Alma 调 `dispose()`，等待上限 5 秒，超时只打警告继续走停用流程，随后移除该插件的状态栏项和面板。`POST /api/plugins/refresh` 等于先停用全部插件、再重新扫描、再激活。

插件上下文里的 `context.settings` 绑定插件自己的配置对象，`update` 需要 `settings:write` 权限，但只写插件私有设置，改不到全局 `whisper.provider`。全局设置存在 SQLite 的 `settingsData` 里，HTTP 入口是 `PUT /api/settings`（回环地址，无独立鉴权）。该接口对普通对象做递归深合并，数组和基本值直接覆盖，`null` 也会覆盖，写入后广播 `settings_updated`。插件上下文还提供 `globalStoragePath`、`logger`、`storage.secrets`；`storage.secrets` 在 safeStorage 加密不可用时会把密钥以明文 JSON 写盘并打警告。

`server.mjs` 全文没有 `network:localhost` 权限位。运行时真正检查的权限是 `tools:register`、`settings:write`、`notifications`、`filesystem:read`、`filesystem:write`。插件上下文自带的 OAuth 回调就是在服务端进程里用 `node:http` 监听本地端口实现的，所以插件在 `activate` 里监听 `127.0.0.1` 没有权限闸门。

## 百炼热词能力

阿里云百炼文档（页面更新 2026-12-22）提供三种提升识别准确率的方式。即时热词在识别请求的 `parameters.vocabulary` 传入「词语: 权重」对象，适合随请求变化或少量临时术语。预编译热词先调 `speech-biasing` 模型创建词表拿到 `vocabulary_id`，识别时传 `vocabulary_id`，适合跨请求复用的稳定词库。上下文增强把背景文本放进 `input.messages`，适合已有对话历史或业务说明的场景。术语清单明确时，热词更直接。

| 限制项 | 规则 |
| --- | --- |
| 词条数量 | Qwen-Audio-ASR 系列单表或单次请求最多 2000 个；预编译按表计数，即时热词按请求计数 |
| 超级热词 | 权重 50，每个词表或请求最多 50 个 |
| 预编译与即时同时配置 | Qwen-Audio-ASR 系列合并两类热词，超过 2000 个时随机取 2000 个 |
| 词条文本 | 含非 ASCII 字符时与 ASCII 字符合计不超过 15 个字符，空格计入；纯 ASCII 时按空格切分不超过 7 个片段 |
| 权重 | 普通热词 1～5，常用 4；权重过高可能把其他发音相近的词错换成热词 |
| 语种 | 预编译词条可用 `lang` 声明语种；识别接口的 `language_hints` 决定哪些语种的热词生效 |
| 预编译词表数量 | 每账号最多 50 个，所有模型共享 |
| 词表更新 | 两次更新至少间隔 5 分钟，否则新词可能不生效 |

预编译词表的 `target_model` 必须与实际识别模型一致，热词管理与识别必须使用同一账号。文档示例使用 `https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com` 域名。

## 识别模型对比

| 模型 | 热词能力 | 计费（华北2 北京） | 速率限制 |
| --- | --- | --- | --- |
| `qwen3-asr-flash` | 官方模型页能力表无热词项，实测 `asr_options.context` 被忽略 | 音频时长 USD 0.000032/秒 | RPM 100 |
| `qwen-audio-3.1-asr-flash` | 预编译热词、即时热词、说话人分离 | 输入 USD 0.113/百万 tokens，输出 USD 0.382/百万 tokens | RPM 600 |
| `qwen-audio-3.1-asr-flash-streaming` | 预编译热词、即时热词 | 输入 USD 0.848/百万 tokens，输出 USD 0.636/百万 tokens | RPM 1200 |
| `qwen-audio-3.1-asr-flash-message` | 预编译热词、即时热词 | 输入 USD 0.848/百万 tokens，输出 USD 0.636/百万 tokens | RPM 1200 |

`qwen-audio-3.1-asr-flash` 的响应文本在 `output.sentence` 下，与 `qwen3-asr-flash` 的 `output.choices[0].message.content` 不同。两个模型计费口径不同（按时长与按 token），单次口述的实际成本需要实测。

## 上游请求形态

Alma 的 qwen-audio-asr 分支已经给出可复用的请求骨架：`model` 填模型名，`input.messages` 里放一个 `user` 消息，音频用 `{type:"input_audio", input_audio:{data:"data:<mime>;base64,<音频>"}}`，`parameters` 放 `format`、`sample_rate` 与 `language_hints`。本地转写服务在此基础上加 `parameters.vocabulary`（键为术语，值为整数权重）。本机实测确认同一把 key 在通用端点加即时热词后，同一句音频从「奇源/洛科/玄枢」纠正为「祺元/洛柯/璇枢」，响应文本在 `output.sentence` 下。完整请求与响应原文没有留存，实现前需要按「实现前实测项」补齐。

## 方案取舍

本地术语库加即时热词适合本次目标：术语库改动即时生效，不占用每账号 50 个预编译词表配额，不受 `target_model` 绑定和 5 分钟生效延迟约束，云端不保存用户词表。预编译词表适合词条稳定且需要多设备共享的场景，本次不做。上下文增强适合对话历史驱动的场景，本次不做。

中间层有两条路。插件内起本地转写服务让用户在 Alma 里完成全部操作，面板、状态栏和设置天然打通；插件在服务端进程内执行、启动时自动激活、监听本地端口没有权限闸门，这三点已经核实。独立本地服务进程需要额外的开机自启和健康检查，Alma 侧只剩一个 baseUrl，本次不选。

回退不能依赖 Alma。服务端转写接口没有本地兜底，本机也没有本地 whisper 模型，插件也拿不到本地 whisper 的公开接口。回退只能在本地转写服务进程内完成，目标是回到当前已经可用的 `qwen3-asr-flash` 直连。

## 实现前实测项

1. 插件 `.ts` 经 Alma 内置 Bun 编译到插件缓存后，`node:http` 与 `node:fs` 在 `await import` 下能否正常加载并监听 `127.0.0.1`，`dispose` 能否在 5 秒内释放端口（含 keep-alive 连接）。
2. 桌面客户端时序：`PUT /api/settings` 返回后，客户端收到 `settings_updated` 并重新拉取设置的延迟；客户端在 `openai-compatible` 通道上是否要求 `apiKey` 非空；客户端单次转写的超时值。
3. 上游真实响应：`qwen-audio-3.1-asr-flash` 加 `parameters.vocabulary` 的完整响应 JSON（`output.sentence` 是对象还是数组、`usage` 是否返回 token 数）、10 秒中文口述在 50/200/500 个热词下的输入输出 token 数、延迟分布与折算成本。`language_hints` 缺失时中文热词是否仍然生效也在这一项里确认。

## Handoff Context

- App: Alma 语音术语库（插件 id `voice-glossary`）
- User level: Developer
- Platform: Windows，Alma 桌面版 0.4.3077
- Budget: 现有百炼账号按量付费；单次口述成本上限待实测回填
- Timeline: 未指定
- Mode: Guided
- Constraints: 不用 OpenAI/GPT/Codex 相关服务；术语库存本地；密钥不写入术语库文件、日志、错误响应与源码；不修改 Alma 服务端源码
- Decisions: 热词走本地术语库加即时热词；识别模型 `qwen-audio-3.1-asr-flash`；中间层为插件内本地转写服务；术语库存本地 JSON 文件；回退目标是 `qwen3-asr-flash` 直连；只写元数据日志
- Source files: `D:\Alma\alma-server\lib\server.mjs`；`D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`；`docs/PRD-AlmaVoiceGlossary-MVP.md`
- Open questions: 见「实现前实测项」

## 来源

- 提升识别准确率（阿里云百炼，页面更新 2026-12-22）：https://help.aliyun.com/zh/model-studio/improve-asr-accuracy
- 定制热词 HTTP API（阿里云百炼，页面更新 2026-12-22）：https://help.aliyun.com/zh/model-studio/vocabulary-http-api
- qwen-audio-3.1-asr-flash 模型页（更新 2026-12-07）：https://www.alibabacloud.com/help/en/model-studio/qwen-audio-3-1-asr-flash
- qwen3-asr-flash 模型页（更新 2026-12-07）：https://www.alibabacloud.com/help/en/model-studio/qwen3-asr-flash
- 本机实测（2026-12-26）：即时热词把「奇源/洛科/玄枢」纠正为「祺元/洛柯/璇枢」；`qwen3-asr-flash` 传 `asr_options.context` 被忽略
- 本机只读核查（2026-12-26）：`GET /api/settings`、`GET /api/whisper/models`、`GET /api/plugins`；`server.mjs` 源码检索
