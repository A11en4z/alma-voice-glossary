# 实测 2：客户端时序与请求形态（服务端可自动化部分）

本报告只覆盖能在本机服务端自动化完成的实测项。桌面客户端的生效延迟、真实录音格式与客户端超时不在本轮范围内，清单见「需要桌面客户端配合的项」。

## 环境

| 项 | 值 |
| --- | --- |
| 测试时间 | 2026-12-26 23:21–23:33（Asia/Shanghai） |
| Alma 服务端 | 0.4.3077，`GET /api/health` 正常，端口 23001 |
| 运行时 | Node v24.24.0，PowerShell 7.7.0 |
| 桩服务 | `node:http`，只绑 127.0.0.1:23901，记录全部请求头、multipart 字段并把音频落盘 |
| 测试音频 T1 | Huihui 语音合成「语音术语库测试」，16 kHz / 单声道 / 16 bit，81806 字节，约 2555 毫秒 |
| 测试音频 T2 | 手写正弦波，44.1 kHz / 立体声 / 16 bit，176444 字节，1000 毫秒 |
| 网络设置 | 全局设置 `network` 为 `null`，`networkFetch` 走默认值：响应头超时 30000 毫秒、重试 3 次 |

全程没有调用真实百炼接口，没有安装插件，没有重启 Alma。临时文件都在 `%TEMP%\vg-spike2\`，仓库只新增本报告。

## 结论一览

| 实测项 | 结论 | 关键证据 |
| --- | --- | --- |
| Alma 的 openai-compatible 请求是否带 `Origin` | 不带 | 桩收到的 9 个请求头里没有 `origin`，也没有 `referer` |
| 是否带 `Authorization` | 带 | `Bearer` 前缀，值前 12 字符为 `Bearer spike`，总长 35 |
| multipart 字段 | `file`、`model`、`language` 三个，顺序固定 | `file` 的 filename 恒为 `speech.wav` |
| `model` 字段缺省值 | `whisper-1` | 未设 `sttModel` 时为 `whisper-1`；设了 `sttModel` 就原样透传 |
| `language` 字段 | 查询参数优先，缺省取 `whisper.language` | 查询给 `zh` 得 `zh`；不给得 `zh`（取设置）；给 `en` 得 `en` |
| 音频是否被重采样 | 服务端这一路不重采样 | 44.1 kHz 立体声 176444 字节原样送达，长度与 SHA-256 均一致 |
| `apiKey` 为空字符串 | 仍然发请求，`Authorization` 头整体消失 | 桩收到请求，8 个请求头里没有 `authorization`，Alma 返回 200 |
| 服务端是否有超时 | 有，且会重试 | 单次响应头超时 30001 毫秒；默认重试 3 次，整体 121777 毫秒后返回 502 |
| 基址不可达 | 502 | `{"error":"fetch failed"}`，耗时 1778 毫秒，桩 0 命中 |
| 恢复原始设置 | 通过（有一处键残留） | `whisper` 与 `dashscope` 与原始完全一致，`openai-compatible` 键被置为 `null` |

## 请求形态

### 服务端接口的入参格式

`POST /api/speech/transcribe` 收的是**裸音频字节**，不是 base64，也不是 multipart。源码用 `express.raw({ type: () => true, limit: "25mb" })` 接收，`Content-Type` 不影响解析，只影响后续填进 multipart 的 mime。

mime 的判定顺序是 `x-alma-audio-type` 请求头，其次 `Content-Type`（`application/octet-stream` 视为没给），都没有时按 `audio/wav`。文件名在源码里写死为 `speech.wav`，调用方无法改。

### 桩收到的完整请求

```
POST /audio/transcriptions HTTP/1.1
host: 127.0.0.1:23901
user-agent: node
content-length: 82275
accept: */*
accept-encoding: gzip, deflate
accept-language: *
authorization: Bearer spike…（脱敏，总长 35）
content-type: multipart/form-data; boundary=<每次随机>
sec-fetch-mode: cors
```

`baseUrl` 只写到端口时，Alma 自动补 `/audio/transcriptions`；`baseUrl` 已经以 `/audio/transcriptions` 结尾时不再重复追加。请求里没有 `Origin`、没有 `Referer`、没有任何 `x-alma-*` 头。

### multipart 字段

| 字段 | 值 | 说明 |
| --- | --- | --- |
| `file` | filename `speech.wav`，Content-Type `audio/wav` | Blob 的 type 来自上面的 mime 判定；字节原样透传 |
| `model` | `whisper-1` | 取 `speechProviders['openai-compatible'].sttModel`，为空时用 `whisper-1` |
| `language` | `zh` | 取查询参数 `language`；查询参数缺省时取全局 `whisper.language`；值为空串或 `auto` 时整个字段不发送 |

字段顺序固定为 `file`、`model`、`language`。

实测到的两个变体：

- 请求头带 `x-alma-audio-type: audio/mpeg` 时，`file` 段的 Content-Type 变成 `audio/mpeg`，filename 仍是 `speech.wav`，字节不变。
- 设置里写了 `sttModel` 时，`model` 字段就是那个值，不会退回 `whisper-1`。

### 音频字节

Alma 把请求体字节原样塞进 multipart，服务端这一路没有任何 DSP 处理。

| 发送 | 桩收到 | 是否一致 |
| --- | --- | --- |
| T1：16 kHz / 单声道 / 16 bit，81806 字节 | 同样 81806 字节，WAV 头解析出 16000 Hz、1 声道、16 bit | 一致 |
| T2：44.1 kHz / 立体声 / 16 bit，176444 字节 | 同样 176444 字节，WAV 头解析出 44100 Hz、2 声道、16 bit | 一致 |

这里必须区分两条路径：本轮是直接 POST 服务端接口，测的是「Alma 服务端 → 本地转写服务」这一段。桌面客户端真实录音路径还包含客户端自己的重采样与 WAV 封装，客户端实际发来什么采样率本轮没有测。

## 逐项结论

### Origin 头

Alma 服务端发出的 openai-compatible 请求不带 `Origin`。技术设计里「带 `Origin` 就返回 403」的拒绝规则不会误伤 Alma 自己的请求，不需要改成白名单。底层 fetch 也没有自动补 `Origin`。

### apiKey 空值

把 `speechProviders['openai-compatible'].apiKey` 写成空字符串后，Alma 照常发出请求，只是 `Authorization` 头整个消失，其余 8 个请求头不变，桩正常返回 200，Alma 也返回 200。

服务端对 openai-compatible 通道只要求 `baseUrl` 非空，不要求 `apiKey` 非空。这对本地服务意味着：只要插件没写 `apiKey` 或者用户把它清空，本地服务的 Bearer 校验就会返回 401，语音最终报错。启用流程必须写 `apiKey`，技术设计已经是这么写的。

桌面客户端是否在界面上强制 `apiKey` 非空，服务端测不到。

### 服务端超时与重试

`networkFetch` 给每个请求套了一个**响应头超时**和一套重试。默认值来自全局设置 `network.timeout`（30000 毫秒）与 `network.retryAttempts`（3 次），本机 `network` 为空所以走默认值。

- 桩只在第一次请求上挂起 120 秒：Alma 在 30001 毫秒时主动断开这次连接，250 毫秒后重发第二次，桩立即返回 200，Alma 在 30278 毫秒返回 200 与桩文本。
- 桩每次请求都挂起 120 秒：Alma 一共发了 4 次请求（1 次加 3 次重试），在 121777 毫秒返回 502，响应体是 `{"error":"Request timeout: no response headers within 30s (network.timeout — Settings → Network → Request Timeout, 5–120s)"}`。

重试间隔是 250、500、1000 毫秒（250 × 2^n，上限 5 秒）。超时会重试，401 与 403 不重试。

这项实测能证明的是：Alma 服务端自己会放弃单次请求，并且放弃之后会重试，所以一次上游卡死最多让服务端这一路占用约 122 秒。它不能证明桌面客户端多久放弃语音输入。

### 基址不可达

`baseUrl` 指向没有监听的 127.0.0.1:23909 时，Alma 返回 502，响应体 `{"error":"fetch failed"}`，耗时 1778 毫秒（4 次尝试加退避），桩 0 命中。502 出口确认成立。

### 本地服务返回非 2xx 时 Alma 侧的摘要

| 桩行为 | Alma 响应 |
| --- | --- |
| 401 `{"error":"unauthorized"}` | 502 `{"error":"OpenAI Compatible: HTTP 401 unauthorized"}`，只发 1 次请求 |
| 200 `{"text":123,"language":"zh"}` | 200 `{"text":"","language":"zh"}` |
| 200 纯文本 `plain text body` | 200 `{"text":"plain text body","language":"zh"}` |
| 200 `{"text":"x","language":"zh-CN"}` | 200 `{"text":"x","language":"zh"}` |
| 200 `{"text":"x","language":"中文"}` | 200 `{"text":"x","language":"zh"}` |

三条可以直接写进实现的结论：

- 本地服务的非 2xx 会变成 Alma 的 502，摘要格式是 `OpenAI Compatible: HTTP <状态码> <上游摘要>`，摘要取响应体里的 `error`、`message`、`detail` 之一，截断到 300 字符。
- 本地服务返回 200 但 `text` 不是字符串时，Alma 静默返回空文本。技术设计里对这条的警告成立。
- Alma 会把 `language` 规范化（`zh-CN` 变 `zh`），非法值直接丢弃并回填请求里的 `language`。本地服务固定回 `zh` 即可。

## 与技术设计假设的对照

| 设计里的假设 | 实测结果 |
| --- | --- |
| Alma 的 openai-compatible 请求不带 `Origin` | 成立 |
| `n_i` 只在 `apiKey` 非空时加 `Authorization` | 成立 |
| Alma 缺省发 `model = whisper-1` | 成立；写了 `sttModel` 会原样透传 |
| `n_i` 调 fetch 不带 `signal`，Alma 侧没有超时保护 | **不成立**。`networkFetch` 套了响应头超时（默认 30 秒）并重试 3 次 |
| 服务端不重采样，音频字节原样透传 | 成立（服务端这一段） |
| `PUT /api/settings` 深合并 | 成立；`whisper` 其他键与 `speechProviders.dashscope` 都保留 |
| 停用时原对象不存在就写 `null` | 成立，但键会残留（见下） |

## 需要桌面客户端配合的项

| 待确认项 | 建议验证方法 |
| --- | --- |
| `PUT /api/settings` 后桌面客户端生效延迟 | 切到 openai-compatible 后分别在 0、200、500、1000 毫秒说一句话，看桩日志里第一条命中的时间 |
| 桌面客户端是否要求 `openai-compatible.apiKey` 非空 | 把 `apiKey` 置空后在客户端按语音输入，看客户端是直接报错还是照发请求 |
| 桌面客户端单次转写超时 | 桩切 hold 模式挂起 300 秒，客户端说一句话，记录客户端放弃并报错的时刻 |
| 桌面客户端真实语音输入的音频格式与请求头 | 桩把 `file` 段落盘并解析 WAV 头，同时打印客户端发来的 `x-alma-audio-type` 与 `Content-Type` |
| 正常退出 Alma 是否调用插件 `dispose` | 启用插件后正常退出再重启，读 `GET /api/settings` 的 `whisper.provider` 与本地 token 是否还在，并看插件日志有没有 dispose 记录 |

## 对技术设计的影响

**Origin 拒绝不用改。** 实测没有 `Origin`，保持「带 `Origin` 就 403」即可，不需要引入白名单。

**「Alma 侧没有超时保护」这句要改写。** 服务端这一路有响应头超时（默认 30 秒）和 3 次重试，整体最多占用约 122 秒。由此带出三条实现约束：

- 本地服务必须在 30 秒内写出响应头。超过 30 秒 Alma 会断开并重发，上游调用会重复，成本跟着翻倍。
- 本地服务要监听响应连接关闭（`res.on("close")`），连接断开时立刻中止在途上游请求。否则 Alma 重试会让在途上游请求叠加。
- 设计里的「总预算 15000 毫秒」依然安全，但要在文档里写明它必须小于单次响应头超时，而不是小于「未知的客户端超时」。

**apiKey 相关的设计不用改。** 启用流程写 `apiKey`、本地服务校验 Bearer 的组合是必要的，因为空 `apiKey` 时 Alma 会发出不带 `Authorization` 的请求。

**`model` 字段补一句。** 用户在 Alma 设置界面填了 `sttModel` 时会原样透传，本地服务仍然不解释它。设计里「不写 `whisper.sttModel`」的取舍成立。

**音频格式的设计在服务端这一段成立。** 服务端不重采样，WAV 头解析拿到真实采样率就够。桌面客户端真实采样率仍待实测；补重采样步骤的触发条件不变。

**错误码表可以定案。** 本地服务的非 2xx 统一变成 Alma 的 502，摘要格式已量到；本地服务返回 200 时 `text` 必须是字符串，否则 Alma 静默返回空转写。

**恢复语义要在文档里写清楚。** `PUT /api/settings` 的合并只能覆盖键、不能删除键。插件停用后 `speechProviders` 里会留下一个 `openai-compatible: null`，读配置时 `null` 等同未配置，功能上等于没启用。设计里「原对象不存在时写 `null`」的写法与实测一致。

## 设置恢复与清理

- `whisper` 子树与原始完全一致：`enabled true`、`model small`、`language zh`、`provider dashscope`。
- `speechProviders.dashscope` 与原始完全一致，密钥未被改动。
- `speechProviders['openai-compatible']` 的值是 `null`。`PUT /api/settings` 的深合并只能覆盖键值、不能删除键，所以键本身留在设置里，值为 `null` 等同未配置。
- 桩进程已停止，23901 端口已释放。
- `GET /api/plugins` 是空数组，`~/.config/alma/plugins` 目录为空。
- 原始设置快照与全部桩日志留在 `%TEMP%\vg-spike2\`，仓库里只新增本报告。

## 未测项

- 桌面客户端真实录音路径下的音频格式、请求头与生效延迟。
- 桌面客户端的转写超时值。
- 超过 25MB 的音频请求。
- 插件端 Bearer 校验与 Alma 的端到端联调（本轮用桩返回 401 代替）。
- 并发转写时 Alma 的行为。
