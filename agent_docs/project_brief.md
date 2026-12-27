# Project Brief

## Product

- One-line vision: 让 Alma 语音输入按用户维护的本地术语库正确转写中文专有名词，`Magpie` 不再被写成 `make pie`。
- Target users: Alma 桌面版（Windows）的中文重度语音输入用户，口述里频繁出现产品名、项目代号与人名。
- Primary user outcome: 专有名词按术语库写法直接出现在输入框，用户不用再手动改错字。

## Scope

- Must ship:
  - 本地术语库文件 `~/.config/alma/voice-glossary/glossary.json`，词条含术语、权重、超级热词开关与启用状态。
  - Alma 内的术语库面板与命令，支持新增、删除、停用、调整权重、导入与导出。
  - 插件内本地转写服务（`127.0.0.1:23901`），把启用词条作为即时热词随请求发给 `qwen-audio-3.1-asr-flash`。
  - 启用与停用命令，含前置检查、设置快照与失败回滚。
  - 两档链路：术语库增强主链路，`qwen3-asr-flash` 直连降级一次。
  - 状态栏四态提示与元数据日志。
- Not in v1:
  - 预编译词表同步、上下文增强、术语库自动写入（候选词只推荐，用户勾选后才进词库）、多设备同步、批量正则替换、拼音近似替换、整句改写。
  - 非 Alma 平台支持、插件内调用本地 whisper、托管听写链路的个人词典。
  - 任何 OpenAI/GPT/Codex 相关服务。

## Principles

- Solve the user story before adding polish.
- Prefer boring, maintainable choices.
- Keep generated docs short and current.
- Verify user-visible work in the real product surface.

## AI Position

- AI is used for: 语音识别（增强走百炼 `qwen-audio-3.1-asr-flash` 加即时热词，降级走 `qwen3-asr-flash` 直连）与转写后的候选词提取（百炼文本模型，默认 `qwen-flash`）。
- AI is not used for: 词条自动写入（候选只推荐，用户勾选后才进词库）、拼音近似替换、整句改写、上下文增强、任何 OpenAI/GPT/Codex 服务；插件不注册 AI 工具。
- Human approval required for: 真实音频的付费转写、探针调用与真实文本模型调用；启用与停用命令由用户在 Alma 里执行，插件不自动切换全局语音设置。
