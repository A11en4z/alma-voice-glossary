# Code Patterns

Use this only for project-specific conventions. If a section is unknown, inspect the existing code before filling it in.

## Architecture

- Primary pattern: 技术设计固定的七个模块，文件与职责见 `docs/TechDesign-AlmaVoiceGlossary-MVP.md` 的组件边界表。
  - `main.ts` 生命周期、面板、命令、状态栏与启用停用流程
  - `server.ts` 本地转写服务与请求流水线
  - `upstream.ts` 两条链路的请求构造与响应文本提取
  - `glossary.ts` 术语库读盘、校验、截断、原子写、损坏备份、导入导出
  - `settings-bridge.ts` 全局设置读写、快照保存与恢复、脏指向判定
  - `state.ts` 状态栏四态、日志行写入与轮转、错误摘要脱敏
  - `constants.ts` 端口、路径、超时与上限
- 降级决策只放在 `server.ts` 的请求流水线里，`upstream.ts` 只发请求与解析响应，这样并发、超时与预算只有一处计算。
- `server.ts` 不读写全局设置、不写术语库；`settings-bridge.ts` 不做业务判断。
- Keep domain logic separate from UI/transport code.
- Reuse existing modules before creating new abstractions.

## Data And State

- Data fetching: 术语库每次请求前同步读盘、不缓存；设置请求超时 1500 毫秒，单次上游超时默认 9000 毫秒，整请求预算 15000 毫秒。
- Server state: 状态栏四态与并发槽位在进程内；`featureEnabled`、设置快照与本地 token 走插件私有设置；`whisper.*` 与 `speechProviders.*` 走 Alma 全局设置。
- Client state: 面板一次最多接收 500 条词条，用术语原文做键、不用数组下标，外部编辑后不会错位。
- Forms: 面板改动与导入共用一条串行写盘队列；写入前重新读盘比较 `(mtimeMs, size)`，与上次读到的不同就以磁盘最新内容为基重新合并。

## Errors And Validation

- Validate external inputs at boundaries.
- Return user-safe errors to the UI.
- Log developer context server-side.
- Do not swallow errors silently.

## Naming

- Files: 小写连字符（技术设计已定 `main.ts`、`settings-bridge.ts`）
- Components/classes: PascalCase
- Functions/variables: camelCase
- Env vars/constants: UPPER_SNAKE_CASE（`PORT`、`UPSTREAM_TIMEOUT_MS`、`ALMA_VOICE_GLOSSARY_UPSTREAM`）

## AI Tool Patterns

本项目没有 AI 工具与动作：模型只做语音识别，插件不声明 `tools:register`。
