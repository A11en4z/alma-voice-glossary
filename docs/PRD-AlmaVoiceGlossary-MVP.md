# Alma 语音术语库 MVP 需求文档

## 产品定位

Alma 语音术语库让中文口述里的专有名词按用户维护的写法转写。用户在 Alma 里维护一份本地术语库，语音输入经本地转写服务调用支持热词的识别模型，专有名词不再被转写成同音字。

## 目标用户与问题

用户是 Alma 桌面版（Windows）的中文重度使用者，日常用语音输入写消息和文档，口述内容频繁出现产品名、项目代号和人名。Alma 现在的语音输入调用百炼 `qwen3-asr-flash`，该模型不支持热词，`Magpie` 被转写成 `make pie`，`Alma` 被转写成 `LMA`。用户每次都要手动改错字，长句里错一个专有名词就可能改变意思。

## 核心用户旅程

用户打开术语库面板，添加 `Magpie`、`Alma` 等词条并保存。用户在输入框用语音口述一句话，Alma 把录音交给本地转写服务，本地转写服务把术语库词条作为即时热词随请求发给识别模型，转写文本出现在输入框，专有名词写法正确。用户发现某个词被纠偏过头时，在面板里调低该词条权重或停用，下一次口述立即生效。用户重启 Alma 后不做任何操作，术语库增强继续生效。

## MVP 范围

1. 术语库文件：插件维护一份本地 JSON 文件，词条含术语、权重与启用状态，插件负责读写与校验。
2. Alma 内操作入口：插件提供面板与命令，支持新增、删除、停用、调整权重、导入与导出。
3. 本地转写服务：插件在本地端口提供 OpenAI `/audio/transcriptions` 兼容接口，把录音转发给 `qwen-audio-3.1-asr-flash`，随请求注入即时热词，并把响应归一化成 Alma 期望的文本结构。
4. 启用与停用：插件提供启用命令，把 Alma 语音识别指向本地转写服务并保存原设置；停用命令恢复原设置。
5. 回退：本地转写服务在识别失败时自己回退到 dashscope 直连或本地 whisper small。
6. 状态可见：状态栏显示当前档位与最近一次降级原因。
7. 元数据日志：记录时间、音频时长、识别模型、档位与错误码，不记录音频、转写文本与密钥。

## 明确不做

预编译词表同步、上下文增强、术语库自动学习、多设备同步、批量正则替换、非 Alma 平台支持、任何 OpenAI/GPT/Codex 相关服务。

## 需要拍板的决策

决策一（热词机制）：本地术语库加即时热词。术语库是唯一事实来源，词条改动即时生效，不占用每账号 50 个预编译词表配额，不受 `target_model` 绑定和 5 分钟生效延迟约束，云端不保存用户词表。词条稳定且超过 2000 条、或需要多设备共享同一词表时，再把本地术语库同步成一张预编译词表。

决策二（识别模型）：`qwen-audio-3.1-asr-flash`。该模型官方支持即时热词与预编译热词，RPM 600，本机实测热词有效；`qwen3-asr-flash` 不支持热词。实测发现该模型在中文口述下的准确率或延迟明显不如 `qwen3-asr-flash` 且热词收益不足以抵消时，改用同样支持热词的 Fun-ASR 系列，切换前需核对 Fun-ASR 是否支持即时热词。

决策三（中间层形态）：Alma 插件内起本地转写服务，Alma 的 `whisper.provider` 指向 `openai-compatible`，`speechProviders['openai-compatible'].baseUrl` 指向本地地址。本决策假设插件可常驻监听本地端口、拥有 `network:localhost` 权限、并随 Alma 启动自动激活。插件无法常驻监听时，改为独立本地服务进程加开机自启，插件只负责术语库面板、启用命令与健康检查。

决策四（术语库管理）：术语库存成 `~/.config/alma/voice-glossary/glossary.json`，插件面板与命令读写该文件，用户也可以直接编辑文件。文件放在插件目录之外，插件升级不会覆盖词条。导入支持 JSON 与每行一个词的纯文本（默认权重 4），导出为 JSON。

决策五（切换与回退）：链路分三档，依次是术语库增强、dashscope 直连、本地 whisper small。本地转写服务在百炼返回错误或超时时，自己把请求转发给 dashscope 直连或本地 whisper small，并把降级原因写进状态栏。本地转写服务进程整体不可用时，语音输入依赖 Alma 自身兜底，技术设计阶段需要核实 Alma 在 `openai-compatible` 端点不可达时的行为，必要时让启用命令同时保留本地 whisper 兜底配置。启用与停用命令由用户各执行一次，插件保存原设置用于恢复。

决策六（日志、隐私与费用）：本地转写服务只写元数据日志，不落音频、不落转写文本、不落密钥。API Key 从环境变量 `DASHSCOPE_API_KEY` 读取，术语库文件、日志与插件源码都不包含密钥。识别按 token 计费，技术设计阶段需要实测一段典型口述的 token 用量，给出单次口述的实际成本。

## 接口事实

- Alma 本地转写入口是 `POST /api/speech/transcribe`，服务端按 `whisper.provider` 分发；`openai-compatible` 通道读取 `speechProviders['openai-compatible'].baseUrl`，请求为 OpenAI `/audio/transcriptions` 风格。
- 识别请求形态：`model` 为 `qwen-audio-3.1-asr-flash`，音频放在 `input.messages`，`parameters` 传 `format`、`sample_rate` 与 `vocabulary`（键为术语，值为整数权重）。
- 识别响应在 `output.sentence` 里取 `text`，与 `qwen3-asr-flash` 的 `output.choices[0].message.content[0].text` 不同，本地转写服务负责归一化。
- 词条上限：单次请求最多 2000 个热词，权重 50 的超级热词最多 50 个；含非 ASCII 字符的词条不超过 15 个字符，纯 ASCII 词条按空格切分不超过 7 个片段。
- 插件目录是 `~/.config/alma/plugins/voice-glossary/`，入口导出 `activate(context)`，权限需要 `network:localhost`。

## 关键失败状态

- 本地转写服务未启动或端口被占用：语音输入走 Alma 自身兜底，状态栏提示服务未就绪。
- 百炼返回错误或超时：本地转写服务回退到 dashscope 直连或本地 whisper small，状态栏显示降级原因。
- 术语库文件损坏或格式不符：本次使用空术语库并提示文件错误，转写不中断。
- 词条超过上限：按权重从高到低截断到 2000 个，超级热词截断到 50 个，面板提示被截断数量。
- 热词纠偏过头：用户调低权重或停用词条，下一次口述生效。

## 约束

实现不修改 Alma 服务端源码，只使用 Alma 插件机制与 Alma 设置。运行平台是 Windows，Alma 桌面版 0.4.3077。不使用任何 OpenAI/GPT/Codex 相关服务。术语库与日志保存在本机，音频只发往百炼识别接口。词条与密钥分离存放，密钥不写进术语库文件、日志与插件源码。

## 可观测的验收标准

1. 用固定测试音频（口述包含 `Magpie`、`Alma`、`祺元`、`洛柯`、`璇枢` 的句子）配合对应词条转写，结果文本包含词条写法；同一音频在停用术语库时转写为原结果。
2. 面板新增一个词条后不重启 Alma，下一次口述的转写文本包含该词条写法。
3. 模拟百炼返回错误时，转写仍返回文本，状态栏显示降级原因。
4. 结束本地转写服务进程或停用插件后，语音输入仍然可用，状态栏显示服务未就绪或已停用。
5. 日志文件与术语库文件中检索不到 API Key，日志中没有音频内容与转写文本。
6. 重启 Alma 后不做任何操作，语音输入直接走术语库增强。
7. 导出术语库再导入，词条、权重与启用状态一致。
8. 词条超过 2000 个时转写仍成功，面板提示截断数量。

## Handoff Context

- App: Alma 语音术语库（插件 id `voice-glossary`）
- User level: Developer
- Platform: Windows，Alma 桌面版 0.4.3077
- Budget: 现有百炼账号按量付费，无额外预算
- Timeline: 未指定
- Mode: Guided
- Constraints: 不修改 Alma 源码；不用 OpenAI/GPT/Codex；术语库存本地；密钥不落明文；实现交给 herdr 里的编码 agent
- Decisions: 热词走本地术语库加即时热词；识别模型 `qwen-audio-3.1-asr-flash`；中间层为插件内本地转写服务；术语库文件 `~/.config/alma/voice-glossary/glossary.json`；三档回退；只写元数据日志
- Source files: `docs/research-AlmaVoiceGlossary.md`；`D:\Alma\alma-server\lib\server.mjs`；`D:\Alma\alma-server\resources\bundled-skills\plugin-creator\SKILL.md`
- Open questions: 插件能否常驻监听本地端口并随 Alma 启动激活；Alma 的 openai-compatible 转写请求字段与期望响应；Alma 在该端点不可达时是否自动落到本地 whisper；插件写入 Alma 语音设置所需权限；`qwen-audio-3.1-asr-flash` 单次口述 token 用量与实际成本；Fun-ASR 系列是否支持即时热词；该模型在中文口述下的准确率与延迟基线；词表管理接口能否使用通用端点；托管听写链路的个人词典能否在本机启用
- Next stage: 技术设计（`vibe-techdesign`）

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
    "本地术语库文件与读写校验",
    "Alma 内的术语库面板与命令",
    "插件内本地转写服务并注入即时热词",
    "启用与停用开关",
    "三档回退与状态栏提示",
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
    "批量正则替换"
  ],
  "successMetrics": [
    "固定测试音频的专有名词转写正确",
    "新增词条后下一次口述即生效",
    "识别失败或服务不可用时语音输入不中断"
  ]
}
```
