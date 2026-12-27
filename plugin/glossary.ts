// 术语库：读盘、词条校验、截断、原子写、损坏备份、导入导出。
// 每次转写请求前同步读盘，不缓存。纯逻辑函数与磁盘函数分开放，方便单测直接导入。
import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_WEIGHT,
  EXPORTS_DIR,
  GLOSSARY_FILE,
  MAX_HOTWORDS,
  MAX_SUPER_HOTWORDS,
  PROTECTED_FIELDS,
  SUPER_WEIGHT,
  TERM_MAX_ASCII_SEGMENTS,
  TERM_MAX_CHARS,
  WEIGHT_MAX,
  WEIGHT_MIN,
} from "./constants.ts";

export type GlossaryEntry = {
  term: string;
  weight: number;
  superHot: boolean;
  enabled: boolean;
  [key: string]: unknown;
};

export type InvalidReason = { ok: false; reason: string };
export type Valid<T> = { ok: true; value: T };

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const NON_ASCII = /[^\x00-\x7f]/;

/** 术语去掉首尾空白后按 ASCII 大小写不敏感判重。 */
export function termKey(term: string): string {
  return term.trim().replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export function validateTerm(raw: unknown): Valid<string> | InvalidReason {
  if (typeof raw !== "string") return { ok: false, reason: "术语必须是字符串" };
  const term = raw.trim();
  if (term === "") return { ok: false, reason: "术语为空" };
  if (CONTROL_CHARS.test(term)) return { ok: false, reason: "术语含控制字符" };
  if (NON_ASCII.test(term)) {
    if (Array.from(term).length > TERM_MAX_CHARS) {
      return { ok: false, reason: `术语不得超过 ${TERM_MAX_CHARS} 个字符` };
    }
    return { ok: true, value: term };
  }
  const segments = term.split(/\s+/).filter((s) => s !== "");
  if (segments.length > TERM_MAX_ASCII_SEGMENTS) {
    return { ok: false, reason: `纯 ASCII 术语不得超过 ${TERM_MAX_ASCII_SEGMENTS} 个片段` };
  }
  return { ok: true, value: term };
}

export function validateWeight(raw: unknown): Valid<number> | InvalidReason {
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return { ok: false, reason: `权重必须是 ${WEIGHT_MIN}～${WEIGHT_MAX} 的整数` };
  }
  if (raw < WEIGHT_MIN || raw > WEIGHT_MAX) {
    return { ok: false, reason: `权重必须是 ${WEIGHT_MIN}～${WEIGHT_MAX} 的整数` };
  }
  return { ok: true, value: raw };
}

export type NormalizeMode = "skip" | "repair";

/**
 * 把任意对象规整成词条。skip 模式（读盘、面板新增）遇到违规直接跳过/拒绝；
 * repair 模式（导入）把违规权重改成默认权重并计入修正数量。
 * 词条上的未知字段原样带回，外部编辑器加的备注不会被抹掉。
 */
export function normalizeEntry(
  raw: unknown,
  mode: NormalizeMode = "skip",
): Valid<{ entry: GlossaryEntry; repairedWeight: boolean }> | InvalidReason {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "词条不是对象" };
  }
  const source = raw as Record<string, unknown>;
  const term = validateTerm(source.term);
  if (!term.ok) return term;

  let weight = DEFAULT_WEIGHT;
  let repairedWeight = false;
  if (source.weight === undefined || source.weight === null) {
    weight = DEFAULT_WEIGHT;
  } else {
    const checked = validateWeight(source.weight);
    if (checked.ok) {
      weight = checked.value;
    } else if (mode === "repair") {
      weight = DEFAULT_WEIGHT;
      repairedWeight = true;
    } else {
      return checked;
    }
  }

  const entry: GlossaryEntry = {
    ...source,
    term: term.value,
    weight,
    superHot: typeof source.superHot === "boolean" ? source.superHot : false,
    enabled: typeof source.enabled === "boolean" ? source.enabled : true,
  };
  return { ok: true, value: { entry, repairedWeight } };
}

export function normalizeEntries(
  rawEntries: unknown[],
  mode: NormalizeMode = "skip",
): { entries: GlossaryEntry[]; skipped: number; repaired: number; reasons: string[] } {
  const entries: GlossaryEntry[] = [];
  const reasons: string[] = [];
  let skipped = 0;
  let repaired = 0;
  const seen = new Set<string>();
  for (const raw of rawEntries) {
    const result = normalizeEntry(raw, mode);
    if (!result.ok) {
      skipped += 1;
      reasons.push(result.reason);
      continue;
    }
    const key = termKey(result.value.entry.term);
    if (seen.has(key)) {
      skipped += 1;
      reasons.push("术语重复");
      continue;
    }
    seen.add(key);
    entries.push(result.value.entry);
    if (result.value.repairedWeight) repaired += 1;
  }
  return { entries, skipped, repaired, reasons };
}

export type VocabularyResult = {
  vocabulary: Record<string, number> | undefined;
  hotwords: number;
  superHotwords: number;
  truncated: number;
};

/**
 * 截断顺序固定：先取启用词条里的超级热词（按文件顺序前 50 个），
 * 再从其余启用词条按权重降序、同权重按文件顺序取到总数 2000 为止。
 * 启用词条为零时 vocabulary 为 undefined，调用方整字段省略。
 */
export function buildVocabulary(entries: GlossaryEntry[]): VocabularyResult {
  const seen = new Set<string>();
  const enabled: GlossaryEntry[] = [];
  for (const entry of entries) {
    if (!entry || entry.enabled !== true) continue;
    const key = termKey(entry.term);
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    enabled.push(entry);
  }

  const superHot = enabled.filter((e) => e.superHot === true).slice(0, MAX_SUPER_HOTWORDS);
  const others = enabled
    .filter((e) => e.superHot !== true)
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.weight - a.entry.weight || a.index - b.index)
    .map((item) => item.entry);

  const picked = [...superHot, ...others].slice(0, MAX_HOTWORDS);
  if (picked.length === 0) {
    return { vocabulary: undefined, hotwords: 0, superHotwords: 0, truncated: enabled.length };
  }

  const vocabulary: Record<string, number> = {};
  for (const entry of picked) {
    vocabulary[entry.term.trim()] = entry.superHot === true ? SUPER_WEIGHT : entry.weight;
  }
  return {
    vocabulary,
    hotwords: picked.length,
    superHotwords: superHot.length,
    truncated: enabled.length - picked.length,
  };
}

export type GlossaryRead =
  | { ok: true; entries: GlossaryEntry[]; exists: boolean; skipped: number; reasons: string[] }
  | { ok: false; corrupt: true; reason: string };

export function parseGlossaryText(text: string): GlossaryRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, corrupt: true, reason: "JSON 解析失败" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, corrupt: true, reason: "术语库根节点不是对象" };
  }
  const root = parsed as Record<string, unknown>;
  if (root.version !== 1) return { ok: false, corrupt: true, reason: "version 不为 1" };
  if (!Array.isArray(root.entries)) return { ok: false, corrupt: true, reason: "entries 不是数组" };
  const normalized = normalizeEntries(root.entries, "skip");
  return {
    ok: true,
    entries: normalized.entries,
    exists: true,
    skipped: normalized.skipped,
    reasons: normalized.reasons,
  };
}

/** 同步读盘。文件不存在视为空词库，不报错。 */
export function readGlossary(file: string = GLOSSARY_FILE): GlossaryRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { ok: true, entries: [], exists: false, skipped: 0, reasons: [] };
    return { ok: false, corrupt: true, reason: `读盘失败：${code ?? "unknown"}` };
  }
  return parseGlossaryText(text);
}

function timestampCompact(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

const backedUpCorruption = new Set<string>();

/** 损坏时把原文件复制成 glossary.corrupt-<时间戳>.json，同一份内容只备份一次。 */
export function backupCorruptGlossary(file: string = GLOSSARY_FILE, now: Date = new Date()): string | null {
  try {
    const stat = fs.statSync(file);
    const signature = `${file}:${stat.mtimeMs}:${stat.size}`;
    if (backedUpCorruption.has(signature)) return null;
    const target = path.join(path.dirname(file), `glossary.corrupt-${timestampCompact(now)}.json`);
    fs.copyFileSync(file, target);
    backedUpCorruption.add(signature);
    return target;
  } catch {
    return null;
  }
}

function ensureDataDirs(file: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, "exports"), { recursive: true });
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
}

/** 写临时文件 → fsync → 原子改名。调用方负责先读最新内容再合并。 */
export function writeGlossaryAtomic(entries: GlossaryEntry[], file: string = GLOSSARY_FILE): void {
  ensureDataDirs(file);
  const payload = `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, payload, "utf-8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export type Mutator = (current: GlossaryEntry[]) => GlossaryEntry[];

let writeQueue: Promise<unknown> = Promise.resolve();

/**
 * 进程内所有写操作串行在一个 Promise 队列里。
 * 每次写入前重新读盘并以磁盘最新内容为基做合并，外部编辑的改动不会被抹掉。
 * 术语库损坏时拒绝写盘，抛出 code=glossary_corrupt 的错误。
 */
export function mutateGlossary(mutator: Mutator, file: string = GLOSSARY_FILE): Promise<GlossaryEntry[]> {
  const run = async (): Promise<GlossaryEntry[]> => {
    const latest = readGlossary(file);
    if (!latest.ok) {
      const error = new Error("glossary_corrupt") as Error & { code?: string };
      error.code = "glossary_corrupt";
      throw error;
    }
    const next = mutator(latest.entries);
    const normalized = normalizeEntries(next, "skip");
    writeGlossaryAtomic(normalized.entries, file);
    return normalized.entries;
  };
  const chained = writeQueue.then(run, run);
  writeQueue = chained.then(
    () => undefined,
    () => undefined,
  );
  return chained;
}

export function addEntry(entries: GlossaryEntry[], term: string, weight: number = DEFAULT_WEIGHT, superHot: boolean = false): GlossaryEntry[] {
  return [...entries, { term: term.trim(), weight, superHot, enabled: true }];
}

export type Patch = { weight?: number; superHot?: boolean; enabled?: boolean };

export function patchEntry(entries: GlossaryEntry[], term: string, patch: Patch): GlossaryEntry[] {
  const key = termKey(term);
  return entries.map((entry) => {
    if (termKey(entry.term) !== key) return entry;
    const next: GlossaryEntry = { ...entry };
    if (patch.weight !== undefined) next.weight = patch.weight;
    if (patch.superHot !== undefined) next.superHot = patch.superHot;
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    return next;
  });
}

export function deleteEntry(entries: GlossaryEntry[], term: string): GlossaryEntry[] {
  const key = termKey(term);
  return entries.filter((entry) => termKey(entry.term) !== key);
}

export type ImportResult =
  | {
      ok: true;
      entries: GlossaryEntry[];
      skipped: number;
      repaired: number;
      reasons: string[];
    }
  | { ok: false; error: string };

/** 导入支持两种文件：结构同导出的 JSON，以及每行一个词的纯文本。追加合并且不覆盖现有词条。 */
export function parseImportText(text: string, mode: NormalizeMode = "repair"): ImportResult {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, error: "导入文件为空" };

  let rawEntries: unknown[] | null = null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: "导入文件不是合法 JSON" };
    }
    if (Array.isArray(parsed)) {
      rawEntries = parsed;
    } else if (typeof parsed === "object" && parsed !== null) {
      const root = parsed as Record<string, unknown>;
      if (root.version !== undefined && root.version !== 1) {
        return { ok: false, error: "导入文件 version 不为 1" };
      }
      if (!Array.isArray(root.entries)) return { ok: false, error: "导入文件缺少 entries 数组" };
      rawEntries = root.entries;
    } else {
      return { ok: false, error: "导入文件结构不符" };
    }
  }

  if (rawEntries === null) {
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    if (lines.length === 0) return { ok: false, error: "导入文件为空" };
    rawEntries = lines.map((term) => ({ term, weight: DEFAULT_WEIGHT, superHot: false, enabled: true }));
  }

  const normalized = normalizeEntries(rawEntries, mode);
  if (normalized.entries.length === 0) {
    return { ok: false, error: "导入文件里没有可用词条" };
  }
  return {
    ok: true,
    entries: normalized.entries,
    skipped: normalized.skipped,
    repaired: normalized.repaired,
    reasons: normalized.reasons,
  };
}

/** 追加合并：按术语去空白后 ASCII 大小写不敏感判重，重复项保留先出现的一条。 */
export function mergeImported(
  existing: GlossaryEntry[],
  imported: GlossaryEntry[],
): { entries: GlossaryEntry[]; added: number; deduped: number } {
  const seen = new Set(existing.map((entry) => termKey(entry.term)));
  const merged = [...existing];
  let added = 0;
  let deduped = 0;
  for (const entry of imported) {
    const key = termKey(entry.term);
    if (seen.has(key)) {
      deduped += 1;
      continue;
    }
    seen.add(key);
    merged.push(entry);
    added += 1;
  }
  return { entries: merged, added, deduped };
}

export function formatExport(entries: GlossaryEntry[]): string {
  return `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
}

/** 导出到 ~/.config/alma/voice-glossary/exports/glossary-<时间戳>.json，返回完整路径。 */
export function exportGlossary(entries: GlossaryEntry[], now: Date = new Date(), dir: string = EXPORTS_DIR): string {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `glossary-${timestampCompact(now)}.json`);
  fs.writeFileSync(target, formatExport(entries), "utf-8");
  return target;
}

export const GLOSSARY_KNOWN_FIELDS = PROTECTED_FIELDS;
