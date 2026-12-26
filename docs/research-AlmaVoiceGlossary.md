# Alma 语音术语库：研究结论

## 研究要回答的决策

本次研究服务于五个决策：热词走哪种机制、识别模型选哪个、中间层放在 Alma 插件内还是独立进程、术语库怎么维护、插件不可用时怎么回退。结论写进 `docs/PRD-AlmaVoiceGlossary-MVP.md`，实现阶段直接引用。

## Alma 现有语音链路的边界

Alma 桌面端把录音交给本地服务端的 `POST /api/speech/transcribe`，服务端按 `whisper.provider` 分发（源码：`D:\Alma\alma-server\lib\server.mjs`）。dashscope 通道按模型名路由：`qwen3-asr-flash` 走 qwen-asr 分支，请求体只带 `parameters.asr_options`（`language`、`enable_itn`）；`qwen-audio-3.x` 走 qwen-audio-asr 分支，请求体只带 `format`、`sample_rate`、`language_hints`。该文件检索 `vocabulary_id` 与 `speech-biasing` 命中 0 次，`asr_options` 命中 2 次。Alma 现有通道无法携带热词参数，只改配置换模型也用不上热词。

Alma 支持 `whisper.provider=openai-compatible` 并读取 `speechProviders['openai-compatible'].baseUrl`。本地服务实现 OpenAI `/audio/transcriptions` 风格接口就能接管转写。

```
Alma 语音输入
   │  POST /api/speech/transcribe
   ▼
whisper.provider 分发
   ├── dashscope ─────────► qwen3-asr-flash（无热词）
   ├── openai-compatible ─► 本地转写服务 ─► qwen-audio-3.1-asr-flash（即时热词）
   └── local ─────────────► 本地 whisper small（兜底）
```

Alma 插件可注册命令、状态栏项、面板与设置项，密钥可存进 `context.storage.secrets`，权限清单包含 `network:localhost`。插件能否常驻监听本地端口，留给技术设计阶段核实。

`server.mjs` 里另有一套个人词典 schema（`VoiceDictationDictionary`：每账号 200 条、词条不超过 60 字符、注入 `permit.hot` 最多 40 条）。这套 schema 属于托管语音听写链路（会话 permit、账号配额），与本机 `whisper.provider` 链路无关，本机能否启用未验证。

## 百炼热词能力

阿里云百炼文档（页面更新 2026-12-22）提供三种提升识别准确率的方式。即时热词在识别请求的 `parameters.vocabulary` 传入「词语: 权重」对象，适合随请求变化或少量临时术语。预编译热词先调 `speech-biasing` 模型创建词表拿到 `vocabulary_id`，识别时传 `vocabulary_id`，适合跨请求复用的稳定词库。上下文增强把背景文本放进 `input.messages`，适合已有对话历史或业务说明的场景；术语清单明确时，热词更直接。

| 限制项 | 规则 |
| --- | --- |
| 预编译词表数量 | 每账号最多 50 个，所有模型共享 |
| 词条数量 | Qwen-Audio-ASR 系列单表或单次请求最多 2000 个；预编译按表计数，即时热词按请求计数 |
| 超级热词 | 权重 50，每个词表或请求最多 50 个 |
| 预编译与即时同时配置 | Qwen-Audio-ASR 系列合并两类热词，超过 2000 个时随机取 2000 个 |
| 词条文本 | 含非 ASCII 字符时与 ASCII 合计不超过 15 个字符；纯 ASCII 时按空格切分不超过 7 个片段 |
| 权重 | 普通热词 1～5，常用 4；权重过高可能把其他发音相近的词错换成热词 |
| 词表更新 | 两次更新至少间隔 5 分钟，否则新词可能不生效 |
| 语种 | 预编译词条可用 `lang` 声明语种；识别接口的 `language_hints` 决定哪些语种的热词生效 |

预编译词表的 `target_model` 必须与实际识别模型一致，热词管理与识别必须使用同一账号。文档示例使用 `https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com` 域名；识别接口在通用端点 `https://dashscope.aliyuncs.com` 已实测可用，词表管理接口能否走通用端点未验证。

## 识别模型对比

| 模型 | 热词能力 | 计费（华北2 北京） | 速率限制 |
| --- | --- | --- | --- |
| `qwen3-asr-flash` | 官方模型页能力表无热词项，实测 `asr_options.context` 被忽略 | 音频时长 USD 0.000032/秒 | RPM 100 |
| `qwen-audio-3.1-asr-flash` | 预编译热词、即时热词、说话人分离 | 输入 USD 0.113/百万 tokens，输出 USD 0.382/百万 tokens | RPM 600 |
| `qwen-audio-3.1-asr-flash-streaming` | 预编译热词、即时热词 | 输入 USD 0.848/百万 tokens，输出 USD 0.636/百万 tokens | 未核对 |
| `qwen-audio-3.1-asr-flash-message` | 预编译热词、即时热词 | 输入 USD 0.848/百万 tokens | 未核对 |

`qwen-audio-3.1-asr-flash` 的响应结构是 `output.sentence`（带 `text` 与 `words` 时间戳），与 `qwen3-asr-flash` 的 `output.choices[0].message.content[0].text` 不同。两个模型计费口径不同（按时长与按 token），单次口述的实际成本需要实测。

## 方案取舍

本地术语库加即时热词适合本次目标：术语库改动即时生效，不占用每账号 50 个预编译词表配额，不受 `target_model` 绑定和 5 分钟生效延迟约束，云端不保存用户词表。预编译词表适合词条稳定且需要多设备共享的场景，本次不做。上下文增强适合对话历史驱动的场景，本次不做。

中间层有两条路。插件内起本地转写服务让用户在 Alma 里完成全部操作，面板、状态栏和设置天然打通，风险是插件能否常驻监听端口未验证。独立本地服务进程稳定，但需要额外的开机自启和健康检查，Alma 侧只剩一个 baseUrl。

## 未验证事项

- 插件能否常驻监听本地端口，并在 Alma 启动时自动激活
- Alma 的 openai-compatible 转写请求字段与期望响应（multipart 字段名、是否接受 `{ "text": ... }`、`language` 传参方式）
- 词表管理接口能否使用通用端点 `dashscope.aliyuncs.com`
- `qwen-audio-3.1-asr-flash` 单次口述的 token 用量与实际单价
- Fun-ASR 系列是否支持即时热词（备选模型）
- 除热词外，`qwen-audio-3.1-asr-flash` 在中文口述下的准确率与延迟基线
- 插件写入 Alma 语音设置所需的权限
- Alma 在 openai-compatible 端点不可达时是否自动落到本地 whisper
- 托管听写链路的个人词典能否在本机启用

## Handoff Context

- App: Alma 语音术语库（插件 id `voice-glossary`）
- User level: Developer
- Platform: Windows，Alma 桌面版 0.4.3077
- Budget: 现有百炼账号按量付费，无额外预算
- Timeline: 未指定
- Mode: Guided
- Constraints: 不用 OpenAI/GPT/Codex 相关服务；术语库存本地；密钥不落明文；不修改 Alma 源码
- Decisions: 热词走本地术语库加即时热词；识别模型 `qwen-audio-3.1-asr-flash`；中间层为插件内本地转写服务；术语库存本地 JSON 文件
- Source files: `D:\Alma\alma-server\lib\server.mjs`；`D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`；`docs/PRD-AlmaVoiceGlossary-MVP.md`
- Open questions: 见「未验证事项」

## 来源

- 提升识别准确率（阿里云百炼，页面更新 2026-12-22）：https://help.aliyun.com/zh/model-studio/improve-asr-accuracy
- 定制热词 HTTP API（阿里云百炼，页面更新 2026-12-22）：https://help.aliyun.com/zh/model-studio/vocabulary-http-api
- qwen-audio-3.1-asr-flash 模型页（更新 2026-12-07）：https://www.alibabacloud.com/help/en/model-studio/qwen-audio-3-1-asr-flash
- qwen3-asr-flash 模型页（更新 2026-12-07）：https://www.alibabacloud.com/help/en/model-studio/qwen3-asr-flash
- 本机实测（2026-12-26）：即时热词把「奇源/洛科/玄枢」纠正为「祺元/洛柯/璇枢」；`qwen3-asr-flash` 传 `asr_options.context` 被忽略
