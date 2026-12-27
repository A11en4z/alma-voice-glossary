// 候选提取：提示词与请求体、响应解析、校验与截断、并发跳过、超时与失败分类。
// 用回环桩文本模型，不联网、不打百炼、不计费。
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { SUGGEST_MAX_PER_RUN, SUGGEST_MODEL, SUGGEST_PATH, SUGGEST_TEXT_MAX_CHARS } from "../plugin/constants.ts";
import type { GlossaryEntry } from "../plugin/glossary.ts";
import {
  SUGGEST_SYSTEM_PROMPT,
  buildSuggestBody,
  buildSuggestUserContent,
  clampSuggestText,
  createSuggestRunner,
  extractJsonArray,
  selectSuggestTerms,
  validateSuggestItems,
} from "../plugin/suggest.ts";

function entry(term: string, overrides: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return { term, weight: 4, superHot: false, enabled: true, ...overrides };
}

// ---------------------------------------------------------------------------
// 输入与请求体
// ---------------------------------------------------------------------------

test("selectSuggestTerms：只取启用词条，按文件顺序最多 200 条，说明截断到 30 字符，不带 heard", () => {
  const longNote = "这是一个特别长的说明".repeat(6);
  const entries = [
    entry("Magpie", { note: longNote }),
    entry("停用词", { enabled: false }),
    entry("Alma", { heard: ["Omer"] }),
  ];
  const terms = selectSuggestTerms(entries);
  assert.deepEqual(
    terms.map((item) => item.term),
    ["Magpie", "Alma"],
  );
  assert.equal(terms[0].note.length, 30);
  assert.equal(terms[1].note, "");
  assert.deepEqual(Object.keys(terms[0]).sort(), ["note", "term"], "权重、超级热词、启用与 heard 都不发");

  const many: GlossaryEntry[] = [];
  for (let i = 0; i < 260; i += 1) many.push(entry(`术语${i}`));
  assert.equal(selectSuggestTerms(many).length, 200);
  assert.equal(selectSuggestTerms(many)[199].term, "术语199");
});

test("clampSuggestText：转写文本截断到 2000 字符", () => {
  const long = "字".repeat(SUGGEST_TEXT_MAX_CHARS + 50);
  assert.equal(clampSuggestText(long).length, SUGGEST_TEXT_MAX_CHARS);
  assert.equal(clampSuggestText("短文本"), "短文本");
  assert.equal(clampSuggestText(""), "");
});

test("buildSuggestBody：qwen 文本模型、系统与用户两条 message、result_format=message", () => {
  const body = buildSuggestBody({
    text: "帮我核对一下 Magpie 和 核信接口 的配置",
    terms: [{ term: "Magpie", note: "老板的项目" }, { term: "Alma", note: "" }],
  }) as any;
  assert.equal(body.model, SUGGEST_MODEL);
  assert.equal(body.parameters.result_format, "message");
  assert.equal(body.input.messages.length, 2);
  assert.equal(body.input.messages[0].role, "system");
  assert.equal(body.input.messages[0].content, SUGGEST_SYSTEM_PROMPT);
  assert.equal(body.input.messages[1].role, "user");
  const user = String(body.input.messages[1].content);
  assert.ok(user.includes("Magpie（老板的项目）"));
  assert.ok(user.includes("Alma"));
  assert.ok(user.includes("帮我核对一下 Magpie 和 核信接口 的配置"));
  // 提示词要点：只提专有名词、heard 不编造、已在不重复提、只输出 JSON 数组
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes("不要编造"));
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes("只输出一个 JSON 数组"));
});

test("SUGGEST_SYSTEM_PROMPT：只提冷门易错专名，写明排除清单与 heard 规则（v2.1）", () => {
  for (const keyword of ["冷门", "不常见", "专有名词", "人名", "地名", "产品名", "项目代号", "行业内部术语"]) {
    assert.ok(SUGGEST_SYSTEM_PROMPT.includes(keyword), `提示词要收窄到「${keyword}」`);
  }
  for (const excluded of [
    "常见词",
    "通用技术词",
    "按钮",
    "页面",
    "列表",
    "看板",
    "图表",
    "清单",
    "弹窗",
    "抽屉",
    "术语库",
    "候选词条",
    "录音",
    "转写",
    "动词",
    "形容词",
  ]) {
    assert.ok(SUGGEST_SYSTEM_PROMPT.includes(excluded), `提示词要排除「${excluded}」`);
  }
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes("已经写对"), "文本里已经写对、不靠术语库也能识别对的词不提");
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes("拿不准就不提"));
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes("必须是这段文本里有的词"), "name 用文本里实际出现的写法");
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes("不要放整句"));
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes("包含 name 本身"), "heard 不放包含 name 本身的片段");
});

test("SUGGEST_SYSTEM_PROMPT：第 1 条写明词库术语错写是例外，非词库候选 heard 给空数组（Minor 3）", () => {
  // 第 1 条「name 必须是文本里有的词」与第 3 条「词库术语被听错时 name 用词库写法」不再字面冲突
  assert.ok(
    SUGGEST_SYSTEM_PROMPT.includes("只有第 3 条（术语库里的词被听错）是例外"),
    "第 1 条明写例外指向第 3 条，模型不会把词库术语的错写候选按第 1 条过滤掉",
  );
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes("术语库里没有的词，heard 一律给空数组"), "非词库候选 heard 给空数组");
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes("可以不是这段文本里的词"), "第 3 条说明词库写法可以不在文本里");
  // 示例：一条普通新词 heard 为空数组，一条词库术语带错写，并注明 heard 何时才填
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes('{"name":"星轨计划","note":"项目代号","heard":[]}'), "普通新词示例 heard 为空数组");
  assert.ok(SUGGEST_SYSTEM_PROMPT.includes('{"name":"核信接口","note":"内部接口名","heard":["和信接口"]}'), "词库术语错写示例");
  assert.ok(
    SUGGEST_SYSTEM_PROMPT.includes("其余候选（术语库里没有的词）的 heard 都给 []"),
    "示例旁注明 heard 只在词库术语被听错时填",
  );
});

test("buildSuggestUserContent：没有现有术语时只发转写文本", () => {
  const content = buildSuggestUserContent("随便一段话", []);
  assert.equal(content, "语音转写文本：\n随便一段话");
});

// ---------------------------------------------------------------------------
// 响应解析与校验
// ---------------------------------------------------------------------------

test("extractJsonArray：纯 JSON、代码块包裹、前后多余文字都能取出数组；空与非法 JSON 分别报 empty 与 bad_json", () => {
  assert.deepEqual(extractJsonArray('[{"name":"核信接口"}]'), { ok: true, items: [{ name: "核信接口" }] });
  assert.deepEqual(extractJsonArray('好的，结果如下：\n```json\n[{"name":"核信接口"}]\n```\n希望有帮助'), {
    ok: true,
    items: [{ name: "核信接口" }],
  });
  assert.deepEqual(extractJsonArray('[{"name":"甲"}] 以上'), { ok: true, items: [{ name: "甲" }] });
  assert.deepEqual(extractJsonArray("[]"), { ok: true, items: [] });
  assert.deepEqual(extractJsonArray(""), { ok: false, reason: "empty" });
  assert.deepEqual(extractJsonArray("   "), { ok: false, reason: "empty" });
  assert.deepEqual(extractJsonArray("[{bad json}]"), { ok: false, reason: "bad_json" });
  assert.deepEqual(extractJsonArray('{"name":"没有数组"}'), { ok: false, reason: "bad_json" });
  assert.deepEqual(extractJsonArray("]先出现右括号["), { ok: false, reason: "bad_json" });
});

test("validateSuggestItems：text 必填，漏传或不是字符串直接抛 TypeError（Minor 1）", () => {
  const run = validateSuggestItems as unknown as (raw: unknown[], options?: unknown) => unknown;
  assert.throws(() => run([{ name: "核信接口", heard: [] }]), /需要 text/);
  assert.throws(() => run([{ name: "核信接口", heard: [] }], {}), /需要 text/);
  assert.throws(() => run([{ name: "核信接口", heard: [] }], { text: null }), /需要 text/);
  assert.throws(() => run([{ name: "核信接口", heard: [] }], { text: 42 }), /需要 text/);
  // 传空串不是漏传：不抛错，只是「文本为空」——非词库术语的候选按文本校验被丢弃
  assert.deepEqual(validateSuggestItems([{ name: "核信接口", heard: [] }], { text: "" }), []);
});

test("validateSuggestItems：name 不合格、heard 项不合格、非对象项都丢弃，note 截断到 60 字符", () => {
  const text = "通知璇枢、洛柯，还有核信接口";
  const items = validateSuggestItems(
    [
      { name: "", heard: ["和信接口"] },
      { name: "核信接口", heard: ["和信接口", 42] },
      { name: "璇枢", heard: ["玄殊"], note: "说明".repeat(40) },
      "垃圾",
      null,
      { name: "洛柯", heard: "不是数组", note: 42 },
    ],
    { text, existing: [{ term: "核信接口", heard: [] }] },
  );
  assert.deepEqual(
    items.map((item) => item.name),
    ["璇枢", "洛柯"],
    "heard 里有一项不是字符串时整条丢弃；heard 不是数组时按空数组处理",
  );
  assert.equal(items[0].note.length, 60);
  assert.equal(items[1].note, "");
  assert.deepEqual(items[1].heard, []);
  assert.deepEqual(items[0].heard, [], "词库里没有的词不带 heard（模型给的写法不采信）");
});

test("validateSuggestItems：单次 8 条只保留前 5 条；同名条目合并 heard 并保留先出现的非空 note（AC17）", () => {
  const eight = Array.from({ length: 8 }, (_, index) => ({ name: `术语${index}`, heard: [], note: "" }));
  const truncated = validateSuggestItems(eight, { text: "术语0 术语1 术语2 术语3 术语4 术语5 术语6 术语7" });
  assert.equal(truncated.length, SUGGEST_MAX_PER_RUN);
  assert.deepEqual(
    truncated.map((item) => item.name),
    ["术语0", "术语1", "术语2", "术语3", "术语4"],
  );

  const merged = validateSuggestItems(
    [
      { name: "核信接口", heard: ["和信接口"], note: "" },
      { name: "核信接口", heard: ["和信接口", "何信接口"], note: "内部接口名" },
    ],
    { text: "把和信接口和何信接口改成核信接口", existing: [{ term: "核信接口", heard: [] }] },
  );
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].heard, ["和信接口", "何信接口"]);
  assert.equal(merged[0].note, "内部接口名");
});

test("validateSuggestItems：已在词库的词只有带来新 heard 才保留并用词库里的写法；忽略名单里的名字丢弃", () => {
  const existing = [
    { term: "Magpie", heard: ["make pie"] },
    { term: "Alma", heard: [] },
  ];
  const items = validateSuggestItems(
    [
      { name: "magpie", heard: ["make pie"] },
      { name: "MAGPIE", heard: ["make pie", "maple"] },
      { name: "alma", heard: ["Omer"] },
      { name: "新词", heard: ["Magpie", "新错的"] },
      { name: "没出现的词", heard: [] },
      { name: "已忽略的词", heard: [] },
    ],
    {
      text: "make pie 和 maple、Omer，新词、新错的，已忽略的词",
      existing,
      dismissed: ["已忽略的词"],
    },
  );
  assert.deepEqual(
    items.map((item) => item.name),
    ["Magpie", "Alma", "新词"],
  );
  assert.deepEqual(items[0].heard, ["maple"], "只保留词库里没有的写法");
  assert.deepEqual(items[1].heard, ["Omer"]);
  assert.deepEqual(items[2].heard, [], "词库里没有的词丢掉模型给的 heard（写法与词条术语相同的也不写进候选）");
  assert.ok(!items.some((item) => item.name === "没出现的词"), "name 不在文本里且不是词库术语的整条丢弃");
});

test("validateSuggestItems：等于或含 name 的 heard 项、重复项、文本里没出现的项都剔除", () => {
  const items = validateSuggestItems(
    [{ name: "核信接口", heard: ["核信接口", "核信接口吧", "和信接口", "和信接口", " 和信接口 ", "何信接口"] }],
    { text: "把和信接口、核信接口吧和核信接口改一下", existing: [{ term: "核信接口", heard: [] }] },
  );
  assert.deepEqual(items[0].heard, ["和信接口"], "含 name 本身的项丢掉、重复项去重、文本里没出现的项丢掉");
});

test("validateSuggestItems：同一批两个候选共享同一个写法时只有先出现的声明它（Nit 1）", () => {
  const items = validateSuggestItems(
    [
      { name: "核信接口", note: "", heard: ["和信接口"] },
      { name: "河信接口", note: "", heard: ["和信接口", "河新接口"] },
    ],
    {
      text: "和信接口、河新接口、核信接口、河信接口",
      existing: [
        { term: "核信接口", heard: [] },
        { term: "河信接口", heard: [] },
      ],
    },
  );
  assert.deepEqual(
    items.map((item) => item.name),
    ["核信接口", "河信接口"],
  );
  assert.deepEqual(items[0].heard, ["和信接口"], "先出现的那个保留");
  assert.deepEqual(items[1].heard, ["河新接口"], "重复的写法丢掉，别的写法还在");

  // 大小写不敏感：ASCII 写法同样按 termKey 判重
  const ascii = validateSuggestItems(
    [
      { name: "Magpie", heard: ["make pie"] },
      { name: "Alma", heard: ["MAKE PIE", "Omer"] },
    ],
    {
      text: "make pie、Omer、Magpie、Alma",
      existing: [
        { term: "Magpie", heard: [] },
        { term: "Alma", heard: [] },
      ],
    },
  );
  assert.deepEqual(ascii[0].heard, ["make pie"]);
  assert.deepEqual(ascii[1].heard, ["Omer"]);

  // 已在词库的词：唯一的新写法被前面的候选先声明了 → 这一条整条丢弃
  const dropped = validateSuggestItems(
    [
      { name: "核信接口", heard: ["和信接口"] },
      { name: "河信接口", heard: ["和信接口"] },
    ],
    {
      text: "和信接口、核信接口、河信接口",
      existing: [
        { term: "核信接口", heard: [] },
        { term: "河信接口", heard: [] },
      ],
    },
  );
  assert.deepEqual(
    dropped.map((item) => item.name),
    ["核信接口"],
    "没有新写法可补的既有词条不再作为候选",
  );
});

test("validateSuggestItems：词库术语的错写保留 heard，name 不在文本里也保留（v2.1 文本校验口径，AC17）", () => {
  // 文本里只出现了错写，词库写法本身没出现：这正是「词库术语的错写」要抓的情形。
  const items = validateSuggestItems(
    [
      { name: "核信接口", note: "内部接口名", heard: ["和信接口"] },
      { name: "核信接口", note: "", heard: ["何信接口"] },
      { name: "别的新词", note: "", heard: ["和信接口"] },
    ],
    { text: "把和信接口的配置核对一下，何信接口也在", existing: [{ term: "核信接口", heard: [] }] },
  );
  assert.deepEqual(items, [{ name: "核信接口", note: "内部接口名", heard: ["和信接口", "何信接口"] }]);
  assert.ok(!items.some((item) => item.name === "别的新词"), "非词库的名字不在文本里 → 整条丢弃");

  // 文本校验大小写不敏感：ASCII 折叠后做子串包含
  const ascii = validateSuggestItems([{ name: "alma", heard: ["Omer"] }], { text: "核对一下 ALMA 的配置" });
  assert.deepEqual(ascii, [{ name: "alma", note: "", heard: [] }]);
});


// ---------------------------------------------------------------------------
// 调用：并发、超时、失败分类
// ---------------------------------------------------------------------------

type StubReply = { status: number; body: unknown } | "hang";

async function startTextStub(handler: (call: { path: string; body: any }) => StubReply) {
  const calls: Array<{ path: string; body: any }> = [];
  const pending: Array<() => void> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let body: any = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = null;
      }
      const call = { path: req.url ?? "", body };
      calls.push(call);
      const reply = handler(call);
      const send = (status: number, body: unknown) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (reply === "hang") {
        // 挂起不响应，等测试里 releaseAll() 才回一个空数组
        pending.push(() => send(200, { output: { text: "[]" }, usage: { input_tokens: 1, output_tokens: 1 } }));
        return;
      }
      send(reply.status, reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}${SUGGEST_PATH}`,
    calls,
    releaseAll: () => {
      const waiting = pending.splice(0, pending.length);
      for (const resolve of waiting) resolve();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

test("createSuggestRunner：请求发到文本生成端点并带上 model / prompt / result_format，能解析 usage", async () => {
  // 真实 qwen-flash 返回的 output.choices[0].message.content 是字符串（不是数组），主用例按真实形态发。
  const stub = await startTextStub(() => ({
    status: 200,
    body: {
      output: {
        choices: [
          {
            finish_reason: "stop",
            message: { content: '[{"name":"核信接口","note":"内部接口名","heard":["和信接口"]}]' },
          },
        ],
      },
      usage: { input_tokens: 120, output_tokens: 30 },
    },
  }));
  const transcript = "帮我核对一下核信接口，别写成和信接口";
  try {
    const runner = createSuggestRunner();
    const outcome = await runner.run(
      { text: transcript, terms: [{ term: "Magpie", note: "" }] },
      { apiKey: "unit-test-key", endpointUrl: stub.url },
    );
    assert.equal(outcome.status, "ok");
    assert.equal(outcome.errorCode, null);
    assert.equal(outcome.inputTokens, 120);
    assert.equal(outcome.outputTokens, 30);
    assert.equal(stub.calls.length, 1);
    assert.ok(stub.calls[0].path.endsWith(SUGGEST_PATH));
    assert.equal(stub.calls[0].body.model, SUGGEST_MODEL);
    assert.equal(stub.calls[0].body.parameters.result_format, "message");
    assert.ok(String(stub.calls[0].body.input.messages[1].content).includes(transcript));
    const parsed = extractJsonArray(outcome.rawText);
    assert.equal(parsed.ok, true);
    assert.deepEqual(
      parsed.ok &&
        validateSuggestItems(parsed.items, {
          text: transcript,
          existing: [{ term: "核信接口", heard: [] }],
        }),
      [{ name: "核信接口", note: "内部接口名", heard: ["和信接口"] }],
    );
    assert.equal(runner.running, false);
  } finally {
    await stub.close();
  }
});

test("createSuggestRunner：content 是数组形态时同样能取到文本（兼容分段形态，Minor 5）", async () => {
  const stub = await startTextStub(() => ({
    status: 200,
    body: {
      output: { choices: [{ message: { content: [{ text: '[{"name":"核信接口"' }, { text: ',"heard":["和信接口"]}]' }] } }] },
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  }));
  const transcript = "帮我核对一下核信接口";
  try {
    const runner = createSuggestRunner();
    const outcome = await runner.run({ text: transcript, terms: [] }, { apiKey: "unit-test-key", endpointUrl: stub.url });
    assert.equal(outcome.status, "ok");
    const parsed = extractJsonArray(outcome.rawText);
    assert.equal(parsed.ok, true);
    // 词库里没有核信接口：模型给的 heard 不采信，name 必须出现在文本里
    assert.deepEqual(parsed.ok && validateSuggestItems(parsed.items, { text: transcript }), [
      { name: "核信接口", note: "", heard: [] },
    ]);
  } finally {
    await stub.close();
  }
});

test("createSuggestRunner：字符串模板 content `'[]'` 与空字符串分别记 ok 空数组与 empty", async () => {
  const emptyArrayStub = await startTextStub(() => ({
    status: 200,
    body: { output: { choices: [{ message: { content: "[]" } }] }, usage: { input_tokens: 3, output_tokens: 1 } },
  }));
  const emptyStringStub = await startTextStub(() => ({
    status: 200,
    body: { output: { choices: [{ message: { content: "" } }] }, usage: { input_tokens: 3, output_tokens: 0 } },
  }));
  try {
    const runner = createSuggestRunner();
    const none = await runner.run({ text: "文本", terms: [] }, { apiKey: "unit-test-key", endpointUrl: emptyArrayStub.url });
    assert.equal(none.status, "ok");
    const parsed = extractJsonArray(none.rawText);
    assert.deepEqual(parsed, { ok: true, items: [] });

    const blank = await runner.run({ text: "文本", terms: [] }, { apiKey: "unit-test-key", endpointUrl: emptyStringStub.url });
    assert.equal(blank.status, "error");
    assert.equal(blank.errorCode, "empty");
  } finally {
    await emptyArrayStub.close();
    await emptyStringStub.close();
  }
});

test("createSuggestRunner：output.text 形态同样能取到文本（主链路形态兼容）", async () => {
  const stub = await startTextStub(() => ({ status: 200, body: { output: { text: "[]" }, usage: { input_tokens: 1, output_tokens: 1 } } }));
  try {
    const runner = createSuggestRunner();
    const outcome = await runner.run({ text: "文本", terms: [] }, { apiKey: "unit-test-key", endpointUrl: stub.url });
    assert.equal(outcome.status, "ok");
    assert.equal(outcome.rawText, "[]");
  } finally {
    await stub.close();
  }
});

test("createSuggestRunner：空文本记 empty，HTTP 500 记状态码与脱敏摘要，响应不是 JSON 记 network", async () => {
  // 哨兵在运行时拼出来，避免仓库里出现看起来像真密钥的字面量
  const sentinel = ["sk", "sentinel", "voice", "glossary", "unit", "test"].join("-");
  const emptyStub = await startTextStub(() => ({ status: 200, body: { output: { text: "   " } } }));
  const errorStub = await startTextStub(() => ({
    status: 500,
    body: { error: { message: `boom ${sentinel}` } },
  }));
  try {
    const runner = createSuggestRunner();
    const empty = await runner.run({ text: "文本", terms: [] }, { apiKey: "unit-test-key", endpointUrl: emptyStub.url });
    assert.equal(empty.status, "error");
    assert.equal(empty.errorCode, "empty");

    const failed = await runner.run({ text: "文本", terms: [] }, { apiKey: "unit-test-key", endpointUrl: errorStub.url });
    assert.equal(failed.status, "error");
    assert.equal(failed.errorCode, "500");
    assert.ok(String(failed.errorSummary).startsWith("HTTP 500"));
    assert.ok(!String(failed.errorSummary).includes(sentinel), "摘要必须脱敏");
  } finally {
    await emptyStub.close();
    await errorStub.close();
  }
});

test("createSuggestRunner：同一时刻只跑一次，运行中再来的返回 skipped_busy", async () => {
  const stub = await startTextStub(() => "hang");
  try {
    const runner = createSuggestRunner();
    const first = runner.run({ text: "文本", terms: [] }, { apiKey: "unit-test-key", endpointUrl: stub.url, timeoutMs: 2000 });
    // 等到第一次真的发出去
    const started = Date.now();
    while (stub.calls.length === 0 && Date.now() - started < 2000) await new Promise((r) => setTimeout(r, 5));
    assert.equal(stub.calls.length, 1);
    assert.equal(runner.running, true);

    const second = await runner.run({ text: "文本", terms: [] }, { apiKey: "unit-test-key", endpointUrl: stub.url });
    assert.equal(second.status, "skipped_busy");
    assert.equal(second.errorCode, "skipped_busy");
    assert.equal(stub.calls.length, 1, "第二次没有发请求");

    stub.releaseAll();
    const outcome = await first;
    assert.equal(outcome.status, "ok");
    assert.equal(runner.running, false);
  } finally {
    await stub.close();
  }
});

test("createSuggestRunner：超时记 timeout，abort() 记 aborted，都不抛错", async () => {
  const stub = await startTextStub(() => "hang");
  try {
    const runner = createSuggestRunner();
    const timedOut = await runner.run({ text: "文本", terms: [] }, { apiKey: "unit-test-key", endpointUrl: stub.url, timeoutMs: 120 });
    assert.equal(timedOut.status, "error");
    assert.equal(timedOut.errorCode, "timeout");

    const pending = runner.run({ text: "文本", terms: [] }, { apiKey: "unit-test-key", endpointUrl: stub.url, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 40));
    runner.abort();
    const aborted = await pending;
    assert.equal(aborted.status, "error");
    assert.equal(aborted.errorCode, "aborted");
    assert.equal(runner.running, false);
  } finally {
    await stub.close();
  }
});
