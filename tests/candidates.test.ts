// 候选词存储：合并去重与计数、忽略名单、上限与淘汰、损坏文件处理、加入词库的合并规则。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  backupCorruptCandidates,
  dismissNames,
  isDismissed,
  loadCandidates,
  mergeCandidateIntoGlossary,
  mergeCandidates,
  mutateCandidates,
  normalizeCandidate,
  parseCandidatesText,
  parseDismissedText,
  readCandidates,
  readDismissed,
  removeCandidatesByName,
  sanitizeCandidateHeard,
  selectPanelCandidates,
  writeCandidatesAtomic,
} from "../plugin/candidates.ts";
import type { Candidate } from "../plugin/candidates.ts";
import { CANDIDATE_MIN_COUNT } from "../plugin/constants.ts";
import type { GlossaryEntry } from "../plugin/glossary.ts";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vg-candidates-test-"));
}

function candidate(name: string, overrides: Partial<Candidate> = {}): Candidate {
  return {
    name,
    note: "",
    heard: [],
    count: 1,
    firstSeen: "2026-12-27T07:30:00.000Z",
    lastSeen: "2026-12-27T07:30:00.000Z",
    ...overrides,
  };
}

function entry(term: string, overrides: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return { term, weight: 4, superHot: false, enabled: true, ...overrides };
}

// ---------------------------------------------------------------------------
// 合并与计数
// ---------------------------------------------------------------------------

test("mergeCandidates：同一个名字第二次出现时次数变 2、heard 合并、note 保留先出现的非空值（AC17）", () => {
  const existing = [candidate("核信接口", { note: "内部接口名", heard: ["和信接口"], count: 1 })];
  const incoming = [
    candidate("核信接口", {
      note: "另一个说明",
      heard: ["何信接口", "和信接口"],
      count: 1,
      firstSeen: "2026-12-27T08:00:00.000Z",
      lastSeen: "2026-12-27T08:00:00.000Z",
    }),
  ];
  const result = mergeCandidates(existing, incoming);
  assert.equal(result.merged, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.added, 0);
  const merged = result.entries[0];
  assert.equal(merged.count, 2);
  assert.deepEqual(merged.heard, ["和信接口", "何信接口"], "heard 合并且按 termKey 去重");
  assert.equal(merged.note, "内部接口名", "note 保留先出现的非空值");
  assert.equal(merged.firstSeen, "2026-12-27T07:30:00.000Z", "firstSeen 保留最早");
  assert.equal(merged.lastSeen, "2026-12-27T08:00:00.000Z", "lastSeen 取最新");
});

test("mergeCandidates：名字判重大小写不敏感，新名字追加在末尾并记 added", () => {
  const result = mergeCandidates(
    [candidate("Magpie", { note: "" })],
    [candidate("magpie", { note: "老板的项目" }), candidate("Alma")],
  );
  assert.deepEqual(
    result.entries.map((item) => item.name),
    ["Magpie", "Alma"],
  );
  assert.equal(result.merged, 2);
  assert.equal(result.added, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.entries[0].note, "老板的项目", "原来的 note 为空时补上新的");
  assert.equal(result.entries[0].count, 2);
});

test("mergeCandidates：总数超过上限时淘汰 lastSeen 最旧的一条（AC17）", () => {
  const existing = [
    candidate("最旧", { lastSeen: "2026-12-27T01:00:00.000Z", firstSeen: "2026-12-27T01:00:00.000Z" }),
    candidate("中间", { lastSeen: "2026-12-27T02:00:00.000Z", firstSeen: "2026-12-27T02:00:00.000Z" }),
  ];
  const result = mergeCandidates(existing, [candidate("新的", { lastSeen: "2026-12-27T03:00:00.000Z" })], { max: 2 });
  assert.deepEqual(
    result.entries.map((item) => item.name),
    ["中间", "新的"],
    "淘汰的是 lastSeen 最旧的那条",
  );
  assert.equal(result.evicted, 1);
  assert.equal(result.merged, 1);
});

// ---------------------------------------------------------------------------
// 面板达标过滤与排序（v2.1）
// ---------------------------------------------------------------------------

test("selectPanelCandidates：只留 count >= 3 或 heard 非空的候选，没达标的算进 pending（AC14/AC17）", () => {
  const entries = [
    candidate("出现一次的", { count: 1 }),
    candidate("出现两次的", { count: 2 }),
    candidate("出现三次的", { count: 3 }),
    candidate("带错写的", { count: 1, heard: ["和信接口"] }),
  ];
  const selected = selectPanelCandidates(entries, CANDIDATE_MIN_COUNT);
  assert.deepEqual(
    selected.entries.map((item) => item.name),
    ["带错写的", "出现三次的"],
    "heard 非空的直通门槛，其余按次数达标",
  );
  assert.equal(selected.shown, 2);
  assert.equal(selected.pending, 2, "没到门槛的候选留在文件里，只是不进面板");
  assert.equal(entries.length, 4, "过滤不改动原数组");
  assert.deepEqual(
    entries.map((item) => item.name),
    ["出现一次的", "出现两次的", "出现三次的", "带错写的"],
  );
});

test("selectPanelCandidates：排序是 heard 非空的在前、再按次数降序、次数相同按名字（AC17）", () => {
  const entries = [
    candidate("zebra", { count: 5 }),
    candidate("alpha", { count: 5 }),
    candidate("beta", { count: 9 }),
    candidate("带错写甲", { count: 1, heard: ["错写"] }),
    candidate("带错写乙", { count: 3, heard: ["错写二"] }),
  ];
  const selected = selectPanelCandidates(entries, 3);
  assert.deepEqual(
    selected.entries.map((item) => item.name),
    ["带错写乙", "带错写甲", "beta", "alpha", "zebra"],
    "heard 在前（同带 heard 时按次数降序），其余按次数降序、次数相同按 termKey 升序",
  );
  assert.equal(selected.pending, 0);

  // 门槛可传：minCount 变大后只有 heard 的候选还留着
  const strict = selectPanelCandidates(entries, 10);
  assert.deepEqual(
    strict.entries.map((item) => item.name),
    ["带错写乙", "带错写甲"],
  );
  assert.equal(strict.pending, 3);
});

test("selectPanelCandidates：默认门槛是 CANDIDATE_MIN_COUNT（3），空列表返回空", () => {
  assert.equal(CANDIDATE_MIN_COUNT, 3);
  const selected = selectPanelCandidates([candidate("差一次", { count: 2 }), candidate("刚好", { count: 3 })]);
  assert.deepEqual(
    selected.entries.map((item) => item.name),
    ["刚好"],
  );
  assert.equal(selected.shown, 1);
  assert.equal(selected.pending, 1);
  assert.deepEqual(selectPanelCandidates([]), { entries: [], shown: 0, pending: 0 });
});

test("selectPanelCandidates：缺 heard 字段的条目与过滤同口径，不抛错（Minor 2）", () => {
  // 外部编辑器手写的候选条目可能完全没有 heard 字段；过滤一行容忍它，排序也得容忍。
  const broken = (name: string, count: number) =>
    ({ name, note: "", count, firstSeen: "2026-12-27T07:30:00.000Z", lastSeen: "2026-12-27T07:30:00.000Z" }) as unknown as Candidate;
  const entries = [broken("b", 5), broken("a", 6), broken("c", 6), broken("d", 1)];
  const selected = selectPanelCandidates(entries, 3);
  assert.deepEqual(
    selected.entries.map((item) => item.name),
    ["a", "c", "b"],
    "缺 heard 按空处理（不直通门槛），按次数降序、次数相同按 termKey 升序",
  );
  assert.equal(selected.shown, 3);
  assert.equal(selected.pending, 1, "次数不够且没有 heard 的算待达标");
});

// ---------------------------------------------------------------------------
// 读盘、写盘与损坏处理
// ---------------------------------------------------------------------------

test("sanitizeCandidateHeard：丢掉非字符串、非法写法、空串、等于 name 的项并按 termKey 去重", () => {
  const heard = sanitizeCandidateHeard(
    [" 和信接口 ", "和信接口", "", "   ", 42, "一个特别特别长的易听成写法超过十五个字了", "核信接口"],
    "核信接口",
  );
  assert.deepEqual(heard, ["和信接口"]);
  assert.deepEqual(sanitizeCandidateHeard("not array", "x"), []);
});

test("normalizeCandidate / parseCandidatesText：只认 version 1 与 entries 数组，不合格条目丢弃", () => {
  assert.equal(normalizeCandidate("x"), null);
  assert.equal(normalizeCandidate({ name: "" }), null);
  const parsed = parseCandidatesText(
    JSON.stringify({
      version: 1,
      entries: [
        { name: "核信接口", note: "内部接口名", heard: ["和信接口"], count: 3, firstSeen: "a", lastSeen: "b" },
        { name: "", weight: 4 },
        "垃圾条目",
        { name: "只给名字" },
      ],
    }),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  // firstSeen / lastSeen 不是合法时间时退回默认值；count 缺失按 1；缺字段按空串与空数组
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].name, "核信接口");
  assert.equal(parsed.entries[0].note, "内部接口名");
  assert.deepEqual(parsed.entries[0].heard, ["和信接口"]);
  assert.equal(parsed.entries[0].count, 3);
  assert.equal(parsed.entries[0].firstSeen, "1970-01-01T00:00:00.000Z", "不是合法时间时退回默认值");
  assert.equal(parsed.entries[0].lastSeen, "1970-01-01T00:00:00.000Z");
  assert.equal(parsed.entries[1].name, "只给名字");
  assert.equal(parsed.entries[1].count, 1);
  assert.deepEqual(parsed.entries[1].heard, []);
  assert.equal(parsed.entries[1].note, "");

  // 合法时间戳原样保留
  const withTime = normalizeCandidate({
    name: "核信接口",
    firstSeen: "2026-12-27T07:30:00.000Z",
    lastSeen: "2026-12-27T08:00:00.000Z",
  });
  assert.equal(withTime?.firstSeen, "2026-12-27T07:30:00.000Z");
  assert.equal(withTime?.lastSeen, "2026-12-27T08:00:00.000Z");

  assert.equal(parseCandidatesText("{ broken").ok, false);
  assert.equal(parseCandidatesText("[]").ok, false);
  assert.equal(parseCandidatesText(JSON.stringify({ version: 2, entries: [] })).ok, false);
  assert.equal(parseCandidatesText(JSON.stringify({ version: 1, entries: {} })).ok, false);
});

test("readCandidates + writeCandidatesAtomic：文件不存在视为空候选，写盘不留临时文件", () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "candidates.json");
    const empty = readCandidates(file);
    assert.equal(empty.ok, true);
    assert.equal(empty.ok && empty.exists, false);
    writeCandidatesAtomic([candidate("核信接口", { note: "内部接口名", heard: ["和信接口"] })], file);
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes(".tmp-")),
      [],
    );
    const read = readCandidates(file);
    assert.equal(read.ok, true);
    assert.equal(read.ok && read.entries.length, 1);
    assert.deepEqual(read.ok && read.entries[0].heard, ["和信接口"]);
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.deepEqual(Object.keys(raw.entries[0]).sort(), ["count", "firstSeen", "heard", "lastSeen", "name", "note"]);
    assert.equal(raw.version, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCandidates：损坏文件改名为 candidates.corrupt-<时间戳>.json 并按空候选处理，同一份内容只备份一次", () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "candidates.json");
    fs.writeFileSync(file, "{ broken", "utf-8");
    const loaded = loadCandidates(file, new Date("2026-12-27T07:30:00.000Z"));
    assert.deepEqual(loaded.entries, []);
    assert.equal(loaded.corrupt, true);
    assert.equal(loaded.reason, "JSON 解析失败", "损坏原因给面板横幅用（Nit 6）");
    assert.ok(String(loaded.backup).endsWith(path.join("candidates.corrupt-20261227T073000Z.json")));
    assert.equal(fs.existsSync(file), false, "原文件被改名，不是复制");
    assert.equal(fs.readFileSync(String(loaded.backup), "utf-8"), "{ broken");

    // 同一份内容（同 mtime 同 size）只备份一次
    assert.equal(backupCorruptCandidates(file, new Date()), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutateCandidates：串行写队列，读最新内容再合并，没变化时不写盘", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "candidates.json");
    writeCandidatesAtomic([candidate("核信接口")], file);
    const next = await mutateCandidates(
      (current) => mergeCandidates(current, [candidate("核信接口", { heard: ["和信接口"] })]).entries,
      file,
    );
    assert.equal(next[0].count, 2);
    assert.deepEqual(next[0].heard, ["和信接口"]);

    const before = fs.statSync(file).mtimeMs;
    const same = await mutateCandidates((current) => current, file);
    assert.equal(same[0].count, 2);
    assert.equal(fs.statSync(file).mtimeMs, before, "没有变化时不写盘");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 忽略名单
// ---------------------------------------------------------------------------

test("dismissNames + readDismissed + isDismissed：按 termKey 去重，损坏按空名单处理", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary-dismissed.json");
    assert.deepEqual(readDismissed(file), []);
    const first = await dismissNames(["核信接口", " 核信接口 ", "Magpie"], file);
    assert.deepEqual(first, ["核信接口", "Magpie"]);
    const second = await dismissNames(["magpie", "Alma"], file);
    assert.deepEqual(second, ["核信接口", "Magpie", "Alma"]);
    assert.equal(isDismissed(second, "MAGPIE"), true);
    assert.equal(isDismissed(second, "不存在"), false);
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.equal(raw.version, 1);
    assert.deepEqual(raw.names, ["核信接口", "Magpie", "Alma"]);

    fs.writeFileSync(file, "{ broken", "utf-8");
    assert.deepEqual(readDismissed(file), []);
    assert.deepEqual(parseDismissedText(JSON.stringify({ version: 1, names: "x" })), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 加入词库的合并规则
// ---------------------------------------------------------------------------

test("mergeCandidateIntoGlossary：新术语按默认权重 4、非超级热词、启用写入，带上 heard 与 note", () => {
  const result = mergeCandidateIntoGlossary([], { name: "核信接口", note: "内部接口名", heard: ["和信接口"] });
  assert.equal(result.added, true);
  assert.equal(result.updated, false);
  assert.deepEqual(result.entries, [
    { term: "核信接口", weight: 4, superHot: false, enabled: true, heard: ["和信接口"], note: "内部接口名" },
  ]);
});

test("mergeCandidateIntoGlossary：已有同名术语只补 heard 与空 note，不改权重/超级热词/启用状态", () => {
  const existing = [entry("核信接口", { weight: 2, superHot: true, enabled: false, heard: ["和信接口"], note: "" })];
  const result = mergeCandidateIntoGlossary(existing, {
    name: "核信接口",
    note: "内部接口名",
    heard: ["和信接口", "何信接口"],
  });
  assert.equal(result.added, false);
  assert.equal(result.updated, true);
  assert.deepEqual(result.entries[0], {
    term: "核信接口",
    weight: 2,
    superHot: true,
    enabled: false,
    heard: ["和信接口", "何信接口"],
    note: "内部接口名",
  });

  // 已有非空说明时不被候选覆盖
  const withNote = mergeCandidateIntoGlossary(
    [entry("核信接口", { note: "原来的说明" })],
    { name: "核信接口", note: "新说明", heard: [] },
  );
  assert.equal(withNote.entries[0].note, "原来的说明");
  assert.equal(withNote.entries[0].heard, undefined, "没有 heard 时不写空数组");
  assert.equal(withNote.updated, false, "什么都没变时不算改动（写盘会被跳过）");
});

test("mergeCandidateIntoGlossary：候选没有带来新写法也没有空说明可补时 updated 为 false（Nit 3）", () => {
  const existing = [entry("核信接口", { heard: ["和信接口"], note: "内部接口名" })];
  const nothingNew = mergeCandidateIntoGlossary(existing, { name: "核信接口", note: "新说明", heard: ["和信接口"] });
  assert.equal(nothingNew.added, false);
  assert.equal(nothingNew.updated, false, "没有新写法、说明也不空：不改词条");
  assert.deepEqual(nothingNew.entries, existing);
  assert.equal(nothingNew.entries[0], existing[0], "没改动时原样返回同一个对象");
});

test("removeCandidatesByName：按 termKey 移除已加入或已忽略的候选", () => {
  const entries = [candidate("核信接口"), candidate("Magpie"), candidate("Alma")];
  assert.deepEqual(
    removeCandidatesByName(entries, ["核信接口", "ALMA"]).map((item) => item.name),
    ["Magpie"],
  );
  assert.equal(removeCandidatesByName(entries, []).length, 3);
});
