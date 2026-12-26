# Alma 语音术语库 MVP 需求文档

## 产品定位

Alma 语音术语库让中文口述里的专有名词按用户维护的写法转写。用户在 Alma 里维护一份本地术语库，语音输入经本地转写服务调用支持热词的识别模型，专有名词不再被转写成同音字。

## 目标用户与问题

用户是 Alma 桌面版（Windows）的中文重度使用者，日常用语音输入写消息和文档，口述内容频繁出现产品名、项目代号和人名。Alma 现在的语音输入调用百炼 `qwen3-asr-flash`，该模型不支持热词，`Magpie` 被转写成 `make pie`，`Alma` 被转写成 `LMA`。用户每次都要手动改错字，长句里错一个专有名词就可能改变意思。

## 核心用户旅程

用户安装插件后，全局语音设置保持原样。用户打开术语库面板，添加 `Magpie`、`Alma` 等词条并保存，然后执行启用命令。启用命令先检查密钥、绑定本地端口、用一段固定短音频验证上游可用，全部通过后才把 Alma 的识别通道切到本地转写服务，并保存原设置快照。

用户在输入框口述一句话，Alma 把录音交给本地转写服务，本地转写服务把启用词条作为即时热词随请求发给识别模型，转写文本出现在输入框，专有名词写法正确。用户发现某个词被纠偏过头时，在面板里调低该词条权重或停用，下一次口述立即生效。用户用外部编辑器直接改术语库文件，下一次口述同样使用新词条。用户重启 Alma 后不做任何操作，术语库增强继续生效。用户执行停用命令，Alma 的识别通道回到启用前的设置。

## MVP 范围

1. 术语库文件：插件维护 `~/.config/alma/voice-glossary/glossary.json`，词条含术语、权重、超级热词开关与启用状态。每次转写请求前同步读盘，面板读写基于磁盘最新内容，写入走「读最新 → 校验合并 → 写临时文件 → 原子改名」。
2. Alma 内操作入口：插件提供面板与命令，支持新增、删除、停用、调整权重、导入与导出。面板只做基础列表与增删改，词条搜索排序与备注留作可选增强，不进验收。
3. 本地转写服务：插件在 `activate` 里用 `node:http` 监听 `127.0.0.1` 的固定端口，提供 `/audio/transcriptions` 与 `/healthz`。服务把录音转发给 `qwen-audio-3.1-asr-flash`，随请求注入即时热词，并把响应归一化成 `{"text": "...", "language": "zh"}`。本地服务支持仅测试用的上游地址覆盖：环境变量 `ALMA_VOICE_GLOSSARY_UPSTREAM` 存在时主链路与降级链路都改用该地址，默认固定为百炼北京端点。
4. 启用与停用命令：启用命令按「读密钥 → 绑定端口 → 上游连通校验 → 保存原设置快照 → 写全局设置 → 回读确认」的顺序执行，任一步失败都回滚到原设置。停用命令恢复原设置。
5. 两档链路与显式失败：主链路是术语库增强；主链路遇到网络错误、超时、HTTP 5xx 或 HTTP 400 时，降级到 `qwen3-asr-flash` 直连（不带热词）一次。400 一律降级，因为实测 3 拿到的热词型 400 摘要只有 `CLIENT_ERROR`，没有任何热词特征词，按摘要判定会漏判；代价是音频本身有问题时多一次约 0.0003 美元的降级调用。401、403、429 与其他 4xx 不降级，直接返回非 2xx。降级也失败时返回非 2xx，不返回空文本。
6. 状态栏档位：状态栏固定显示 `术语库增强`、`直连降级（无热词）`、`未启用`、`错误：<原因>` 四种文本之一。降级成功只显示 `直连降级（无热词）`，原因写进元数据日志与状态栏 tooltip；整体失败、术语库损坏、启用前置检查失败时才显示 `错误：<原因>`。
7. 元数据日志：写 `~/.config/alma/voice-glossary/logs/voice-glossary.log`，字段含时间、音频时长、识别模型、档位、热词数量、本地总耗时、上游耗时、输入输出 token 数、是否降级与错误码。上游返回 `usage` 时记录输入输出 token 数，否则记 `null`；字段名已由实测 3 定案，取 `usage.input_tokens` 与 `usage.output_tokens`。日志不记音频、转写文本、词条内容与密钥。
8. 导入与导出：导入支持 JSON 与每行一个词的纯文本（默认权重 4），导出为 JSON。导入损坏文件时被拒绝，现有词库不被改写。

## 明确不做

预编译词表同步、上下文增强、术语库自动学习、多设备同步、批量正则替换、非 Alma 平台支持、任何 OpenAI/GPT/Codex 相关服务、插件内调用本地 whisper、托管听写链路的个人词典。

## 关键决策（已确定）

决策一（热词机制）：本地术语库加即时热词。术语库是唯一事实来源，词条改动即时生效，不占用每账号 50 个预编译词表配额，不受 `target_model` 绑定和 5 分钟生效延迟约束，云端不保存用户词表。词条稳定且超过 2000 条、或需要多设备共享同一词表时，再把本地术语库同步成一张预编译词表。

决策二（识别模型）：`qwen-audio-3.1-asr-flash`。该模型官方支持即时热词与预编译热词，RPM 600，本机实测热词有效；`qwen3-asr-flash` 不支持热词。备选 Fun-ASR 只能由本地转写服务自己直连百炼：Alma 的 dashscope 通道把 `fun-asr` 开头的模型路由到异步文件转写分支，那条分支同样不传热词，改 Alma 设置里的模型名换不来热词。切换阈值已由实测 3 定案：命中率阈值是增强后目标写法命中率连续 3 次低于 100% 即视为热词失效，触发降级并告警；延迟阈值是单句 P50 超过 3000 毫秒持续 20 次才告警（实测主链路 19 次成功调用的中位耗时 748 毫秒、最大 1599 毫秒）。

决策三（中间层形态）：Alma 插件内起本地转写服务，Alma 的 `whisper.provider` 指向 `openai-compatible`，`speechProviders['openai-compatible'].baseUrl` 指向 `http://127.0.0.1:<端口>`。插件在服务端进程内执行、启动时自动激活、监听本地端口没有权限闸门，这三点已在源码里核实。

决策四（术语库管理）：术语库存成 `~/.config/alma/voice-glossary/glossary.json`，日志与损坏备份放在同一目录树下。文件放在插件目录之外，插件升级不会覆盖词条，用户可以直接编辑文件。

决策五（切换与回退）：链路分两档，术语库增强与 `qwen3-asr-flash` 直连降级。Alma 服务端转写接口没有本地兜底，本机也没有下载本地 whisper 模型，所以本地服务不监听时 Alma 只会返回 502。防护手段是启用顺序（先监听再写设置）、`dispose` 里恢复原设置、以及 `activate` 开头修复崩溃残留的脏指向。插件完全不可用时，用户在 Alma 语音设置里把识别通道手动切回 `dashscope`。

决策六（密钥、日志与费用）：密钥默认复用 Alma 已配置的 `speechProviders.dashscope.apiKey`，环境变量 `DASHSCOPE_API_KEY` 存在时作为显式覆盖，两者都没有则拒绝启用。密钥不写入术语库文件、元数据日志与错误响应体，不通过插件 logger 或控制台输出，不硬编码进源码。直连固定走 `region=cn` 的北京端点。识别按 token 计费，实测 3 的成本是 10 秒口述、200 热词单次约 0.00012 美元（1000 次约 0.83 元），500 与 2000 热词单次约 0.0019 元，降级链路单次约 0.0023 元；降级比 200 热词的增强调用贵约 2.7 倍，不是省钱路径。

## 生命周期与状态约定

插件是否安装并启用由 Alma 管，术语增强是否开启由插件持久化字段 `featureEnabled` 管。安装插件不改全局语音设置，只有用户执行启用命令才切。

`activate` 幂等执行：读取 `featureEnabled` 与原设置快照；`featureEnabled` 为 true 时先绑定端口并通过健康检查，再把全局设置对齐到本服务；为 false 时不触碰全局设置。两种情况下，只要发现全局设置仍指向本插件端口而本地服务尚未就绪，就立即完成监听或把设置恢复成快照，不扩大启动窗口期的 502。

`dispose` 在 5 秒内完成：停止接收新请求、关闭全部 keep-alive 连接、释放端口。实测 1 确认端口释放分两层：`server.close()` 一调用新连接约 30 毫秒后就被拒绝，在途连接继续写响应，等满 2000 毫秒后强制断开；四个场景的 `dispose` 耗时是 2、2、1214、2009 毫秒。先恢复设置再关端口的顺序不能调换：停用瞬间在途超过 2000 毫秒的转写会被重置，Alma 会重试 3 次，先恢复设置正好让重试打到恢复后的通道。`dispose` 不改 `featureEnabled`，插件刷新后 `activate` 会重新对齐设置。用户从 Alma 设置里停用插件时，`dispose` 把全局设置恢复成快照，语音输入回到原通道。恢复只在当前全局设置仍指向本插件写入的值时执行，用户启用后手动改成别的通道时插件不覆盖用户的选择。

快照内容是启用前的 `whisper` 子树与 `speechProviders['openai-compatible']` 原对象。原对象不存在时，插件写入的 `baseUrl`、`apiKey`、`sttModel` 恢复为 `null`。实测 2 确认 `PUT /api/settings` 的深合并只能覆盖键、不能删除键，所以停用后 `speechProviders` 里会留下一个 `openai-compatible: null`，`null` 等同未配置，功能上等于没启用。

## 接口事实

- Alma 本地转写入口是 `POST /api/speech/transcribe`；服务端按 `whisper.provider` 分发，允许的识别通道里没有本地通道。上游通道调用失败（网络错误、非 2xx、超时）统一返回 HTTP 502 并在控制台打 `[speech] cloud transcription failed:`；provider 未配置或 `openai-compatible` 的 `baseUrl` 为空时返回 HTTP 400。实测 2 确认 Alma 服务端对 `openai-compatible` 请求有 30 秒响应头超时（`network.timeout`）与 3 次重试（`network.retryAttempts`），全部挂起时约 121.8 秒后返回 502，401 与 403 不重试；本地服务必须在 30 秒内写出响应头，并在响应连接断开时中止在途上游请求。
- `openai-compatible` 通道只要求 `baseUrl` 非空，`apiKey` 可空；请求是 `POST` 加 `multipart/form-data`，字段为 `file`（文件名写死 `speech.wav`）、`model`（取 `sttModel`，缺省 `whisper-1`）和 `language`；`apiKey` 非空时 Alma 自动加 `Authorization: Bearer <apiKey>` 头。实测 2 补齐了请求形态：字段顺序固定为 `file`、`model`、`language`；`file` 段的 `Content-Type` 来自 `x-alma-audio-type` 请求头，缺省 `audio/wav`；`model` 在设了 `sttModel` 时原样透传；`language` 总会发送，查询参数优先，缺省取 `whisper.language`；请求不带 `Origin`、`Referer` 与任何 `x-alma-*` 头；`apiKey` 为空字符串时 Alma 仍发请求但不带 `Authorization`；服务端这一段不重采样，音频字节原样送达（44.1 kHz 立体声 176444 字节，长度与 SHA-256 一致）。
- `baseUrl` 拼接规则：去掉末尾斜杠后，已以 `/audio/transcriptions` 结尾则原样使用，否则追加 `/audio/transcriptions`。
- 响应约定：2xx 且响应体是 JSON 对象时 Alma 取 `text` 字段，`text` 不是字符串就当空转写；2xx 且响应体不是 JSON 时 Alma 把整段响应体当转写文本；非 2xx 时 Alma 取 `error`、`error.message`、`message`、`detail` 之一拼成错误消息。本地服务失败时必须返回非 2xx。实测 2 量到本地非 2xx 会变成 Alma 的 502，摘要形如 `OpenAI Compatible: HTTP 401 unauthorized`（截断到 300 字符）；本地返回 200 但 `text` 不是字符串时 Alma 静默返回空转写；Alma 会把 `language` 规范化（`zh-CN` 变 `zh`），非法值直接丢弃并回填请求里的 `language`。
- 改全局语音设置走 `PUT http://127.0.0.1:<ALMA_PORT||23001>/api/settings`（回环地址，无独立鉴权），该接口对普通对象递归深合并、`null` 也会覆盖、写入后广播 `settings_updated`。`context.settings.update` 只写插件私有配置，改不到 `whisper.provider`。
- 恢复设置时必须同时写回 `whisper` 快照与清空插件写入的 `speechProviders['openai-compatible']` 键。只清 `baseUrl` 而 `whisper.provider` 仍指向 `openai-compatible` 会让语音输入直接报 400。
- 上游请求形态：`model` 为 `qwen-audio-3.1-asr-flash`，`input.messages` 放一个 `user` 消息，音频块为 `{type:"input_audio", input_audio:{data:"data:<mime>;base64,<音频>"}}`，`parameters` 传 `format`、`sample_rate`、`language_hints`（取 multipart 的 `language`，本机为 `zh`）与 `vocabulary`（键为术语，值为整数权重）。端点是 `https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`。
- 上游响应文本按链路分两处：主链路的文本在 `output.text`，`output.sentence` 是对象（含 `sentence_id`、`begin_time`、`end_time`、`text`、`channel_id`、`sentence_end`、`words`），主链路没有 `output.choices`；降级链路的文本在 `output.choices[0].message.content[0].text`。本地服务对两条链路共用同一个提取顺序：先 `output.choices[0].message.content`（数组时拼接各段 `text`），再 `output.text` 字符串，最后 `output.sentence`（对象取 `text`，数组拼接各段 `text`）。实测 3 的 19 次主链路成功响应都是单句对象，数组形态没有实测到，保留兼容。语言字段分链路：主链路取不到 `annotations`，回填请求里的 `language`；降级链路可取 `output.choices[0].message.annotations[0].language`（实测为 `zh`）。
- 降级链路 `qwen3-asr-flash` 的请求体是 `model` 加 `input.messages` 里一个 `user` 消息，音频块为 `{audio:"data:<mime>;base64,<音频>"}`，`parameters.asr_options` 为 `{enable_itn:false, language?}`，端点与主链路相同。实测 3 确认两条链路的请求体原样可用，并确认两条链路都返回 `usage`：主链路是 `duration`、`input_tokens`、`output_tokens`、`total_tokens`，降级链路另有 `audio_tokens`、`seconds` 与 `input_tokens_details`。主链路默认做逆文本规范化（「十点」输出成「10点」），降级链路保留「十点」，两条链路输出格式不一致。
- 单次请求上限：热词最多 2000 个，权重 50 的超级热词最多 50 个。词条文本含非 ASCII 字符时与 ASCII 字符合计不超过 15 个字符（空格计入），纯 ASCII 时按空格切分不超过 7 个片段。普通权重 1～5。实测 3 确认上游只校验 `vocabulary` 的类型，不校验词条长度、权重范围与词条数量：18 个字符的超长词条、权重 100 与权重 0、2001 个词条都返回 200，所以本地词条校验是唯一防线。
- 插件目录是 `~/.config/alma/plugins/voice-glossary/`，入口导出 `activate(context)` 并返回 `{ dispose() }`。`activate` 调用没有超时保护，`dispose` 等待上限 5 秒，停用插件时 Alma 会移除该插件的状态栏项和面板。新装插件默认启用，manifest 声明的权限自动授予。实测 1 确认编译产物落在 `%APPDATA%\alma\plugin-cache\<16 位十六进制哈希>.mjs`，`node:*` 保持外部 import，源码变化会让缓存失效；`permissions` 为空数组时也能监听 `127.0.0.1:23901`、写盘与回环 `fetch`。
- 运行时真正校验的权限是 `tools:register`、`settings:write`、`notifications`、`filesystem:read`、`filesystem:write`；`network:localhost` 可以声明，但服务端不校验监听本地端口的行为。

## 词条校验规则

| 字段 | 合法值 | 违规处理 |
| --- | --- | --- |
| 术语 | 非空；不含控制字符；含非 ASCII 字符时与 ASCII 字符合计不超过 15 个字符（空格计入）；纯 ASCII 时按空格切分不超过 7 个片段 | 面板新增时拒绝并提示原因；导入时跳过并计入跳过数量 |
| 权重 | 整数 1～5，默认 4 | 面板新增与修改时拒绝；导入时改用 4 并计入修正数量 |
| 超级热词 | 独立开关，开启时上游权重为 50 | 单次请求最多 50 个，超出按截断规则处理 |
| 启用状态 | 布尔值 | 只有启用词条进入 `vocabulary`；停用词条不占 2000 与 50 的额度 |
| 重复 | 术语去掉首尾空白后按 ASCII 大小写不敏感判重 | 面板新增时拒绝；导入时保留先出现的一条并计入去重数量 |

`vocabulary` 是 JSON 对象，重复术语在同一次请求里会互相覆盖，所以判重必须在本地完成。截断顺序固定：先取启用词条里的超级热词（按文件顺序前 50 个），再从其余启用词条按权重降序、同权重按文件顺序取到总数 2000 为止。启用词条为零或术语库损坏时，请求不带 `vocabulary` 字段。

## 关键失败状态

- 插件刷新或热重载：`dispose` 恢复设置后 `activate` 重新对齐，术语增强保持开启；插件刷新路径下 `activate` 失败时全局设置已由 `dispose` 恢复，语音输入仍走原通道。
- 全局设置指向本插件端口而本地服务未监听（插件未启用、激活失败、端口被占用）：Alma 服务端返回 502，语音输入报错。启用命令保证先监听再写设置；`dispose` 恢复原设置；`activate` 开头修复崩溃残留的脏指向。
- 其他插件的 `activate` 卡住或本插件激活失败：全局设置残留指向本插件端口，语音输入报 502；用户按手动恢复路径在 Alma 语音设置里把识别通道切回 `dashscope`。
- 端口被其他进程占用：启用命令失败并提示端口冲突，全局设置保持不变，不把 `baseUrl` 指向身份不明的端口。
- 主链路上游网络错误、超时或 HTTP 5xx：降级到 `qwen3-asr-flash` 直连一次，状态栏显示 `直连降级（无热词）`。
- 主链路返回 400：降级一次（实测 3 的热词型 400 摘要只有 `CLIENT_ERROR`，无法与音频问题区分，代价是多一次约 0.0003 美元的降级调用）。主链路返回 401、403、429：不降级，返回非 2xx，日志记录错误码。
- 降级也失败：返回非 2xx，不返回空文本。
- 启用前检查失败（密钥缺失、端口占用、上游不可用）：拒绝启用，全局设置保持不变，面板与通知给出原因。
- 术语库文件损坏或格式不符：把原文件复制为 `glossary.corrupt-<时间戳>.json`，本次请求不带 `vocabulary`，面板持续显示文件错误，文件修复前面板拒绝写盘。
- 词条超过上限：按截断规则处理，面板提示被截断数量。
- 热词纠偏过头：用户调低权重或停用词条，下一次口述生效。

## 约束

实现不修改 Alma 服务端源码，只使用 Alma 插件机制与 Alma 设置。运行平台是 Windows，Alma 桌面版 0.4.3077。不使用任何 OpenAI/GPT/Codex 相关服务。本地转写服务只监听 `127.0.0.1`，拒绝带 `Origin` 头的请求，校验 `Authorization: Bearer <本地随机 token>`（token 由启用流程生成并写入 `speechProviders['openai-compatible'].apiKey`），请求体上限 25MB，单请求上游超时 15 秒，主链路加降级总预算小于客户端转写超时，并发上限 2。Alma 服务端对 `openai-compatible` 请求有 30 秒响应头超时与 3 次重试，本地服务须在其内写出响应头，并在响应连接断开时中止在途上游请求，避免 Alma 重发造成上游重复调用。术语库与日志保存在本机，音频只发往百炼识别接口。密钥不写入术语库文件、元数据日志与错误响应体，错误响应只带安全摘要。

## 可观测的验收标准

1. 用固定测试音频 T1（`spikes/spike3/T1.wav`，Huihui 合成，9.075 秒，16 kHz 单声道 16 bit，朗读文本「帮我核对一下 Magpie 和 Alma 的配置，再通知祺元、洛柯和璇枢明天上午十点开会。」）配合对应词条转写 3 次，每次结果文本都包含全部 5 个词条写法；同一音频在执行停用命令后转写 3 次，`祺元`、`洛柯`、`璇枢`、`Alma` 四个写法合计命中 0 次（实测 0/12；`Magpie` 不进判据，基础模型本来就能写对）。
2. 面板新增词条 `Magpie`（权重 4）后不重启 Alma，用固定测试音频 T2（基线把 `Magpie` 转写成 `make pie`）转写，结果文本包含 `Magpie`。
3. 用外部编辑器修改 `glossary.json` 后不重启插件与 Alma，下一次转写使用新词条。
4. 把本地服务的上游地址指向返回 HTTP 500 的本地桩服务：转写返回非空文本，状态栏显示 `直连降级（无热词）`；把桩服务改成返回 401：本地服务返回非 2xx，日志记录错误码，不返回空文本。
5. 执行停用命令后，`GET /api/settings` 的 `whisper.provider` 回到启用前的值，`speechProviders['openai-compatible']` 里插件写入的键恢复为启用前的值（原对象不存在时为 `null`），固定测试音频转写成功。
6. 在 Alma 设置里停用插件后，固定测试音频转写仍然成功，不依赖插件状态栏项。
7. 重启 Alma 后 15 秒内，`GET /api/settings` 的 `whisper.provider` 仍为 `openai-compatible`，`/healthz` 通过，状态栏显示 `术语库增强`，固定测试音频转写包含目标写法。
8. 端口被其他进程占用时执行启用命令：命令失败，`GET /api/settings` 与启用前一致，通知给出端口冲突原因。
9. 在第 4 条验收标准（AC4）的桩上游下，把 `DASHSCOPE_API_KEY` 覆盖为哨兵字符串 `sk-sentinel-voice-glossary`，分别完成一次成功（桩返回 200）与一次失败（桩返回 401）转写后，在术语库文件、元数据日志文件、插件 logger 输出与服务端控制台日志里检索不到该哨兵；日志里没有音频内容与转写文本。
10. 用桩上游检查收到的请求体：非法权重与超长词条被拒绝保存；停用词条不出现在 `vocabulary` 里；启用词条 2100 条时 `vocabulary` 键数不超过 2000、权重 50 的键数不超过 50，保留的词条符合截断规则。
11. 导出术语库再导入，词条、权重、超级热词开关与启用状态一致；导入损坏的 JSON 被拒绝，现有词库内容不变。

## Handoff Context

- App: Alma 语音术语库（插件 id `voice-glossary`）
- User level: Developer
- Platform: Windows，Alma 桌面版 0.4.3077
- Budget: 现有百炼账号按量付费；10 秒口述、200 热词约 0.00012 美元（1000 次约 0.83 元），500 与 2000 热词单次约 0.0019 元，降级单次约 0.0023 元
- Timeline: 未指定
- Mode: Guided
- Constraints: 不修改 Alma 服务端源码；不用 OpenAI/GPT/Codex；术语库存本地；密钥不写入术语库文件、日志、错误响应与源码；实现交给 herdr 里的编码 agent
- Decisions: 热词走本地术语库加即时热词；识别模型 `qwen-audio-3.1-asr-flash`；中间层为插件内本地转写服务；术语库文件 `~/.config/alma/voice-glossary/glossary.json`；两档链路加显式失败；改全局设置走 `PUT /api/settings`；密钥默认复用 `speechProviders.dashscope.apiKey`；只写元数据日志
- Source files: `docs/research-AlmaVoiceGlossary.md`；`docs/spike1-bun-plugin.md`；`docs/spike2-client-timing.md`；`docs/spike3-upstream-cost.md`；`D:\Alma\alma-server\lib\server.mjs`；`D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`
- Open questions: 桌面客户端 5 项（`PUT /api/settings` 后生效延迟、是否强制 `openai-compatible.apiKey` 非空、转写超时值、真实录音格式与请求头、正常退出是否调用 `dispose`）；上游 base64 音频体积上限；上游 token 在 500 条热词后封顶的机制
- Next stage: 三条实测已完成并回填 PRD 与技术设计（`docs/TechDesign-AlmaVoiceGlossary-MVP.md`）；下一步进入 `vibe-agents` 生成实现指令，桌面客户端 5 项可与实现并行验证

---

```json
{
  "schemaVersion": 1,
  "documentType": "prd",
  "appName": "Alma 语音术语库",
  "oneLiner": "让 Alma 语音输入按用户维护的本地术语库正确转写中文专有名词",
  "targetUsers": "Alma 桌面版的中文重度语音输入用户",
  "phase": "Foundation",
  "mustHave": [
    "本地术语库文件与词条校验",
    "Alma 内的术语库面板与命令",
    "插件内本地转写服务并注入即时热词",
    "启用与停用命令（含前置检查与回滚）",
    "两档链路与显式失败",
    "状态栏档位提示",
    "术语库导入与导出",
    "元数据日志"
  ],
  "niceToHave": [
    "词条搜索与排序",
    "词条备注"
  ],
  "notInMvp": [
    "预编译词表同步",
    "上下文增强",
    "术语库自动学习",
    "多设备同步",
    "批量正则替换",
    "非 Alma 平台支持",
    "任何 OpenAI/GPT/Codex 相关服务",
    "插件内调用本地 whisper",
    "托管听写链路的个人词典"
  ],
  "successMetrics": [
    "固定测试音频在启用增强时 5 个目标写法全部命中，停用增强后四个专有写法合计命中 0 次",
    "面板新增或外部修改词条后下一次口述即生效",
    "主链路遇到网络错误、超时、5xx 或 400 时降级仍返回文本，降级也失败时返回明确错误而非空文本",
    "停用命令或停用插件后语音输入恢复原设置并可用"
  ]
}
```
