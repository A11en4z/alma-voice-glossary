# Product Requirements

Use this as the short build-facing version of the PRD. Do not paste the entire PRD unless the project is complex.

## Users

- Primary user: Alma 桌面版（Windows）的中文重度语音输入用户。
- Main problem: Alma 现在的语音输入走百炼 `qwen3-asr-flash`，该模型不支持热词，中文里夹的专有名词被转写成同音字（`Magpie` 变 `make pie`、`Alma` 变 `LMA`），用户每次都要手动改错字。

## Must-Have Features

- 术语库文件 - 词条含术语、权重 1～5、超级热词开关与启用状态；每次转写请求前同步读盘，外部编辑器改完下一次口述即生效。
- 术语库面板与命令 - 新增、删除、停用、调整权重、导入、导出可用；导入损坏文件被拒绝，现有词库不被改写。
- 本地转写服务 - 插件在 `127.0.0.1:23901` 提供 `/audio/transcriptions` 与 `/healthz`，注入即时热词并把响应归一化成 `{"text": "...", "language": "zh"}`。
- 启用与停用命令 - 按「读密钥 → 绑端口 → 上游连通校验 → 存快照 → 写全局设置 → 回读确认」执行，任一步失败回滚到原设置；停用后 `whisper.provider` 回到启用前的值。
- 两档链路与显式失败 - 主链路遇网络错误、超时、5xx 或 400 降级一次；401、403、429 与其他 4xx 不降级；降级也失败返回非 2xx，不返回空文本。
- 状态栏四态 - 只显示 `术语库增强`、`直连降级（无热词）`、`未启用`、`错误：<原因>` 之一。
- 元数据日志 - 写 `~/.config/alma/voice-glossary/logs/voice-glossary.log`，记时间、音频时长、识别模型、档位、热词数量、耗时、token 数与错误码；不记音频、转写文本、词条内容与密钥。

## Nice-To-Have Features

- 词条搜索与排序
- 词条备注

## Out Of Scope

- 预编译词表同步、上下文增强、术语库自动学习、多设备同步、批量正则替换
- 非 Alma 平台支持、插件内调用本地 whisper、托管听写链路的个人词典
- 任何 OpenAI/GPT/Codex 相关服务

## Success Signals

- 固定测试音频 T1（`spikes/spike3/T1.wav`）启用增强转写 3 次，5 个目标写法全部命中；停用后 3 次，`祺元`、`洛柯`、`璇枢`、`Alma` 合计命中 0 次（实测基线 0/12）。
- 面板新增词条或外部改文件后，不重启 Alma 与插件，下一次口述即生效。
- 主链路可降级错误下仍返回非空文本并显示 `直连降级（无热词）`；降级也失败时返回明确错误。
- 停用命令或停用插件后语音输入恢复原设置并可用。
