// 术语库纯逻辑与磁盘行为：词条校验、判重、截断顺序、vocabulary 生成、原子写、损坏备份、导入导出。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  addEntry,
  backupCorruptGlossary,
  buildVocabulary,
  checkHeardSubmission,
  clampNote,
  countInvalidSameTerm,
  deleteEntry,
  exportGlossary,
  formatExport,
  mergeImported,
  mutateGlossary,
  normalizeEntries,
  normalizeEntry,
  normalizeHeard,
  parseGlossaryText,
  parseImportText,
  patchEntry,
  readGlossary,
  termKey,
  validateTerm,
  validateWeight,
  writeGlossaryAtomic,
} from "../plugin/glossary.ts";
import type { GlossaryEntry } from "../plugin/glossary.ts";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vg-glossary-test-"));
}

function entry(term: string, overrides: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return { term, weight: 4, superHot: false, enabled: true, ...overrides };
}

// ---------------------------------------------------------------------------
// 词条校验
// ---------------------------------------------------------------------------

test("validateTerm：合法术语（中文、ASCII、混合）通过并去首尾空白", () => {
  assert.deepEqual(validateTerm("  Magpie  "), { ok: true, value: "Magpie" });
  assert.deepEqual(validateTerm("祺元"), { ok: true, value: "祺元" });
  assert.deepEqual(validateTerm("Alma 语音"), { ok: true, value: "Alma 语音" });
  assert.deepEqual(validateTerm("qwen-audio-3.1-asr-flash"), { ok: true, value: "qwen-audio-3.1-asr-flash" });
});

test("validateTerm：空、非字符串、控制字符、超长与片段过多都被拒绝", () => {
  assert.equal(validateTerm("").ok, false);
  assert.equal(validateTerm("   ").ok, false);
  assert.equal(validateTerm(42).ok, false);
  assert.equal(validateTerm("a\u0000b").ok, false);
  assert.equal(validateTerm("a\nb").ok, false);
  // 含非 ASCII：与 ASCII 字符合计 15 个字符（空格计入）
  assert.equal(validateTerm("一二三四五六七八九十一二三四五").ok, true);
  assert.equal(validateTerm("一二三四五六七八九十一二三四五六").ok, false);
  assert.equal(validateTerm("a b c d e f g").ok, true);
  assert.equal(validateTerm("a b c d e f g h").ok, false);
  assert.equal(validateTerm("Alma 语音术语库增强插件的名称").ok, false);
});

test("validateWeight：1～5 的整数通过，越界、小数与非数字被拒绝", () => {
  for (const w of [1, 2, 3, 4, 5]) assert.deepEqual(validateWeight(w), { ok: true, value: w });
  for (const w of [0, 6, -1, 4.5, "4", Number.NaN, null, undefined, 100]) {
    assert.equal(validateWeight(w).ok, false, `weight ${String(w)} 应被拒绝`);
  }
});

test("termKey：去掉首尾空白后只把 ASCII 字母转小写", () => {
  assert.equal(termKey("  Magpie "), "magpie");
  assert.equal(termKey("ALMA"), "alma");
  assert.equal(termKey("祺元"), "祺元");
  assert.equal(termKey("Alma语音"), "alma语音");
});

test("normalizeEntry：skip 模式拒绝违规权重，repair 模式改成默认权重并计数", () => {
  const skip = normalizeEntry({ term: "Magpie", weight: 9 });
  assert.equal(skip.ok, false);
  const repair = normalizeEntry({ term: "Magpie", weight: 9 }, "repair");
  assert.equal(repair.ok, true);
  assert.equal(repair.ok && repair.value.entry.weight, 4);
  assert.equal(repair.ok && repair.value.repairedWeight, true);

  const missing = normalizeEntry({ term: "Alma" });
  assert.equal(missing.ok, true);
  assert.equal(missing.ok && missing.value.entry.weight, 4);
  assert.equal(missing.ok && missing.value.entry.superHot, false);
  assert.equal(missing.ok && missing.value.entry.enabled, true);
  assert.equal(missing.ok && missing.value.repairedWeight, false);
});

test("normalizeEntry：保留词条上的未知字段", () => {
  const result = normalizeEntry({ term: "Magpie", weight: 4, note: "老板的项目", tag: 7 });
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.value.entry.note, "老板的项目");
  assert.equal(result.ok && result.value.entry.tag, 7);
});

test("normalizeEntries：判重大小写不敏感、保留先出现的一条、统计跳过与修正", () => {
  const result = normalizeEntries(
    [
      { term: "Magpie", weight: 5 },
      { term: "magpie", weight: 2 },
      { term: "  MAGPIE ", weight: 1 },
      { term: "祺元", weight: 4 },
      { term: "祺元", weight: 4 },
      { term: "洛柯", weight: 0 },
      { term: "", weight: 4 },
      { term: "璇枢", weight: 3 },
    ],
    "repair",
  );
  assert.equal(result.entries.length, 4);
  assert.deepEqual(
    result.entries.map((e) => e.term),
    ["Magpie", "祺元", "洛柯", "璇枢"],
  );
  assert.equal(result.entries[0].weight, 5, "重复术语保留先出现的一条的权重");
  assert.equal(result.entries[2].weight, 4, "权重违规的那条被改成默认权重");
  assert.equal(result.skipped, 4);
  assert.equal(result.repaired, 1, "只有权重违规的那条计入修正");
  assert.ok(result.reasons.includes("术语重复"));
});

// ---------------------------------------------------------------------------
// 截断与 vocabulary 生成
// ---------------------------------------------------------------------------

test("buildVocabulary：零启用或全停用时 vocabulary 为 undefined", () => {
  assert.equal(buildVocabulary([]).vocabulary, undefined);
  const disabled = buildVocabulary([entry("Magpie", { enabled: false }), entry("祺元", { enabled: false, superHot: true })]);
  assert.equal(disabled.vocabulary, undefined);
  assert.equal(disabled.hotwords, 0);
  assert.equal(disabled.superHotwords, 0);
});

test("buildVocabulary：超级热词权重 50 且排在最前，其余按权重降序、同权重按文件顺序", () => {
  const built = buildVocabulary([
    entry("A", { weight: 2 }),
    entry("B", { weight: 5 }),
    entry("C", { weight: 5 }),
    entry("D", { weight: 4 }),
    entry("E", { weight: 1, superHot: true }),
  ]);
  assert.deepEqual(Object.keys(built.vocabulary ?? {}), ["E", "B", "C", "D", "A"]);
  assert.deepEqual(built.vocabulary, { E: 50, B: 5, C: 5, D: 4, A: 2 });
  assert.equal(built.hotwords, 5);
  assert.equal(built.superHotwords, 1);
  assert.equal(built.truncated, 0);
});

test("buildVocabulary：停用词条不进入 vocabulary 也不占额度", () => {
  const built = buildVocabulary([
    entry("Magpie", { enabled: false, weight: 5 }),
    entry("Alma", { weight: 3 }),
    entry("祺元", { enabled: false, superHot: true }),
  ]);
  assert.deepEqual(built.vocabulary, { Alma: 3 });
  assert.equal(built.hotwords, 1);
  assert.equal(built.superHotwords, 0);
});

test("buildVocabulary：重复术语只保留先出现的一条", () => {
  const built = buildVocabulary([entry("Magpie", { weight: 5 }), entry(" magpie ", { weight: 2 })]);
  assert.deepEqual(built.vocabulary, { Magpie: 5 });
  assert.equal(built.hotwords, 1);
});

test("buildVocabulary：超级热词按文件顺序只取前 50 个，其余被丢弃", () => {
  const entries: GlossaryEntry[] = [];
  for (let i = 0; i < 60; i += 1) entries.push(entry(`超级${i}`, { superHot: true, weight: 4 }));
  const built = buildVocabulary(entries);
  const keys = Object.keys(built.vocabulary ?? {});
  assert.equal(keys.length, 50);
  assert.equal(built.superHotwords, 50);
  assert.equal(keys[0], "超级0");
  assert.equal(keys[49], "超级49");
  assert.equal(keys.includes("超级50"), false);
  assert.ok(Object.values(built.vocabulary ?? {}).every((w) => w === 50));
  assert.equal(built.truncated, 10);
});

test("buildVocabulary：总热词上限 2000，超级热词优先占位，权重低的先被截断", () => {
  const entries: GlossaryEntry[] = [];
  for (let i = 0; i < 60; i += 1) entries.push(entry(`超级${i}`, { superHot: true }));
  for (let i = 0; i < 2040; i += 1) entries.push(entry(`普通${i}`, { weight: 4 }));
  // 一个权重 1 的词条排在最后，应先被截断
  entries.push(entry("低权重", { weight: 1 }));

  const built = buildVocabulary(entries);
  const keys = Object.keys(built.vocabulary ?? {});
  assert.equal(keys.length, 2000);
  const fiftyCount = Object.values(built.vocabulary ?? {}).filter((w) => w === 50).length;
  assert.equal(fiftyCount, 50);
  assert.equal(built.superHotwords, 50);
  assert.equal(built.hotwords, 2000);
  assert.equal(keys.includes("低权重"), false, "权重 1 的词条应被截断");
  assert.equal(keys.includes("普通1949"), true, "第 1950 个普通词条是最后保留的一个");
  assert.equal(keys.includes("普通1950"), false);
  assert.equal(built.truncated, 60 + 2040 + 1 - 2000);
});

// ---------------------------------------------------------------------------
// 读盘、写盘、损坏备份
// ---------------------------------------------------------------------------

test("parseGlossaryText：合法结构与未知字段，version 或结构不符按损坏处理", () => {
  const ok = parseGlossaryText(
    JSON.stringify({
      version: 1,
      entries: [{ term: "Magpie", weight: 4, superHot: true, enabled: true, note: "保留我" }],
    }),
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.entries[0].note, "保留我");
  assert.equal(ok.ok && ok.entries[0].superHot, true);

  assert.equal(parseGlossaryText("{ not json").ok, false);
  assert.equal(parseGlossaryText("[]").ok, false);
  assert.equal(parseGlossaryText(JSON.stringify({ version: 2, entries: [] })).ok, false);
  assert.equal(parseGlossaryText(JSON.stringify({ version: 1, entries: {} })).ok, false);
});

test("readGlossary：文件不存在视为空词库，不报错", () => {
  const dir = tempDir();
  try {
    const result = readGlossary(path.join(dir, "glossary.json"));
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.exists, false);
    assert.deepEqual(result.ok && result.entries, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeGlossaryAtomic + readGlossary：原子写不留临时文件，未知字段原样带回", () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    writeGlossaryAtomic([entry("Magpie", { note: "外部备注" })], file);
    const listed = fs.readdirSync(dir).sort();
    assert.deepEqual(listed, ["exports", "glossary.json", "logs"]);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".tmp-")), [], "原子写不留临时文件");
    const read = readGlossary(file);
    assert.equal(read.ok, true);
    assert.equal(read.ok && read.exists, true);
    assert.equal(read.ok && (read.entries[0] as Record<string, unknown>).note, "外部备注");
    assert.ok(fs.existsSync(path.join(dir, "exports")));
    assert.ok(fs.existsSync(path.join(dir, "logs")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutateGlossary：以磁盘最新内容为基合并，外部编辑的改动不被抹掉", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    writeGlossaryAtomic([entry("Magpie")], file);
    // 模拟外部编辑器新增一条并改了备注
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, entries: [entry("Magpie", { weight: 5 }), entry("外部新增", { note: "外部" })] }),
      "utf-8",
    );
    await mutateGlossary((current) => addEntry(current, "Alma", 3), file);
    const after = readGlossary(file);
    assert.equal(after.ok, true);
    const terms = after.ok ? after.entries.map((e) => e.term) : [];
    assert.deepEqual(terms, ["Magpie", "外部新增", "Alma"]);
    assert.equal(after.ok && after.entries[0].weight, 5, "外部改的权重保留");
    assert.equal(after.ok && (after.entries[1] as Record<string, unknown>).note, "外部");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeGlossaryAtomic：改名失败时清掉临时文件并抛出原始错误", () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    // 让目标路径是一个目录：rename 必然失败（Windows 上 EPERM，POSIX 上 EISDIR/ENOTEMPTY）
    fs.mkdirSync(file);
    assert.throws(() => writeGlossaryAtomic([entry("Magpie")], file));
    const leftovers = fs.readdirSync(dir).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, [], "失败后不留临时文件");
    assert.ok(fs.statSync(file).isDirectory(), "目标路径没有被破坏");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutateGlossary：术语库损坏时拒绝写盘并抛出 glossary_corrupt", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    fs.writeFileSync(file, "{ broken", "utf-8");
    await assert.rejects(
      () => mutateGlossary((current) => addEntry(current, "Magpie"), file),
      (error: any) => error?.code === "glossary_corrupt",
    );
    assert.equal(fs.readFileSync(file, "utf-8"), "{ broken", "损坏文件不被改写");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutateGlossary：只改写本次动到的词条，外部编辑器写的违规条目原样保留", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    // 外部编辑器写进三条：一条合法、一条权重越界（10）、一条超长（16 字）
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          version: 1,
          entries: [
            { term: "Magpie", weight: 4, superHot: false, enabled: true },
            { term: "手动加的词", weight: 10, superHot: false, enabled: true },
            { term: "一二三四五六七八九十一二三四五六", weight: 3, superHot: false, enabled: true },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );

    await mutateGlossary((current) => addEntry(current, "Alma", 3), file);

    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.deepEqual(
      raw.entries.map((e: any) => e.term),
      ["Magpie", "手动加的词", "一二三四五六七八九十一二三四五六", "Alma"],
      "违规条目没有被静默删掉，新词条追加在末尾",
    );
    assert.equal(raw.entries[1].weight, 10, "违规条目原样写回");
    assert.equal(raw.entries[2].weight, 3);

    // 只改 Magpie 的权重：违规条目仍在，Alma 的改动也保留
    await mutateGlossary((current) => patchEntry(current, "Magpie", { weight: 5 }), file);
    const again = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.deepEqual(
      again.entries.map((e: any) => e.term),
      ["Magpie", "手动加的词", "一二三四五六七八九十一二三四五六", "Alma"],
    );
    assert.equal(again.entries[0].weight, 5);

    // 删除 Magpie：只剩它被删，违规条目仍然在
    await mutateGlossary((current) => deleteEntry(current, "magpie"), file);
    const removed = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.deepEqual(
      removed.entries.map((e: any) => e.term),
      ["手动加的词", "一二三四五六七八九十一二三四五六", "Alma"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutateGlossary：重名条目跟着主条目走，删除时大小写变体一起清掉", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        entries: [
          { term: "Magpie", weight: 4, superHot: false, enabled: true },
          { term: "magpie", weight: 2, superHot: false, enabled: true },
        ],
      }),
      "utf-8",
    );

    await mutateGlossary((current) => addEntry(current, "Alma"), file);
    const kept = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.deepEqual(
      kept.entries.map((e: any) => e.term),
      ["Magpie", "magpie", "Alma"],
      "主条目还在时，外部写的同名条目原样保留",
    );

    await mutateGlossary((current) => deleteEntry(current, "Magpie"), file);
    const deleted = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.deepEqual(
      deleted.entries.map((e: any) => e.term),
      ["Alma"],
      "删掉 Magpie 时同名变体一起消失，不会变成删不掉",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("countInvalidSameTerm：如实数出被读盘跳过、但术语同名的违规条目（N3）", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        entries: [
          { term: "Alma", weight: 10, superHot: false, enabled: true },
          { term: "Alma", weight: 3, superHot: false, enabled: true },
          { term: "alma", weight: "x", superHot: false, enabled: true },
          { term: "Magpie", weight: 10, superHot: false, enabled: true },
          "Alma",
        ],
      }),
      "utf-8",
    );
    // 违规 Alma 有两条（权重越界 10 / 权重不是数字），第三条是合法 Alma，第四条是违规 Magpie，第五条不是对象
    assert.equal(countInvalidSameTerm(file, "Alma"), 2, "大小写不敏感；合法条目与非对象的原始条目都不算");
    assert.equal(countInvalidSameTerm(file, "ALMA"), 2);
    assert.equal(countInvalidSameTerm(file, "Magpie"), 1);
    assert.equal(countInvalidSameTerm(file, "祺元"), 0);

    // 删掉合法 Alma 后，违规 Alma 仍留在文件里（M2 的「不删别人写的东西」），计数照旧
    await mutateGlossary((current) => deleteEntry(current, "Alma"), file);
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.deepEqual(
      raw.entries.map((e: any) => (typeof e === "string" ? e : e.term)),
      ["Alma", "alma", "Magpie", "Alma"],
    );
    assert.equal(countInvalidSameTerm(file, "Alma"), 2);

    // 文件不存在与损坏都按 0 处理，不抛错
    assert.equal(countInvalidSameTerm(path.join(dir, "nope.json"), "Alma"), 0);
    fs.writeFileSync(file, "{ broken", "utf-8");
    assert.equal(countInvalidSameTerm(file, "Alma"), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutateGlossary：本次操作没改动任何词条时不写盘", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [{ term: "Magpie" }] }), "utf-8");
    const before = fs.readFileSync(file, "utf-8");

    // 重复新增与删除不存在的词都不改任何条目
    await mutateGlossary((current) => current, file);
    await mutateGlossary((current) => deleteEntry(current, "不存在"), file);
    assert.equal(fs.readFileSync(file, "utf-8"), before, "no-op 不重写文件（连字段补齐都不做）");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("backupCorruptGlossary：复制成 glossary.corrupt-<时间戳>.json，同一份内容只备份一次", () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    fs.writeFileSync(file, "{ broken", "utf-8");
    const now = new Date("2026-12-27T03:04:05.000Z");
    const first = backupCorruptGlossary(file, now);
    assert.ok(first && first.includes("glossary.corrupt-20261227T030405Z.json"));
    const second = backupCorruptGlossary(file, now);
    assert.equal(second, null, "同一份内容不重复备份");
    const backups = fs.readdirSync(dir).filter((name) => name.startsWith("glossary.corrupt-"));
    assert.equal(backups.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("addEntry / patchEntry / deleteEntry：按术语大小写不敏感匹配", () => {
  let entries: GlossaryEntry[] = [];
  entries = addEntry(entries, "  Magpie ", 5, true);
  entries = addEntry(entries, "Alma");
  assert.equal(entries[0].term, "Magpie");
  assert.equal(entries[0].superHot, true);
  assert.equal(entries[1].weight, 4);

  entries = patchEntry(entries, "magpie", { weight: 2, enabled: false });
  assert.equal(entries[0].weight, 2);
  assert.equal(entries[0].enabled, false);
  assert.equal(entries[0].superHot, true, "未指定的字段保持不变");

  entries = deleteEntry(entries, "ALMA");
  assert.deepEqual(
    entries.map((e) => e.term),
    ["Magpie"],
  );
});

// ---------------------------------------------------------------------------
// 导入与导出
// ---------------------------------------------------------------------------

test("parseImportText：每行一个词的纯文本，默认权重 4、启用、超级热词关", () => {
  const result = parseImportText("# 注释行\nMagpie\n\n祺元\n 洛柯 \n");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.entries.map((e) => [e.term, e.weight, e.superHot, e.enabled]),
    [
      ["Magpie", 4, false, true],
      ["祺元", 4, false, true],
      ["洛柯", 4, false, true],
    ],
  );
  assert.equal(result.skipped, 0);
});

test("parseImportText：JSON 导入修正违规权重并统计跳过，损坏 JSON 整次拒绝", () => {
  const result = parseImportText(
    JSON.stringify({
      version: 1,
      entries: [
        { term: "Magpie", weight: 5, superHot: true, enabled: true },
        { term: "洛柯", weight: 99 },
        { term: "", weight: 4 },
        { term: "璇枢", weight: 3, enabled: false },
      ],
    }),
    "repair",
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.entries.length, 3);
  assert.equal(result.entries[1].weight, 4);
  assert.equal(result.repaired, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.entries[2].enabled, false);

  assert.equal(parseImportText("{ not json").ok, false);
  assert.equal(parseImportText(JSON.stringify({ version: 2, entries: [] })).ok, false);
  assert.equal(parseImportText(JSON.stringify({ version: 1, entries: [] })).ok, false);
  assert.equal(parseImportText("   \n  ").ok, false);
});

test("parseImportText：以 [ 开头的非法 JSON 回落到逐行文本，以 { 开头仍整次拒绝", () => {
  const lines = parseImportText("[一期]播报\n[二期]播报\n");
  assert.equal(lines.ok, true);
  assert.deepEqual(
    lines.ok && lines.entries.map((e) => e.term),
    ["[一期]播报", "[二期]播报"],
  );

  const jsonArray = parseImportText(JSON.stringify([{ term: "Magpie" }, { term: "Alma" }]));
  assert.equal(jsonArray.ok, true);
  assert.deepEqual(
    jsonArray.ok && jsonArray.entries.map((e) => e.term),
    ["Magpie", "Alma"],
  );

  // 以 { 开头但 JSON 语法错误：整次拒绝，不回落成词条
  assert.equal(parseImportText("{ not json").ok, false);
  assert.equal(parseImportText('{"version":1}').ok, false, "缺 entries 数组");
  assert.equal(parseImportText('{"version":1,"entries":"x"}').ok, false);
});

test("mergeImported：追加合并且不覆盖现有词条，重复项计入去重", () => {
  const existing = [entry("Magpie", { weight: 5 }), entry("祺元", { superHot: true })];
  const imported = parseImportText(JSON.stringify({ version: 1, entries: [{ term: "magpie", weight: 1 }, { term: "璇枢" }] }));
  assert.equal(imported.ok, true);
  if (!imported.ok) return;
  const merged = mergeImported(existing, imported.entries);
  assert.deepEqual(
    merged.entries.map((e) => e.term),
    ["Magpie", "祺元", "璇枢"],
  );
  assert.equal(merged.entries[0].weight, 5, "现有词条不被覆盖");
  assert.equal(merged.added, 1);
  assert.equal(merged.deduped, 1);
});

test("formatExport + exportGlossary：导出 JSON 可原样导入，条目字段一致", () => {
  const dir = tempDir();
  try {
    const entries = [entry("Magpie", { weight: 5 }), entry("祺元", { superHot: true, weight: 3 }), entry("停用词", { enabled: false })];
    const text = formatExport(entries);
    const reimport = parseImportText(text);
    assert.equal(reimport.ok, true);
    assert.deepEqual(reimport.ok && reimport.entries, entries);

    const target = exportGlossary(entries, new Date("2026-12-27T03:04:05.000Z"), path.join(dir, "exports"));
    assert.ok(target.endsWith(path.join("exports", "glossary-20261227T030405Z.json")));
    const roundTrip = parseImportText(fs.readFileSync(target, "utf-8"));
    assert.equal(roundTrip.ok, true);
    assert.deepEqual(roundTrip.ok && roundTrip.entries, entries);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// v2：heard 与 note 字段
// ---------------------------------------------------------------------------

test("normalizeHeard：trim、丢空串与与术语相同的项、按 termKey 去重；类型不符或某项非法即违规", () => {
  assert.deepEqual(normalizeHeard(undefined, "核信接口"), { ok: true, value: [] });
  assert.deepEqual(normalizeHeard(null, "核信接口"), { ok: true, value: [] });
  assert.deepEqual(normalizeHeard([" 和信接口 ", "", "   ", "核信接口", "和信接口"], "核信接口"), {
    ok: true,
    value: ["和信接口"],
  });
  assert.deepEqual(normalizeHeard(["Make Pie", "make pie"], "Magpie"), { ok: true, value: ["Make Pie"] });
  assert.equal(normalizeHeard("不是数组", "核信接口").ok, false);
  assert.equal(normalizeHeard([42], "核信接口").ok, false);
  assert.equal(normalizeHeard(["一二三四五六七八九十一二三四五六"], "核信接口").ok, false, "单项超过 15 个字符");
  const nine = Array.from({ length: 9 }, (_, index) => `错写${index}`);
  const tooMany = normalizeHeard(nine, "核信接口");
  assert.equal(tooMany.ok, false);
  assert.ok(!tooMany.ok && tooMany.reason.includes("8"));
});

test("normalizeEntry：heard 与 note 缺失时不写回空字段，旧格式词条字段不变（AC12）", () => {
  const legacy = normalizeEntry({ term: "Magpie", weight: 4, superHot: false, enabled: true });
  assert.equal(legacy.ok, true);
  assert.deepEqual(legacy.ok && legacy.value.entry, { term: "Magpie", weight: 4, superHot: false, enabled: true });
  assert.equal(legacy.ok && "heard" in legacy.value.entry, false);

  const withHeard = normalizeEntry({
    term: "核信接口",
    weight: 4,
    heard: [" 和信接口 ", "和信接口", "核信接口"],
    note: " 内部接口名 ",
  });
  assert.equal(withHeard.ok, true);
  assert.deepEqual(withHeard.ok && withHeard.value.entry.heard, ["和信接口"]);
  assert.equal(withHeard.ok && withHeard.value.entry.note, "内部接口名");

  // note 不是字符串按空串处理；过长截断到 60 字符
  const badNote = normalizeEntry({ term: "Alma", note: 42 });
  assert.equal(badNote.ok, true);
  assert.equal(badNote.ok && "note" in badNote.value.entry, false);
  const longNote = normalizeEntry({ term: "Alma", note: "说明".repeat(50) });
  assert.equal(longNote.ok, true);
  assert.equal(longNote.ok && String(longNote.value.entry.note).length, 60);
});

test("normalizeEntry：heard 违规时整条词条按违规处理（读盘跳过、面板拒绝）", () => {
  assert.equal(normalizeEntry({ term: "核信接口", heard: "不是数组" }).ok, false);
  assert.equal(normalizeEntry({ term: "核信接口", heard: ["超长超长超长超长超长超长超长超长的写法"] }).ok, false);
  const nine = Array.from({ length: 9 }, (_, index) => `错写${index}`);
  assert.equal(normalizeEntry({ term: "核信接口", heard: nine }).ok, false);

  const parsed = parseGlossaryText(
    JSON.stringify({
      version: 1,
      entries: [
        { term: "核信接口", heard: ["和信接口"] },
        { term: "违规词条", heard: 42 },
      ],
    }),
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ok && parsed.entries.length, 1);
  assert.equal(parsed.ok && parsed.skipped, 1);
});

test("checkHeardSubmission：与别的词条术语相同、或被别的词条声明都拒绝；本词条自己不算", () => {
  const entries: GlossaryEntry[] = [
    entry("核信接口", { heard: ["和信接口"] }),
    entry("Alma", { heard: ["Omer"] }),
    entry("停用词", { heard: ["停用错写"], enabled: false }),
  ];
  assert.equal(checkHeardSubmission(entries, "新词", ["全新的错写"]), null);
  const alreadyDeclared = checkHeardSubmission(entries, "新词", ["和信接口"]);
  assert.ok(alreadyDeclared && alreadyDeclared.reason.includes("已被词条「核信接口」声明"));
  const sameTerm = checkHeardSubmission(entries, "新词", ["Alma"]);
  assert.ok(sameTerm && sameTerm.reason.includes("与词条「Alma」的术语相同"));
  const declared = checkHeardSubmission(entries, "新词", ["omer"]);
  assert.ok(declared && declared.reason.includes("已被词条「Alma」声明"));
  const declaredByDisabled = checkHeardSubmission(entries, "新词", ["停用错写"]);
  assert.ok(declaredByDisabled && declaredByDisabled.reason.includes("停用词"));
  // 编辑自己的 heard 时，同名条目自己不算冲突
  assert.equal(checkHeardSubmission(entries, "核信接口", ["和信接口", "何信接口"]), null);
});

test("addEntry / patchEntry：带上并改写 heard 与 note，清空时删掉字段（AC12）", () => {
  let entries = addEntry([], "核信接口", 4, false, { heard: ["和信接口"], note: "内部接口名" });
  assert.deepEqual(entries[0], {
    term: "核信接口",
    weight: 4,
    superHot: false,
    enabled: true,
    heard: ["和信接口"],
    note: "内部接口名",
  });
  entries = patchEntry(entries, "核信接口", { heard: ["和信接口", "何信接口"] });
  assert.deepEqual(entries[0].heard, ["和信接口", "何信接口"]);
  entries = patchEntry(entries, "核信接口", { heard: [] });
  assert.equal("heard" in entries[0], false);
  entries = patchEntry(entries, "核信接口", { note: "  " });
  assert.equal("note" in entries[0], false);

  const plain = addEntry([], "Magpie");
  assert.equal("heard" in plain[0], false);
  assert.equal("note" in plain[0], false);
});

test("patchEntry / addEntry：说明按 PRD 截断到 60 个字符，与读盘同一口径（Minor 1）", () => {
  const longNote = "说".repeat(80);
  const added = addEntry([], "核信接口", 4, false, { note: longNote });
  assert.equal(String(added[0].note).length, 60, "addEntry 写说明时截断");

  const patched = patchEntry(added, "核信接口", { note: "明".repeat(80) });
  assert.equal(String(patched[0].note).length, 60, "patchEntry 写说明时截断");
  assert.equal(String(patched[0].note), "明".repeat(60));

  // 恰好 60 个字符不截；首尾空白先 trim 再算长度
  const exact = patchEntry(patched, "核信接口", { note: `  ${"字".repeat(60)}  ` });
  assert.equal(String(exact[0].note), "字".repeat(60));

  // 与 normalizeEntry（读盘）口径一致：写进去的说明读回来一字不差
  const reread = normalizeEntry(patched[0], "skip");
  assert.equal(reread.ok, true);
  assert.equal(reread.ok && reread.value.entry.note, "明".repeat(60));
});

test("clampNote：trim 后截断到 60 字符，非字符串按空串", () => {
  assert.equal(clampNote("  内部接口名  "), "内部接口名");
  assert.equal(clampNote("字".repeat(59)).length, 59);
  assert.equal(clampNote("字".repeat(60)).length, 60);
  assert.equal(clampNote("字".repeat(61)).length, 60);
  assert.equal(clampNote("   "), "");
  assert.equal(clampNote(undefined), "");
  assert.equal(clampNote(42), "");
  assert.equal(clampNote(["x"]), "");
});

test("mutateGlossary：面板写盘落规范化后的 heard，外部违规条目里的 heard 原样保留（AC12）", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "glossary.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        entries: [
          { term: "核信接口", weight: 4, superHot: false, enabled: true, heard: ["和信接口"] },
          { term: "外部违规", weight: 10, superHot: false, enabled: true, heard: ["外部错写"] },
        ],
      }),
      "utf-8",
    );

    await mutateGlossary(
      (current) => patchEntry(current, "核信接口", { heard: ["和信接口", "何信接口"] }),
      file,
    );
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.deepEqual(raw.entries[0].heard, ["和信接口", "何信接口"]);
    assert.deepEqual(raw.entries[1].heard, ["外部错写"], "违规条目连带它的 heard 原样写回");
    assert.equal(raw.entries[1].weight, 10);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("导入导出带 heard 与 note：导出后导入不丢，纯文本导入不带 heard（AC12）", () => {
  const entries = [
    entry("核信接口", { heard: ["和信接口"], note: "内部接口名" }),
    entry("Magpie", { weight: 5 }),
  ];
  const text = formatExport(entries);
  const reimport = parseImportText(text);
  assert.equal(reimport.ok, true);
  assert.deepEqual(
    reimport.ok && reimport.entries[0].heard,
    ["和信接口"],
  );
  assert.equal(reimport.ok && reimport.entries[0].note, "内部接口名");
  assert.equal(reimport.ok && "heard" in (reimport.entries[1] as Record<string, unknown>), false);

  const plain = parseImportText("核信接口\nMagpie\n");
  assert.equal(plain.ok, true);
  assert.equal(plain.ok && "heard" in (plain.entries[0] as Record<string, unknown>), false, "纯文本导入不带 heard");
});

test("buildVocabulary：heard 不进 vocabulary 也不占额度", () => {
  const built = buildVocabulary([
    entry("核信接口", { heard: ["和信接口", "何信接口"], weight: 4 }),
    entry("只有写法", { enabled: false, heard: ["写法"] }),
  ]);
  assert.deepEqual(built.vocabulary, { 核信接口: 4 });
  assert.equal(built.hotwords, 1);
});
