# Testing

## Required Before Completion

- [ ] Relevant tests pass.
- [ ] Typecheck/build passes.
- [ ] User-visible changes are checked in a browser or device when applicable.
- [ ] No tests were skipped or weakened without human approval.
- [ ] Evidence is reported in the final response.

## Commands

- All tests: 尚未建立（实现落地后回填）
- Single test: 尚未建立（实现落地后回填）
- Typecheck: 尚未建立（实现落地后回填）
- Lint/format: 尚未建立（实现落地后回填）
- Build: 尚未建立（Alma 内置 Bun 编译，仓库内没有构建步骤）
- Browser/device check: 在 Alma 桌面端打开术语库面板人工核对
- 服务自检: `curl http://127.0.0.1:23901/healthz`（启用后才监听）
- 插件重载: `curl -fsS -X POST http://127.0.0.1:23001/api/plugins/refresh`
- 实测 3 结果汇总: `node spikes/spike3/analyze.mjs`、`node spikes/spike3/cost.mjs`（只读本机 `%TEMP%\vg-spike3\`，不联网）
- 实测 3 探针: `node spikes/spike3/probe.mjs <plan>`（付费，单轮累计上限 25 次，需老板同意）

## What To Test

| Change type | Minimum check |
|-------------|---------------|
| Pure logic | Unit test（词条校验、截断顺序、响应文本提取） |
| API/data flow | 用回环桩上游跑通请求流水线与降级分支 |
| UI behavior | Alma 桌面端打开面板人工核对 |
| Auth, billing, migrations, deployment | 人工审阅加定向测试（Bearer 校验、Origin 拒绝、设置快照与恢复） |
| AI/tool behavior | 固定测试音频 T1 的命中率与降级行为，加数据边界检查 |

验收判据以 `docs/PRD-AlmaVoiceGlossary-MVP.md` 的 11 条验收标准为准。固定测试音频是 `spikes/spike3/T1.wav`（9.075 秒，16 kHz 单声道 16 bit，朗读「帮我核对一下 Magpie 和 Alma 的配置，再通知祺元、洛柯和璇枢明天上午十点开会。」）。桩上游通过环境变量 `ALMA_VOICE_GLOSSARY_UPSTREAM` 指向回环地址，按请求体的 `model` 字段区分两条链路。

## AI Checks

- Direct prompt: 启用增强后用 T1 转写 3 次，5 个目标写法全部命中；停用后 3 次，`祺元`、`洛柯`、`璇枢`、`Alma` 合计命中 0 次（实测基线 0/12）。
- Bad/indirect prompt: 桩上游对 `qwen-audio-3.1-asr-flash` 返回 500、对 `qwen3-asr-flash` 返回 200 时，转写返回非空文本且状态栏显示 `直连降级（无热词）`；两条链路都返回 401 时，本地服务返回非 2xx 并记录错误码。
- Auth-required prompt: `Authorization` 缺失或不匹配返回 401，带 `Origin` 头返回 403；两者都不改状态栏，只记日志。
- Failure case: 上游超时或网络错误时降级一次；整请求预算耗尽返回 504；并发队列满返回 503。本地服务不能返回 200 加非字符串 `text`，Alma 会静默当成空转写。
- Tool/action check: 插件不注册 AI 工具。词条校验是唯一防线：超长词条、权重 100 与 0、2001 个词条都被上游返回 200，本地必须拒绝或截断。
- Data check: 把 `DASHSCOPE_API_KEY` 覆盖成哨兵字符串，跑一次成功与一次失败转写后，术语库文件、元数据日志、插件 logger 输出与服务端控制台日志里检索不到哨兵；日志里没有音频内容与转写文本。
