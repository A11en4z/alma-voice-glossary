// 易听成写法纠正：替换规则构建与一次扫描的精确替换。
// 只做精确匹配（中文子串、纯 ASCII 整词边界且大小写不敏感），不做拼音近似、不改写整句、不记文本。
import { asciiLower, entryHeard, termKey } from "./glossary.ts";
import type { GlossaryEntry } from "./glossary.ts";

export type HeardFixRule = {
  /** 易听成写法（规范化后的原文，匹配 ASCII 时按小写比较）。 */
  heard: string;
  heardKey: string;
  /** 替换成的正词（词条术语）。 */
  term: string;
  /** 纯 ASCII 写法才做整词边界与大小写不敏感匹配。 */
  ascii: boolean;
};

export type HeardFixPlan = {
  rules: HeardFixRule[];
  /** 按写法首字符（ASCII 小写）分桶，每个桶内按写法长度降序。 */
  buckets: Map<string, HeardFixRule[]>;
  /** 被剔除的规则数：写法与任一词条术语相同、或被两个术语同时声明。写进转写日志的 `heardSkipped` 字段。 */
  skipped: number;
};

const ASCII_ALNUM = /^[A-Za-z0-9]$/;
const NON_ASCII = /[^\x00-\x7f]/;

export function isAsciiHeard(heard: string): boolean {
  return !NON_ASCII.test(heard);
}

/**
 * 构建替换规则。只取启用词条；写法与任一词条术语（含停用词条）相同、或被两个不同术语声明时剔除。
 * 歧义不猜：停用词条声明的写法同样计入歧义判断，宁可这条规则不生效。
 */
export function buildHeardFixRules(entries: GlossaryEntry[]): HeardFixPlan {
  const termKeys = new Set<string>();
  const declarations = new Map<string, Set<string>>();
  for (const entry of entries) {
    const key = termKey(entry.term);
    if (key === "") continue;
    termKeys.add(key);
    for (const raw of entryHeard(entry)) {
      const heardKey = termKey(raw);
      if (heardKey === "") continue;
      const declared = declarations.get(heardKey);
      if (declared) declared.add(key);
      else declarations.set(heardKey, new Set([key]));
    }
  }

  const rules: HeardFixRule[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const entry of entries) {
    if (entry.enabled !== true) continue;
    const selfKey = termKey(entry.term);
    if (selfKey === "") continue;
    const term = entry.term.trim();
    for (const raw of entryHeard(entry)) {
      const heard = raw.trim();
      const heardKey = termKey(heard);
      if (heard === "" || heardKey === "") continue;
      // 写法与任一词条术语相同（含停用词条）：这条规则保护正词
      if (termKeys.has(heardKey) || heardKey === selfKey) {
        skipped += 1;
        continue;
      }
      // 写法被两个不同术语声明：歧义不猜
      if ((declarations.get(heardKey)?.size ?? 0) > 1) {
        skipped += 1;
        continue;
      }
      const id = `${heardKey}\u0000${selfKey}`;
      if (seen.has(id)) continue;
      seen.add(id);
      rules.push({ heard, heardKey, term, ascii: isAsciiHeard(heard) });
    }
  }

  rules.sort((a, b) => b.heard.length - a.heard.length);
  const buckets = new Map<string, HeardFixRule[]>();
  for (const rule of rules) {
    const bucketKey = asciiLower(rule.heard[0] ?? "");
    const bucket = buckets.get(bucketKey);
    if (bucket) bucket.push(rule);
    else buckets.set(bucketKey, [rule]);
  }
  return { rules, buckets, skipped };
}

function matchesAt(text: string, index: number, rule: HeardFixRule): boolean {
  const length = rule.heard.length;
  if (index + length > text.length) return false;
  if (rule.ascii) {
    if (asciiLower(text.slice(index, index + length)) !== rule.heardKey) return false;
    const before = index > 0 ? text[index - 1] : "";
    const after = index + length < text.length ? text[index + length] : "";
    if (ASCII_ALNUM.test(before) || ASCII_ALNUM.test(after)) return false;
    return true;
  }
  // 含非 ASCII 的写法按子串精确匹配（大小写敏感）
  return text.slice(index, index + length) === rule.heard;
}

/**
 * 一次从左到右扫描：每个位置按写法长度降序尝试当前桶里的规则，命中就写出正词并跳过写法长度，
 * 未命中就原样写一个字符。一次扫描保证替换结果不会被再次替换。
 */
export function applyHeardFix(
  text: string,
  plan: HeardFixPlan | null | undefined,
): { text: string; fixed: number } {
  if (!plan || plan.rules.length === 0 || text === "") return { text, fixed: 0 };
  let out = "";
  let fixed = 0;
  let index = 0;
  while (index < text.length) {
    const bucket = plan.buckets.get(asciiLower(text[index]));
    let matched: HeardFixRule | null = null;
    if (bucket) {
      for (const rule of bucket) {
        if (matchesAt(text, index, rule)) {
          matched = rule;
          break;
        }
      }
    }
    if (matched) {
      out += matched.term;
      index += matched.heard.length;
      fixed += 1;
    } else {
      out += text[index];
      index += 1;
    }
  }
  return { text: out, fixed };
}

/** 一次到位：构建规则并替换。规则为空时原样返回。 */
export function fixHeardText(entries: GlossaryEntry[], text: string): { text: string; fixed: number } {
  return applyHeardFix(text, buildHeardFixRules(entries));
}
