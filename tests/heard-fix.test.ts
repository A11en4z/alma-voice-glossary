// 易听成写法纠正：规则构建（只启用词条、与术语同名剔除、歧义剔除）与一次扫描的精确替换。
import assert from "node:assert/strict";
import test from "node:test";

import { applyHeardFix, buildHeardFixRules, fixHeardText, isAsciiHeard } from "../plugin/heard-fix.ts";
import type { GlossaryEntry } from "../plugin/glossary.ts";

function entry(term: string, heard: string[], overrides: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return { term, weight: 4, superHot: false, enabled: true, heard, ...overrides };
}

// ---------------------------------------------------------------------------
// 替换规则
// ---------------------------------------------------------------------------

test("heard-fix：中文按子串精确替换，AC13 场景「和信接口」改成「核信接口」", () => {
  const entries = [entry("核信接口", ["和信接口"])];
  const result = fixHeardText(entries, "把和信接口的返回补上");
  assert.equal(result.text, "把核信接口的返回补上");
  assert.equal(result.fixed, 1);
});

test("heard-fix：纯 ASCII 写法按整词边界匹配且大小写不敏感", () => {
  const entries = [entry("Magpie", ["make pie"])];
  assert.equal(fixHeardText(entries, "帮我核对 make pie 的配置").text, "帮我核对 Magpie 的配置");
  assert.equal(fixHeardText(entries, "帮我核对 Make Pie 的配置").text, "帮我核对 Magpie 的配置");
  assert.equal(fixHeardText(entries, "MAKE PIE").text, "Magpie");
  // 两侧紧挨 ASCII 字母或数字时不算整词，不替换
  assert.equal(fixHeardText(entries, "xmake pie").text, "xmake pie");
  assert.equal(fixHeardText(entries, "make pie2").text, "make pie2");
  assert.equal(fixHeardText(entries, "make pie").fixed, 1);
});

test("heard-fix：含非 ASCII 的写法按子串精确匹配，大小写敏感", () => {
  const entries = [entry("核信接口", ["Alma 接口"])];
  assert.equal(fixHeardText(entries, "看 Alma 接口 的文档").text, "看 核信接口 的文档");
  assert.equal(fixHeardText(entries, "看 alma 接口 的文档").text, "看 alma 接口 的文档");
});

test("heard-fix：多个写法重叠时长的优先，一次扫描不会二次替换", () => {
  const entries = [entry("核信接口", ["和信", "和信接口"]), entry("玄枢", ["核信"])];
  // 「和信接口」比「和信」长，整段替换成「核信接口」
  assert.equal(fixHeardText(entries, "调一下和信接口").text, "调一下核信接口");

  // 一次扫描：替换出来的「核信接口」不会被「核信 → 玄枢」再改写一次
  const single = fixHeardText(entries, "看和信");
  assert.equal(single.text, "看核信接口");
  assert.equal(single.fixed, 1);
});

test("heard-fix：停用词条不参与替换，但它的写法仍计入歧义判断", () => {
  const disabled = [entry("核信接口", ["和信接口"], { enabled: false })];
  assert.equal(fixHeardText(disabled, "和信接口").text, "和信接口");
  assert.equal(buildHeardFixRules(disabled).rules.length, 0);

  // 启用词条与停用词条声明同一个写法：歧义不猜，两条都不生效
  const conflicting = [
    entry("核信接口", ["和信接口"]),
    entry("河信接口", ["和信接口"], { enabled: false }),
  ];
  const plan = buildHeardFixRules(conflicting);
  assert.equal(plan.rules.length, 0);
  assert.equal(plan.skipped, 1);
  assert.equal(fixHeardText(conflicting, "和信接口").text, "和信接口");
});

test("heard-fix：写法与任一词条术语相同（含停用词条）时剔除该规则", () => {
  const entries = [entry("甲", ["乙"]), entry("乙", [], { enabled: false })];
  const plan = buildHeardFixRules(entries);
  assert.equal(plan.rules.length, 0);
  assert.equal(plan.skipped, 1);
  assert.equal(fixHeardText(entries, "乙").text, "乙");
});

test("heard-fix：同一写法被两个启用词条声明时不替换（歧义不猜）", () => {
  const entries = [entry("核信接口", ["和信接口"]), entry("河信接口", ["和信接口"])];
  const plan = buildHeardFixRules(entries);
  assert.equal(plan.rules.length, 0);
  assert.equal(plan.skipped, 2, "两条规则都被剔除");
  assert.equal(fixHeardText(entries, "和信接口").text, "和信接口");
});

test("heard-fix：未启用纠正（不传 plan / 空词条）时文本原样返回", () => {
  const text = "调一下和信接口";
  assert.deepEqual(applyHeardFix(text, null), { text, fixed: 0 });
  assert.deepEqual(fixHeardText([], text), { text, fixed: 0 });
  assert.deepEqual(fixHeardText([entry("核信接口", [])], text), { text, fixed: 0 });
});

test("heard-fix：同一段文本里的多次替换都计数，空文本与空写法不报错", () => {
  const entries = [entry("核信接口", ["和信接口", "   "]), entry("洛柯", ["洛科"])];
  const result = fixHeardText(entries, "和信接口与洛科，还有和信接口");
  assert.equal(result.text, "核信接口与洛柯，还有核信接口");
  assert.equal(result.fixed, 3);
  assert.deepEqual(fixHeardText(entries, ""), { text: "", fixed: 0 });
});

test("isAsciiHeard：只按是否含非 ASCII 字符判定", () => {
  assert.equal(isAsciiHeard("make pie"), true);
  assert.equal(isAsciiHeard("Alma"), true);
  assert.equal(isAsciiHeard("和信接口"), false);
  assert.equal(isAsciiHeard("Alma 接口"), false);
});
