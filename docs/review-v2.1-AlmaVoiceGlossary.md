# 独立代码审查报告 —— Alma 语音术语库插件 v2.1 增量（候选词条收紧，快审）

- 审查对象：`git diff 80df0ad..8e04a92 -- plugin/ tests/ docs/ AGENTS.md` 的全部改动，即 `plugin/suggest.ts`、`plugin/candidates.ts`、`plugin/main.ts`、`plugin/panel.html`、`plugin/constants.ts` 与对应测试；设计侧看 `80df0ad` 对 `docs/PRD-AlmaVoiceGlossary-MVP.md`、`docs/TechDesign-AlmaVoiceGlossary-MVP.md`、`AGENTS.md` 的改动
- 基线：`HEAD=8e04a92`（父提交 `80df0ad` 是 v2.1 设计文档）
- 审查日期：2026-12-27
- 审查者身份：独立审查者，未参与实现（v1 两轮审查见 `docs/review-implementation-AlmaVoiceGlossary.md`，v2 审查见 `docs/review-v2-AlmaVoiceGlossary.md`）
- 性质：小改快审。只判定"这次改动是否按设计落地、有没有修出新问题、回归有没有被破坏"，不重复 v1/v2 已定案的问题

## 审查方法

静态通读改动后的 `plugin/suggest.ts`（全文 378 行）、`plugin/candidates.ts`（新增 `selectPanelCandidates` 及其上下文）、`plugin/main.ts` 的候选编排与面板状态两处、`plugin/panel.html` 候选区静态结构与 `renderState`/`candidateRow`，逐条对照 PRD「v2 增量」的候选推荐段与 AC14/AC17、TechDesign v2 的「提示词要点」「解析」「候选存储」「面板」与常量表、AGENTS.md 的 v2.1 Gotchas。除通读外实际跑了下面这些检查（全部本地、回环、不计费、不写仓库、不改 Alma）：

| 检查 | 结果 |
| --- | --- |
| `node --test tests/` | **208 项全部通过**（约 7.3 秒，10 个测试文件；v2 的 202 项无删除，新增 6 项：`candidates` +3、`suggest` +2、`main` +1） |
| 独立探针 `D:\tmp\vg-v21-review\probe*.mjs`（仓库外，直接导入 `plugin/*.ts`） | 14 组边界行为快照，见下 |
| 变异测试（把 `plugin/` 与 `tests/` 复制到 `D:\tmp\vg-v21-review\mut` 后改**副本**源码再跑 `candidates`+`suggest`+`main` 三个文件，仓库未动） | **11 个变异全部被现有测试抓住**（见下表），新测试不是空转 |
| 真实数据目录只读核对 | `~/.config/alma/voice-glossary/` 现存 `glossary.json`（242B）、`glossary-dismissed.json`（74B）、`exports/`、`logs/`，**`candidates.json` 已按设计删除**；跑完单测后日志 `voice-glossary.log` 的 mtime 仍为 23:37:33（早于本次运行），测试没碰真实数据目录 |
| 已安装副本核对 | `~/.config/alma/plugins/voice-glossary/` 的 `suggest.ts`、`candidates.ts`、`panel.html` 与仓库**逐字节一致**（`diff -q` 无输出），装的是 v2.1 |
| 改动范围核对 | 本 commit 只动 11 个文件（3 个文档 + 5 个插件源文件 + 3 个测试文件）；`manifest.json`、`settings-bridge.ts`、`glossary.ts`、`server.ts`、`state.ts`、`upstream.ts`、`heard-fix.ts`、`scripts/install.mjs` **零改动**；工作区干净 |

### 变异测试明细（11/11 被抓）

| # | 变异（改副本源码） | 结果 |
| --- | --- | --- |
| M1 | `candidates.ts` 门槛 `count >= minCount` → `>` | fail 3（边界用例抓住） |
| M2 | 去掉 `hasHeard \|\|`（`heard` 直通） | fail 3 |
| M3 | 去掉非词库候选的 `!appearsInText(name)` 丢弃 | fail 3 |
| M4 | 非词库候选保留模型给的 `heard`（`let heard = usableHeard.slice()`） | fail 1 |
| M5 | 去掉「`heard` 含 `name` 本身」的过滤 | fail 1 |
| M6 | `appearsInText` 取消大小写折叠 | fail 2 |
| M7 | `main.ts` 传 `text: ""`（不传真实文本） | fail 6（编排层端到端用例抓住） |
| M8 | `pending += 1` → `+= 0` | fail 4 |
| M9 | 提示词去掉排除清单整句 | fail 1 |
| M10 | 去掉 `heard` 必须在文本里出现的过滤 | fail 1 |
| M11 | `heard` 非空优先的排序反转 | fail 2 |

### 独立探针结论（与测试无关，自己跑出来的）

- **门槛与排序**：`count` 2/3/1+`heard` 三条 → 达标 2 条（`heard` 非空在前，再 `count` 降序），`pending=1`；门槛参数化（`minCount=10`）只留 `heard` 非空的两条，`pending=3`；空列表返回 `{entries:[],shown:0,pending:0}`。
- **文本校验**：候选名只有出现在文本里才保留（非词库）；`name` 在第 2000 字符内通过、第 2001 字符起丢弃（与 `clampSuggestText` 同口径）；大小写折叠生效（`MAGPIE` 命中 `magpie`）；词库术语的 `name` 不在文本里但 `heard` 在文本里 → 保留且 `name` 用词库写法；`heard` 含 `name` → 丢该项；`heard` 已在词库 `heardKeys` 里 → 整条丢；`heard` 非数组 → 按空数组（词库术语 → 整条丢）。
- **同批同名**：三条同名候选合并成 1 条（`count` 只会 +1）。
- **两处边角**：`selectPanelCandidates` 传入 ≥2 条缺 `heard` 的条目会抛 `TypeError`（Minor 2）；不传 `text` 时所有候选都被丢弃，连词库术语那条也返回空（Minor 1）。
- **隐藏口径**：`existing` 不看 `enabled`，停用词条同样算「已在词库」，它的错写会直通门槛（Nit 4）。

## 总体结论

**通过**。没有 Blocker，也没有 Major；有 4 条 Minor 与 8 条 Nit，全部是健壮性/可观测性/文档口径层面的可选补强，**不阻断 v2.1 的运行时验收**。

这次小改的实现与设计逐条对得上：

- **提示词收紧**（`suggest.ts:22-36`）：范围写死为「专有名词、人名、地名、产品名、项目代号与行业内部术语」（`:25`），排除清单逐项列出常见词、通用技术词、界面常用名词（按钮/页面/列表/看板/图表/清单/弹窗/抽屉/术语库/候选词条/录音/转写）、日常动词形容词、以及「这段文本里已经写对、不靠术语库也能识别对的词」（`:26`），并有「拿不准就不提，宁可一条都不给」（`:27`）。与 PRD「提示词的排除口径」与 TechDesign「提示词要点」同一句话，一个不落。
- **硬规则**（`suggest.ts:150-232`）：`name` 必须通过 `validateTerm` 且出现在发给模型的同一段截断文本里（词库术语的错写例外，`:197-207`）；`heard` 每项必须通过 `validateTerm`、去重、剔除等于/包含 `name` 的项（`:188-194`）、剔除文本里没出现的项；**词库里没有的词一律丢掉模型给的 `heard`**（`heard` 保持 `:196` 的空数组）；`existing` 命中时只保留词库还没有、且没被别的候选声明过的写法，`name` 用词库写法（`:199-203`、`:230`）。顺序与设计一致（先校验、再丢弃、再合并同名、再截断到 5 条）。
- **门槛**（`constants.ts:91` `CANDIDATE_MIN_COUNT = 3`、`candidates.ts:223-244`）：唯一过滤点 `selectPanelCandidates`，`count >= minCount` 或 `heard` 非空，`heard` 非空在前 → `count` 降序 → `termKey(name)` 升序；未达标计入 `pending` 且**不改动候选文件**（`pending` 只在返回结构里数数，原地条目不删不写）。`main.ts:803-823` 下发 `total` / `shown` / `pending` / `minCount`，`entries` 只含达标候选，`total = shown + pending`。
- **面板**（`panel.html:238-241`、`:538-551`）：标题右侧「共 N 条达标」，卡片底部按 `minCount`/`pending` 拼门槛与待达标条数，空态区分「暂时没有达到门槛的候选词（M 条出现不足 3 次）」与「没有新的候选词」，全部走 `textContent`，无 `innerHTML`/`insertAdjacentHTML`（全文 grep 为 0），配色仍只用既有 `--alma-*` 变量。
- **越界与隐私**：`heard` 仍不进 `vocabulary`（`glossary.ts:275-277` 只看 `term` 与 `weight`），2000/50 额度与词条校验表未被绕过；候选文件仍只有 `name`/`note`/`heard`/`count`/`firstSeen`/`lastSeen` 六个字段；本轮没有给任何日志、错误响应、面板消息新增转写文本字段（`main.ts:791` 仍只记 `candidates`/`merged` 计数）。
- **回归**：v2 的 5 个旧用例按新口径改写，我逐个核对过改法——每一处都是被收紧的口径逼出来的必要调整，没有一处是"为了让测试通过而放宽断言"（详见下面「旧用例改写是否合理」一节）。

## 阻断问题（Blocker）

无。

## 应修问题（Major）

无。

## 建议（Minor）

### 1. `validateSuggestItems` 的 `text` 做成可选参数，漏传时**静默丢弃全部候选**

- 位置：`plugin/suggest.ts:112`（`text?: string`）、`:155`（`options.text ?? ""`）、`:158`（空串下 `appearsInText` 恒 false）。
- 原因：设计写的是「`validateSuggestItems` 增一个 `text` 入参」，实现成了可选。漏传时 `foldedText` 是空串，于是非词库候选全被 `:204` 丢掉；**连词库术语那条也保不住**——它的 `heard` 全被 `:193` 的 `appearsInText` 过滤掉，`:203` 判定 `heard.length === 0` 再丢掉。我实测：`validateSuggestItems([{name:"核信接口",heard:[]}])` → `[]`；`validateSuggestItems([{name:"核信接口",heard:["和信接口"]}], {existing:[{term:"核信接口",heard:[]}]})` → 也是 `[]`。也就是说漏传 `text` 的唯一表现是「模型什么都没提」，日志会写 `errorCode=empty`，看着像模型不给，实际是调用方漏参。
- 现有风险：唯一的生产调用点 `plugin/main.ts:760-765` 传了 `text: info.text`；`tests/suggest.test.ts` 的 6 处调用也都显式传了。所以不是现网缺陷，是接口设计。我只用变异 M7 验证过：把 `main.ts` 那句改成 `text: ""` 会让 6 个用例失败，说明现有测试守得住当前接线。
- 建议修法：把 `text` 改成必填（`text: string`），`options` 不再有默认值 `= {}`；或者保留可选但在 `options.text === undefined` 时 `throw new Error("validateSuggestItems 需要 text")`。两种都不会改动现有用例（都已传参），但能把"漏传 = 静默全丢"变成编译期或立刻可见的错误。

### 2. `comparePanelCandidates` 没做 `heard` 防护，与同一函数里的过滤口径自相矛盾

- 位置：`plugin/candidates.ts:227`（过滤用 `Array.isArray(candidate.heard) && candidate.heard.length > 0`）与 `:236-237`（排序直接 `a.heard.length`）。
- 原因：作者在过滤那一行明显想容忍 `heard` 缺失，但排序那一行没做同样处理。我实测：`[{name:"x",count:5},{name:"y",count:6}]` 这类条目一进 `selectPanelCandidates` 就抛 `TypeError: Cannot read properties of undefined (reading 'length')`（单条不抛，因为 `Array#sort` 只有一个元素时不调比较器）。
- 现有风险：生产路径的条目全部来自 `loadCandidates → normalizeCandidate`（`candidates.ts:67` 一定给出 `heard` 数组），所以面板不会炸。但 `selectPanelCandidates` 是导出的纯函数，`PanelCandidates` 类型也是导出的；单测若构造不带 `heard` 的条目（`candidate()` 帮手有默认值所以现在是 `[]`）就会踩到。
- 建议修法：让排序用与过滤相同的判定，例如在 `selectPanelCandidates` 里先 `const heardOk = (c: Candidate) => Array.isArray(c.heard) && c.heard.length > 0;`，把 `passed.sort` 的比较器改成闭包读取同一个判定，或者在 `comparePanelCandidates` 里写 `const aHeard = Array.isArray(a.heard) && a.heard.length > 0 ? 0 : 1;`。一行改动，语义不变。

### 3. 提示词第 1 条与第 3 条字面冲突，且没写「词库里没有的词 `heard` 给空数组」

- 位置：`plugin/suggest.ts:29`（「1. name 用这段文本里实际出现的写法，必须是这段文本里有的词」）vs `:31`（「3. …这时 name 用**术语库里的写法**，heard 填这段文本里的错写」）；实现侧的口径在 `:197-207`。
- 原因：词库术语被听错的那种情形，术语库里的写法按定义**不在**这段文本里。两条规则字面冲突，模型可能按第 1 条把这种候选直接过滤掉；而这恰好是 v2.1 里**唯一能直通 3 次门槛**的候选来源（`candidates.ts:228` 的 `hasHeard`）。同理，`:30` 让所有候选都尽量填 `heard`，`:35` 的 JSON 示例给的就是一条带非空 `heard` 的样本，但 `:196`/`:204-207` 只采信词库术语的 `heard`——模型为非词库新词生成的 `heard` 会被静默丢弃，白花 output tokens，候选卡上也永远看不到「可能识别成」。
- 现有风险：不影响任何判据（AC14 的 `heard` 直通判据用桩直接构造 `name`=词库术语），只影响真实召回与 token 成本。另外这两句是从 TechDesign「提示词要点」原样抄下来的，设计侧同样要改。
- 建议修法：第 1 条改成「1. name 用这段文本里实际出现的写法；词库里的术语被听错时用术语库里的写法（见第 3 条）」，第 2 条末尾补「词库里没有的词 heard 给空数组」，第 6 条的示例改成两条（一条普通新词 `heard: []`，一条词库术语带错写），或至少在示例旁注明 `heard` 只在词库术语被听错时给。与设计文档同步。**这条是可选项**：不改也能跑，改了是提示词质量。

### 4. 文档口径的 5 条待同步点（我核对时找到的，逐条给轻重）

> 实现者说列了 5 条待同步点，但没有落到仓库里（`MEMORY.md` 与 commit message 都没有）。下面是我自己核出来的清单，按"要不要紧"排序。结论：**没有一条指向代码缺陷，都不必阻断验收**；但第 3 条（acceptance 文档过期）要在 v2.1 真机验收时一并改写，否则验收会拿 v2 的旧判据对照，第 5 条建议在下次动文档时补上。

| # | 待同步点 | 严重程度 | 裁定 |
| --- | --- | --- | --- |
| 1 | `TechDesign:617` 写「`tests/main.test.ts` 追加 …同一段文本里重复出现只加一次」，但该断言实际在 `tests/suggest.test.ts:156`（validate 层的同名合并，我实测三条同名 → 1 条）；`main.test.ts` 里**没有 `count` 级的"同一段只加一次"断言**，只有跨转写累加（`:1482` `count` 2、`:1500` `count` 3） | Nit | 文档口径校正即可。要更严格就在 `main.test.ts` 的 AC14 用例里让桩一次返回两条同名、断言 `count` 只涨 1 |
| 2 | `PRD:185` 与 `TechDesign:713` 的 `Next stage` 仍写「v2.1 需求与设计已写完，待实现」 | Nit | 过时，收尾时改 |
| 3 | `docs/acceptance-AlmaVoiceGlossary.md:388` / `:458` 记录的候选态（`candidates{total,shown,corrupt,reason,entries}`，无 `pending`/`minCount`，`count=1` 就直接显示）是 **v2 口径**，v2.1 下已不成立 | 文档过期（不改代码） | **必须**在 v2.1 真机验收时重跑并改写这几行，否则验收会拿着过期判据对照 |
| 4 | PRD「提示词」段与 TechDesign「提示词要点」与实现的三处小落差（规则 1 的例外、`heard` 空数组、示例）——见 Minor 3 | Minor | 与 Minor 3 一起改 |
| 5 | PRD / TechDesign 都没写：① `existing` 用的是**全部**合法词条（含停用，`main.ts:735` + `:762`）；② 旧版 `candidates.json` 里遗留的 `heard` 会照样直通门槛（`candidates.ts:227` 只判非空） | Minor | 建议在 TechDesign「候选存储」补两句，把这两条口径记死（详见 Nit 3、Nit 4） |

## 建议（Nit）

1. **`shown` 不封顶而 `entries` 封顶**（`plugin/main.ts:809` vs `:815`）。`shown = selected.shown`，`entries` 又 `.slice(0, CANDIDATES_MAX)`。外部编辑器把候选文件写到 300 条且全部达标时，面板会写「共 300 条达标」却只渲染 200 条（我实测 `shown=300, entries=200`）。正常写盘路径把总数压在 200 以内（`mergeCandidates` 淘汰），属边角。修法：`shown: Math.min(selected.shown, CANDIDATES_MAX)`，或先切片再数。
2. **ASCII 候选名是纯子串匹配，且只折叠半角 A–Z**（`plugin/suggest.ts:156-159` + `glossary.ts:54-56`）。`name: "mail"` 能靠文本里的 `Mailchimp` 通过（我实测），全角 `ＡＬＭＡ` 不会折叠成 `alma`。这是 TechDesign:553 明写的口径（「用 `asciiLower` 折叠大小写后做子串包含」），3 次门槛也会压掉偶发命中，记一笔即可；要更严可以对纯 ASCII 的 `name` 用整词边界（与 `heard-fix.ts` 的 ASCII 规则同源）。
3. **旧 `candidates.json` 的升级路径**（`plugin/candidates.ts:227`）。本机文件已按设计删掉（我已核对 `~/.config/alma/voice-glossary/` 里没有 `candidates.json`）。但换机、或从备份恢复一份 v2 年代的候选文件时，里面遗留的 `heard`（可能就是整句）会照样直通门槛并显示——`selectPanelCandidates` 只判 `heard` 非空，不校验它是不是属于这个词库术语。修法可选：`loadCandidates` 之后按 `existing` 过滤候选的 `heard`（只有 `name` 命中词库才保留），或在 `parseCandidatesText` 里对 `version` 之外加一条"来源版本"字段来丢弃旧数据。属产品决定，先记一笔。
4. **停用词条也算「已在词库」**（`plugin/main.ts:735` 整份 `glossary.entries` 传给 `:762` 的 `existing`）。后果：停用词条的错写会直通门槛成为候选（我实测 validate 层 `existing` 不看 `enabled`），而用户点「加入所选」时按 v2 的合并规则只补 `heard`、**不启用该词条**（`candidates.ts:364-388`），面板却回「补充已有词条 1 条」——规则在这个词条上并不生效。v2 就是这个口径，v2.1 只是让它更显眼。修法：要么 `existing` 只放启用词条，要么反馈里补一句「该词条处于停用状态，启用后易听成写法才会生效」。
5. **中文「3 次以上」的歧义**（`plugin/panel.html:240` 静态文案、`:547` 动态 hint）。实际门槛是 `count >= 3`，设计文档也写「出现 3 次以上」。若较真可写「出现满 3 次」或「出现 3 次（含）以上」。
6. **面板门槛文案有两处来源**（`plugin/panel.html:240` 静态节点 vs `:547-550` 动态重建）。第一次 `state` 到达时动态那句整段覆盖静态那句，功能上没问题（都是 `textContent`），只是以后改门槛文案要改两处、漏改会出现首屏闪一下旧文案。修法：静态节点只留「候选词只推荐不自动写入…」这类不含量化信息的半句。
7. **提示词里排除清单的粒度**（`plugin/suggest.ts:26`）。把「术语库、候选词条、录音、转写」这类**当前正在用的词**写进排除清单是对的（用户口述里确实常说），但清单是封闭枚举，模型仍可能把没列到的界面词（比如「设置」「开关」「草稿」「剪贴板」）当专有名词提。这属于提示词工程、不是代码缺陷；真实效果必须靠真机跑一轮看（见「需运行时验证」）。
8. **`panel.html` 的 `Number(candidates.minCount) || 3`**（`plugin/panel.html:539`）。`minCount` 为 0 时会被回退成 3；后端不会发 0，无实际影响。

## 旧用例改写是否合理（回归核对）

v2 的 202 项无删除，5 个旧用例按新口径改写，我逐个核对：

| 用例 | 改法 | 裁定 |
| --- | --- | --- |
| `suggest.test.ts:132` name/heard 校验 | 加 `text` 与 `existing`；断言 `{name:"洛柯"}` 的 `heard` 从「不是数组」变成 `[]` | 合理，新口径就是「非词库词不带 heard」 |
| `suggest.test.ts:156` 8 条截 5 条 + 同名合并 | 加 `text`；断言合并后 `heard` 为两项（两条都来自词库术语） | 合理，合并语义未变 |
| `suggest.test.ts:177` 已在词库只留新 heard | 加 `text`/`existing`；`新词` 的 `heard` 从 `["新错的"]` 改为 `[]`，并新增「没出现的词整条丢弃」断言 | 合理且**加强**了 |
| `suggest.test.ts:215` 共享写法 + `:207` 含 name | 加 `text`/`existing`，新口径下两条都必须是词库术语才带 `heard`；「含 name 的项」断言从剔除扩展为「含 name / 重复 / 不在文本」三种 | 合理且加强 |
| `main.test.ts:1426` AC14 端到端 | 桩候选改成词库外的新词（`heard: []`），断言从「面板立刻能看到」改为「1 次/2 次看不到、3 次才看到」，并新增 `total`/`shown`/`pending`/`minCount` 与 `count` 断言 | 合理且**显著加强**，正好就是 AC14 的 v2.1 判据 |
| `main.test.ts:1751` AC15 隐私 | 转写文本里同时放特征词与候选名（因为 v2.1 要求 `name` 在文本里），断言候选文件含 `name` 与 `note`、`heard` 为 `[]`；哨兵密钥与特征词检索断言全部保留 | 合理，隐私判据没被放宽；只是"允许落盘"的示例字段从 `heard` 换成了 `note` |
| `main.test.ts:1857` 同批共享写法 | 两条候选都改成词库术语各带一个新写法，断言第二条 `heard` 为 `["河新接口"]` | 合理，语义（共享写法在提取阶段就被丢弃）不变 |

另新增 6 项：`candidates.test.ts:112/134/159`（门槛过滤、排序、门槛参数与默认值）、`suggest.test.ts:77`（提示词要点逐词断言）、`suggest.test.ts:274`（词库术语错写保留 `heard`、非词库 `name` 不在文本丢弃、ASCII 大小写折叠）、`main.test.ts:1507`（`heard` 直通门槛的编排层端到端）。

## AC14 / AC17 覆盖结论

| AC | 判据（v2.1 口径） | 实现现状 | 证据 |
| --- | --- | --- | --- |
| **AC14** | 桩连续 3 次返回同一冷门候选 → 面板才出现，显示名字、说明、「出现 3 次」 | 已实现 | `main.test.ts:1426`（3 次转写，`count` 1→2→3，`shown` 0→0→2，`pending` 2→2→0，`minCount=3`）；`panel.html:437` 渲染「出现 N 次」 |
| AC14 | 只返回 1 或 2 次时面板不显示，但候选文件保留并累计 | 已实现 | 同上（`candidatesFile` 里 `count=2` 断言） |
| AC14 | 桩返回词库术语的错写（`name` 用词库写法、`heard` 填错写）→ 立即显示、默认勾选、不受门槛限制 | 已实现 | `main.test.ts:1507`（`shown=1`、`pending=0`、`count=1`、`heard=["和信接口"]`）；「默认勾选」由 `panel.html:426` 的 `box.checked = heard.length > 0` 实现，**无 DOM 测试**（静态核对） |
| AC14 | 候选区写明门槛与待达标条数 | 已实现 | `main.ts:806-811` 下发 `minCount`/`pending`；`panel.html:543-550`；`main.test.ts` 断言面板 HTML 含「出现 3 次以上」 |
| AC14 | 勾选加入后 `glossary.json` 增词条（含 `heard`/`note`），下次 `vocabulary` 含该术语 | 已实现（v2 逻辑未改） | `main.test.ts:1541`、`candidates.ts:364-388` |
| AC14 | 忽略后不再出现在面板，`glossary-dismissed.json` 有它 | 已实现（v2 逻辑未改） | `main.test.ts:1613` |
| AC14 | 真实模型在 v2.1 提示词下「普通词大幅减少」 | **未验证** | 需真机跑（见下节） |
| **AC17** | 单次 8 条只保留前 5 条 | 已实现 | `suggest.test.ts:156`（改后仍断言） |
| AC17 | 同名第二次 `count=2`、`heard` 合并；同一段文本里重复出现只算一次 | 已实现 | `main.test.ts:1482`（跨转写 `count=2`）、`main.test.ts:1500`（3 次）；同名合并 `suggest.test.ts:156`（我实测 3 条同名 → 1 条）。**"同一段只算一次"没有 `count` 级断言**（Nit / 待同步点 1） |
| AC17 | 候选总数超 200 淘汰最久未出现 | 已实现（v2 逻辑未改） | `candidates.test.ts:93` |
| AC17 | 忽略名单里的名字不再进候选 | 已实现 | `suggest.test.ts:177`、`main.test.ts:1613` |
| AC17 | 面板只显示 `count >= 3` 与 `heard` 非空；顺序 `heard` 在前 → 次数降序 → 名字 | 已实现 | `candidates.test.ts:112`（门槛 + `pending` + 不改原数组）、`:134`（排序、门槛参数化）、`:159`（默认门槛是常量、空列表）；变异 M1/M2/M8/M11 全部被抓 |
| AC17 | `name` 不在文本且非词库术语 → 整条丢弃 | 已实现 | `suggest.test.ts:274`、`main.test.ts:1507`（`log.candidates === 1`）；变异 M3/M7 被抓 |
| AC17 | `heard` 项不在文本、或含 `name` 本身 → 丢掉这一项 | 已实现 | `suggest.test.ts:207`；变异 M5/M6/M10 被抓 |
| AC17 | 词库里没有的词带的 `heard` 被丢掉 | 已实现 | `suggest.test.ts:153`、`:203`；变异 M4 被抓 |

**隐私（AC15 回归）**：本轮没有新增落盘字段与日志字段；`handleTranscribed` 仍只写 `candidates`/`merged` 计数（`main.ts:791`）；候选文件仍六个字段；`panel.html` 无 `innerHTML`；`manifest.json` 未改；测试未新增任何 `fetch` 到真实端点（grep 全 `tests/` 无 `aliyuncs`/`dashscope.aliyuncs` URL，`main.test.ts` 仍靠回环假 `/api/settings` + 上游桩，桩 URL 由注入的 `endpointUrl` 传入），未触碰真实数据目录。

## 需运行时验证的点（下一轮 `vibe-verify` 应覆盖）

1. **① 真实 `qwen-flash` 在 v2.1 提示词下的候选质量**：这是本次改动的目的，静态审查替代不了。要重跑 T1 真机转写若干次，记录每次返回条数、`name` 是否都是专名、有没有出现「一条都不给」过多（提示词收紧过头也是失败）、有没有把「设置/开关/草稿」这类界面词当专名提。**注意**：本机 `candidates.json` 已清空，首次真机提取的候选都要累计到 3 次才会出现在面板。
2. **② 3 次门槛在真实使用节奏下的体感**：200 条上限 + 每次最多 5 条新候选，约 40 次提取会把文件填到上限并开始淘汰最旧 `lastSeen`。要确认常用专名在被淘汰前能累到 3 次。
3. **③ 面板候选区的真机渲染**：`共 N 条达标`、`另有 M 条出现不足 3 次，达标后出现`、两种空态、`出现 N 次` 的截图级确认（本轮只有字符串断言，没有 DOM 测试）。
4. **④ `heard` 直通路径的真机触发**：需要「词库里有术语 + 模型返回其新错写」。要注意 `heard-fix` 在模型之前就已经把**已知**错写改回正词（`server.ts:727-730`），模型看不到已知错写，所以真机上这条路径只会对**新**错写触发，出现概率低；AC14 的这条判据真机很可能拿不到，仍以桩证据为准（`main.test.ts:1507`）。
5. **⑤ 重装 + refresh 后的状态**：已核对安装副本与仓库一致、本机 `candidates.json` 已删；但真机上还需要确认 `status=enabled` 无 error、面板候选区显示「没有新的候选词」（`total=0`）而不是报错。
6. **⑥ AC15 复跑**：v2.1 下候选 `name` 必然来自转写文本，需按 AC15 口径（"候选自身的 `name` 与 `heard` 除外"）复检 `candidates.json`、日志、logger、错误响应里仍检索不到哨兵密钥与候选之外的特征词。
7. **⑦ 面板 `update`/`add` 的 `heard` 解析与「说明」输入框**：v2 已验收，本轮未改；v2.1 未触碰该路径。

## 结束语

v2.1 是一次干净的收紧：三处改动（提示词、文本校验、门槛过滤）都在设计划定的位置上，改动面小、可测性强，11 个变异全部被现有测试抓住说明新测试确实在盯新规则而不是走过场。除 Minor 1、2 两个接口健壮性问题与 Minor 3 的提示词措辞，其余都是文档口径与边角。修掉 Minor 1–2（各几行）就可以直接进 v2.1 的运行时验收；Minor 3 与「待同步点 3（acceptance 文档过期）」建议在验收前一起处理，否则真机验收会拿着 v2 的旧判据对照。
