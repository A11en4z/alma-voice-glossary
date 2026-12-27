# 独立代码审查报告 —— Alma 语音术语库插件 v2 增量

- 审查对象：`git diff 731bda5..759d89a -- plugin/ tests/` 的全部改动，重点新增文件 `plugin/heard-fix.ts`、`plugin/candidates.ts`、`plugin/suggest.ts` 与 `tests/heard-fix.test.ts`、`tests/candidates.test.ts`、`tests/suggest.test.ts`
- 基线：`HEAD=759d89a`（父提交 `731bda5` 是 v2 设计文档）
- 审查日期：2026-12-27
- 审查者身份：独立审查者，未参与实现（v1 两轮审查报告见 `docs/review-implementation-AlmaVoiceGlossary.md`）

## 审查方法

静态通读 v2 全部新增与改动代码（`constants.ts` / `glossary.ts` / `state.ts` / `upstream.ts` / `server.ts` / `main.ts` / `panel.html` / `heard-fix.ts` / `candidates.ts` / `suggest.ts`），逐条对照 `docs/PRD-AlmaVoiceGlossary-MVP.md` 的「v2 增量」整节与 AC12–AC17、`docs/TechDesign-AlmaVoiceGlossary-MVP.md` 的「v2 增量设计」整节与常量表、`AGENTS.md` / `MEMORY.md` 的 v2 记录。除通读外，实际跑了下面这些检查（全部本地、回环、不联网、不计费、不写仓库）：

| 检查 | 结果 |
| --- | --- |
| `node --test tests/` | **187 项全部通过**（约 7.2 秒；v1 的 125 项语义未改，v2 新增 62 项） |
| 独立复现脚本 `D:\tmp\vg-v2-recheck\probe.mjs`（仓库外，直接导入 `plugin/*.ts`） | 29 组行为快照，见下文「独立复现结论」 |
| 变异测试（把仓库复制到 `D:\tmp\vg-v2-mut` 后改副本源码再跑测试，仓库未动） | 5 个变异里 4 个被抓、**1 个没被抓**（Minor 4） |
| 真实数据目录检查 | 未触碰 `~/.config/alma/voice-glossary/`；未启用插件、未改 Alma 设置、未调真实百炼 |

### 独立复现结论（与测试无关，自己跑出来的）

- **heard-fix**：`和信接口 → 核信接口` 命中；ASCII 整词边界（`xmake pie`、`make pie2` 不换，`make pie.`/`MAKE PIE`/`用make pie的配置` 换）；重叠最长优先（`和信接口` 压 `和信`）；一次扫描不二次替换（`和信 → 核信接口` 之后不再被 `核信 → 玄枢` 改写）；含非 ASCII 的写法大小写敏感。
- **heard 校验**：空串与空白项丢弃、等于术语的大小写变体丢弃、含控制字符/非字符串/非数组/9 项一律判违规。
- **真实响应形态端到端**：用 `output.choices[0].message.content` 是**字符串**（PRD 与实测确认的形态）的桩跑 `createSuggestRunner` → `status=ok`、`inputTokens=600`、`outputTokens=150`、`extractJsonArray` 正确取出候选。**这条路径代码是对的，但没有单测**（见 Minor 5）。
- **候选存储**：200 条上限淘汰最旧 `lastSeen`、`heard` 合并去重、`note` 保留先出现的非空值、加入已有词条时保留 `weight/superHot/enabled` 与未知字段（`remark`）。
- **术语库往返**：`mutateGlossary` 写 `heard` 时外部违规条目原样留盘；导出再导入 `heard` 不丢。

## 总体结论

**通过**。没有 Blocker，也没有 Major；有 5 条 Minor 与 8 条 Nit，都是可选的健壮性/可观测性/测试补强，不阻断 v2 的运行时验收（AC12–AC17 的真机验证）。

v2 的三块新逻辑（`heard` 精确替换、候选存储、候选提取）与设计逐条对得上：`heard` 没有进 `vocabulary`、不占 2000/50 额度、不影响词条校验表；替换只在响应路径上做一次、`fixed` 只记次数不记文本；候选提取在 `res.end` 回调之后异步触发、单飞、8 秒超时、`dispose` 中止，失败只写一行 `event=suggest`；候选文件只存六个字段、不含转写原文；跨词条冲突与忽略名单的口径清晰。v1 的安全边界（只绑 127.0.0.1、Origin 拒绝、Bearer 校验、25MB、密钥不落盘、日志字段脱敏）与 125 项既有测试语义未被破坏，`settings-bridge.ts`、`manifest.json`、`scripts/install.mjs` 零改动。

测试质量我做了变异验证（7 个变异）：6 个被新测试抓住——heard 规则排序反转、候选 200 条淘汰关掉、单次 5 条上限放宽、ASCII 整词边界关掉、`mergeCandidates` 的 `note` 改成后者覆盖、`candidateAdd` 的 `heard` 冲突检查删掉；**只有「`onTranscribed` 必须在响应写出之后触发」这一条没有任何测试能抓住**（把回调挪到 `sendJson` 之前，`server-pipeline` 29 项与 `main` 39 项全绿）。

## 阻断问题（Blocker）

无。

## 应修问题（Major）

无。

下面 Minor 4、Minor 5 虽然落在测试上，但对应的是设计里写死的契约（「响应写出之后才触发」）与实测确认的响应形态（`content` 是字符串），建议在进真机验收前顺手补掉，其余都是可选项。

## 建议（Minor）

### 1. 面板写入的 `note` 不按 PRD 截断到 60 个字符

- 位置：`plugin/main.ts:1019-1026`（`patch.note = message.note` 原样交给 `patchEntry`）、`plugin/glossary.ts:574-579`（`patchEntry` 只 `trim()`，不 `slice`）。
- 原因：PRD 词条校验表「说明 `note`」行写的是「读盘不校验、原样保留；**面板与候选写入时截断到 60 个字符**」。候选路径是截断的（`candidates.ts:49-53` `clampNote`、`suggest.ts:178`，两处都截），面板 `update{note}` 这条不截。我实测 `patchEntry([...], "核信接口", { note: "说".repeat(80) })[0].note.length === 80`。当前 `panel.html` 不发送 `note`，所以只有直接构造面板消息才触发；而且下一次读盘/写盘时 `normalizeEntry`（`glossary.ts:194`）会把它截回 60，属于潜伏不一致。
- 建议修法：在 `patchEntry` 的 `note` 分支加一次 `NOTE_MAX_CHARS` 截断（`note.length > NOTE_MAX_CHARS ? note.slice(0, NOTE_MAX_CHARS) : note`），与 `normalizeEntry` 用同一个常量；如果想彻底收口，就把截断抽成 `clampNote` 导出后三处共用。

### 2. 两个开关的持久化失败被静默吞掉，面板仍回「已开启/已关闭」

- 位置：`plugin/main.ts:1158-1175`（`await writePrivate(SETTING_SUGGEST_ENABLED, suggestEnabled);` 与 `SETTING_HEARD_FIX_ENABLED` 都没看返回值）；`writePrivate` 在 `plugin/main.ts:305-313` 失败时只 `safeLog` 并返回 `false`。
- 原因：`context.settings.update` 抛错时内存里的开关已经改了、反馈文字又是成功，插件刷新后退回旧值，用户会以为设置没保存或者开关坏了。同类问题 v1 在 `featureEnabled` 上也被忽略，但那是内部状态；这两个是面板上用户直接点的开关。
- 建议修法：`const ok = await writePrivate(...)`，`ok === false` 时把内存值回滚并把反馈改成 `postPanelFeedback(false, "开关没能保存，请重试")`。

### 3. 歧义判断把停用词条也算进去，超出 PRD / TechDesign 的字面口径，且 `skipped` 不可观测

- 位置：`plugin/heard-fix.ts:35-50`（`declarations` 收集**全部**词条的 `heard`，不看 `enabled`）、`plugin/heard-fix.ts:69-72`（`declarations.get(heardKey)?.size > 1` 就剔除）；`plugin/server.ts:581/598/712`（`buildHeardFixRules` 的返回值里 `skipped` 没有任何地方用，转写日志只加了 `fixed`）。
- 原因：PRD「易听成写法」写的是「**只替换启用词条的 `heard`，停用词条不参与**」，TechDesign「文本纠正」第 2 步也是「收集每个**启用**词条的 `heard` 项」，第 4 步的歧义只在收集到的规则里判。现在的实现让「启用词条 A 的写法」被「停用词条 B 的同一写法」压掉（我实测：`A: 核信接口/heard 和信接口` + `B(停用): 河信接口/heard 和信接口` → 规则数 0）。这是更保守的一侧（不会误改），`MEMORY.md` 也记录成了有意决定，但它：① 与 PRD 字面冲突；② 用户完全看不到原因——`skipped` 既没进日志也没有面板提示，代码注释 `heard-fix.ts:20` 却写着「只给日志与测试看」。
- 影响面有限：正常面板/候选写入都会被 `checkHeardSubmission` 拦住，只有导入或外部编辑才会造出跨词条重复写法。
- 建议修法（二选一，不必改行为也可以）：
  1. 保持现在的保守行为，但把 TechDesign「文本纠正」第 4 步补一句「歧义判断包含停用词条的声明」，并在转写日志里加一个 `heardSkipped`（或在 `fixed` 旁边加 `heardRules`）字段，让用户/验收能看出规则被压掉；顺手修掉 `heard-fix.ts:20` 那条与事实不符的注释。
  2. 或者按 PRD 字面只统计启用词条（`declarations` 只在 `enabled === true` 时收集），把停用词条真正的「不参与」贯彻到底。

### 4. 「`onTranscribed` 在响应写出之后触发」没有任何测试能抓住

- 位置：`plugin/server.ts:734-746`（正确实现是 `sendJson(res, 200, ..., { onSent: notifyTranscribed })`，`sendJson` 在 `server.ts:308` 用 `res.end(payload, cb)` 回调）；相关测试 `tests/server-pipeline.test.ts:904-923`（只断言「触发了、只触发一次」）、`tests/main.test.ts` 的 AC16 计时断言（只断言「转写不等候选提取」）。
- 证据（变异测试）：我把 `server.ts` 里的 `sendJson(..., { onSent: notifyTranscribed })` 改成同步的 `notifyTranscribed(); sendJson(...)`（即在**响应路径上**调用回调），`node --test tests/server-pipeline.test.ts` **29 项全绿**，`node --test tests/main.test.ts` **39 项全绿**。原因是 `main.ts:715` 的 `handleTranscribed` 在第一个 `await` 之前只做几次同步动作（`apiKey` 判空、`resolveUpstream()`、`readGlossary()` 读一次盘），毫秒级，`< 2000ms` 的计时断言不可能失败。
- 原因：设计写死的契约（「`respondSuccess` 在 `sendJson` 之后调用它」「候选提取不在响应路径上等待模型」）目前只靠代码自觉。将来有人为了「让候选更快出现」把它挪到 `sendJson` 之前，测试不会有任何反应，而同步读盘/校验会真的加到语音输入延迟上。
- 建议修法：在 `tests/server-pipeline.test.ts` 加一条可观测断言，例如桩上游收到文本生成请求的时刻必须晚于客户端 `fetch` 拿到 200 响应体的时刻（两边各记 `Date.now()` 与序号），或在 `onTranscribed` 里断言 `res.writableEnded === true`（把 `res` 通过闭包暴露给测试）。

### 5. `suggest` 的测试用数组形态 `content`，真实响应是字符串，这条分支没有覆盖

- 位置：生产代码 `plugin/upstream.ts:291`（`if (typeof content === "string" && content !== "") return content;`）；测试 `tests/suggest.test.ts:229-236`、`tests/main.test.ts` 桩（`output: { choices: [{ message: { content: [{ text: ... }] } }] }`）都只发**数组**形态。
- 原因：PRD 与 `MEMORY.md` 都记录了真实 `qwen-flash` 返回的 `output.choices[0].message.content` 是**字符串**、不是数组。`extractText` 的字符串分支是 v1 为降级链路写的、被 v1 测试覆盖过，但 v2 的 `suggest` 链路一次都没用它跑过断言；如果将来有人改动 `extractText` 的 choices 分支（比如只保留数组分支），v2 的 187 项测试与假桩全绿，真机 AC14 直接失败。
- 证据：我用独立脚本把桩改成字符串 `content`，`createSuggestRunner` → `extractJsonArray` → `validateSuggestItems` 全链路正常（见「独立复现结论」），说明代码没问题、是测试缺口。
- 建议修法：把 `tests/suggest.test.ts:229` 那条主用例的桩响应直接改成字符串形态（与文档一致），数组形态另留一条兼容用例；`tests/main.test.ts` 的 `startUpstreamStub` 也可以加一个开关两种都发。

## 建议（Nit）

1. **同一批候选里两个不同名字可以带同一个 `heard`，到「加入所选」时才整批被拒**。`plugin/suggest.ts:157-232` 的 `validateSuggestItems` 只按 `name` 去重，不做跨项 `heard` 去重；`plugin/main.ts:1099-1111` 的逐条 `checkHeardSubmission` 会因此拒绝第二批，用户看到的是「加入失败：候选「河信接口」易听成写法「和信接口」已被词条「核信接口」声明」，从提示里很难知道「取消勾选一条就行」。我实测确认了这条链路（两个候选都留在 `validateSuggestItems` 的返回里，第二条被 `checkHeardSubmission` 拒绝）。建议在校验阶段就按 `termKey(heard)` 跨项去一次重，把冲突项丢掉而不是留到加入时炸。
2. **`candidateAdd` 的冲突检查在写队列外，`add` 的重复检查在 mutator 内**（`plugin/main.ts:1099-1111` vs `plugin/main.ts:956-965`）。两个并发提交理论上能同时通过检查，落到文件里就是两条词条共享同一 `heard`；后果由 `buildHeardFixRules` 兜底成「两条都不生效」，不会产生错误输出。建议把冲突检查也挪进 mutator 里，与 `add` 同口径。
3. **`candidateAdd` 的 `added/updated` 计数在 mutator 内累加**（`plugin/main.ts:1109-1128`），`mutateGlossary` 因为 `JSON.stringify(next) === JSON.stringify(current)` 跳过写盘时，反馈仍会显示「新增 0 条，补充已有词条 1 条」。低风险，可在计数前比较。
4. **面板 `heard` 的回填不可逆**（`plugin/panel.html:375` `heardInput.value = heard.join("、")`；`splitHeard` 在 `panel.html:297-304`）。`validateTerm` 允许 `、` `,` `;` `|` 出现在写法里，这种 `heard` 回填后再触发 `change` 会被切成多项。建议展示用 `、` 拼接、编辑框用 `，` 或改用逐项输入。
5. **`dispose` 之后仍可能写一行 suggest 日志**（`plugin/main.ts:715-716` 只在入口判 `disposed`，`await suggestRunner.run(...)` 之后的 `logSuggest` 没有二次判断；`abort()` 之后 `outcome.status !== "ok"` 会走到 `logSuggest`）。不影响隐私与数据一致性，只是多一行「aborted」。
6. **候选文件损坏时面板不提示**（`plugin/main.ts:785-799` 已经把 `corrupt` 放进面板状态，`plugin/panel.html:450-505` 的 `renderState` 完全没用它）。此时 `candidates.json` 已被改名为 `candidates.corrupt-*.json`，面板只显示「没有新的候选词」。建议复用词条损坏横幅的样式提示一句。
7. **文档与实现的两处不一致**：
   - `docs/TechDesign-AlmaVoiceGlossary-MVP.md:423` 仍写「主链路与降级链路都改用它作为端点」「只允许回环桩的裸 origin」，而 v2 实现是「裸 origin + 插件自己追加两条标准路径」（`plugin/upstream.ts:45-52`、`plugin/constants.ts:71-74`）。`AGENTS.md` 已更新，TechDesign 正文没同步。
   - `docs/acceptance-AlmaVoiceGlossary.md:271` 的桩指令还是 `ALMA_VOICE_GLOSSARY_UPSTREAM=http://127.0.0.1:<port>`，没提「桩要按 `/aigc/multimodal-generation/generation` 与 `/aigc/text-generation/generation` 分流」；下一阶段跑 AC4/AC14 的桩会踩这个坑。
8. **两个开关的读盘判定是 `!== false`**（`plugin/main.ts:1197-1198`）：私有设置里若被写成字符串 `"false"`（手改或旧版本），会被当成 `true`。目前只写布尔值，可接受，记录一下。

## 逐条对照 v2 验收标准（AC12–AC17）

| AC | 实现现状 | 证据 |
| --- | --- | --- |
| **AC12** 词条 `heard` 面板显示、导出导入、旧格式兼容、改写与拒绝 | **已实现且有单测**（面板 DOM 未测，见「需运行时验收」） | `glossary.ts:60-83`（`normalizeHeard` 口径：trim、丢空串、丢等于术语的项、按 `termKey` 去重、超 8 项违规）、`glossary.ts:175-198`（旧文件不注入空字段）、`main.ts:842-846`（面板状态带 `heard`/`note`）、`main.ts:883-889` 的 `parseHeardInput` → `normalizeHeard`，在 `main.ts:945`（add）与 `main.ts:1006`（update）整次拒绝；`panel.html:361-381`（有 `heard` 才渲染「可能被识别成：xxx、yyy」）；测试 `glossary.test.ts` 新增 8 项、`main.test.ts:1351-1413`、`heard-fix.test.ts` 的 2g–2m 与我自己的复现脚本 |
| **AC13** 易听成纠正与开关 | **已实现且有单测**（真机 ASR 输出上的命中率待验收） | `heard-fix.ts:34-120`（规则构建 + 一次扫描，中文子串、ASCII 整词边界大小写不敏感、最长优先、不二次替换）、`server.ts:712-713/733`（主链路与降级都走 `applyHeardFix`，日志加 `fixed`）、`server.ts:598`（开关关掉不建规则）、`main.ts:1197-1198/1167-1171`（默认开、持久化）；测试 `heard-fix.test.ts` 10 项、`server-pipeline.test.ts` 新增 5 项、`main.test.ts`（开关关掉后文本原样返回） |
| **AC14** 候选推荐与面板候选区 | **已实现且有单测**（真机一次成功提取与面板渲染待验收） | `suggest.ts:34-232`（提示词/请求体/解析/校验）、`main.ts:715-783`（异步编排、写候选文件、`event=suggest`、推面板）、`main.ts:1077-1175`（`candidateAdd`/`candidateDismiss`/两个开关）、`panel.html:387-441`（候选区、默认勾选有 `heard` 的、按钮文案）；测试 `suggest.test.ts` 14 项、`candidates.test.ts` 12 项、`main.test.ts:1414-1576`（端到端：桩候选 → 面板状态 → 加入 → 下次转写 `vocabulary` 含该术语 → 忽略后不再推荐） |
| **AC15** 候选隐私 | **已实现且有单测**（错误响应体未断言；真实模型的 `note` 是否回带原文待验收） | `main.ts:698-791`（日志只有元数据、`outcome.rawText` 不落盘）、`candidates.ts:17-25/148-151`（结构只含六个字段）、`state.ts:101-133`（`suggestLogRecord` 脱敏）；测试 `main.test.ts:1678-1702`（候选文件/日志/logger 里检索不到原文特征词与密钥，候选文件没有 `text` 字段）、`state.test.ts` 的 `suggestLogRecord` 脱敏用例 |
| **AC16** 候选失败不影响主链路、开关关闭不发请求 | **已实现且有单测**（真机超时行为待验收） | `server.ts:734-746`（回调在 `res.end` 之后、异常吞掉）、`main.ts:715-716`（`disposed`/开关判定）、`suggest.ts:236-343`（单飞、8 秒超时、abort、失败分类）；测试 `main.test.ts:1577-1648`（500 / 非法 JSON / 超时三态下转写仍 200、状态栏不变、不弹通知、日志多一行 `event=suggest`）、`main.test.ts:1615-1648`（关掉后桩收不到文本生成请求、不写日志） |
| **AC17** 上限、去重、忽略 | **已实现且有单测** | `suggest.ts:194-200`（单次 5 条按出现顺序截断）、`candidates.ts:167-219`（`count` 累加、`heard` 合并去重、`note` 保留先出现的非空值、`firstSeen` 最早、`lastSeen` 最新、超 200 淘汰最旧）、`candidates.ts:250-330`（忽略名单按 `termKey` 判重、写盘去重）；测试 `candidates.test.ts` 3 项 + `suggest.test.ts` 2 项 + `main.test.ts`（忽略后不推荐） |

「不做」清单也核过：候选不自动写词库（只有面板 `candidateAdd` 写）、不做拼音近似与整句改写、纯文本导入不带 `heard`（`glossary.ts:643` 生成的行没有 `heard` 字段）、`heard` 不进 `vocabulary` 也不占 2000/50（`glossary.test.ts` 的 `buildVocabulary` 用例 + 我自己的复现）。

## 未能静态确认、需要运行时验收的点

1. **面板 DOM 行为**（v1 与 v2 都没有 DOM 测试）：`heard` 行是否按设计渲染（无 `heard` 时只剩一个空输入框、没有「可能被识别成」文字）、候选勾选默认值、按钮文案与禁用态、两个开关的勾选回显、`join("、")` 回填后直接失焦不会误发 `change`。
2. **一次真实的 `qwen-flash` 候选提取**（AC14 的付费部分）：插件链路的真实响应、耗时、`result_format: "message"` 的 `usage` 字段是否按设计进日志（`inputTokens`/`outputTokens`）、单价折算。
3. **真实模型返回的 `note` 是否会回带转写原文片段**（AC15 的例外只写了候选自身的 `name` 与 `heard`；`note` 最长 60 字符，由模型生成，插件无法完全约束）。真机验收时应拿 T1 音频的实际返回值抽查 `candidates.json`。
4. **`ALMA_VOICE_GLOSSARY_UPSTREAM` 在真实 Alma 进程里的新形态**：裸 origin + 插件追加路径。AC4 的桩脚本要按路径分流（识别 `/aigc/multimodal-generation/generation`、候选提取 `/aigc/text-generation/generation`），否则 v2 的 AC14 桩测会打不到候选链路。
5. **真机 `dispose` 是否能及时中止在途提取**（单测用 8 秒挂起的桩验证过 `dispose` 亚秒返回、桩侧连接被关闭，见 `main.test.ts:1703-1717`；真实客户端的连接行为未验）。
6. **中文 `heard` 在真实 ASR 输出上的命中率**（AC13 只用桩文本验证了替换语义，真实识别输出里错写的形态要实测确认）。
7. **AC1–AC11 的既有结论是否被 v2 影响**：v2 只改了转写成功后的文本与新增一条异步文本模型调用，理论上不影响识别链路；但 AC4/AC9 的哨兵要用新桩形态重跑一次才完整。
