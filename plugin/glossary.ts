// 术语库：读盘、词条校验、截断、原子写、损坏备份、导入导出。
// 每次转写请求前同步读盘，不缓存。纯逻辑函数与磁盘函数分开放，方便单测直接导入。
import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_WEIGHT,
  EXPORTS_DIR,
  GLOSSARY_FILE,
  HEARD_MAX_PER_TERM,
  MAX_HOTWORDS,
  MAX_SUPER_HOTWORDS,
  NOTE_MAX_CHARS,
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
  /** 易听成写法：只用于面板展示与转写文本的精确替换，不进 vocabulary。 */
  heard?: string[];
  /** 说明：不参与识别，只在面板与候选区显示。 */
  note?: string;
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

/**
 * 说明字段：trim 后截断到 NOTE_MAX_CHARS，空串表示没有说明。
 * 读盘、面板写入、候选写入与候选提取共用同一口径（PRD：面板与候选写入时截断到 60 个字符）。
 */
export function clampNote(raw: unknown): string {
  const note = typeof raw === "string" ? raw.trim() : "";
  return note.length > NOTE_MAX_CHARS ? note.slice(0, NOTE_MAX_CHARS) : note;
}

/** 只把 ASCII 大写字母转小写，其余字符（含中日韩）原样保留。 */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** 词条的易听成写法；旧文件缺这个字段时按空数组处理。 */
export function entryHeard(entry: { heard?: unknown } | null | undefined): string[] {
  const heard = entry?.heard;
  if (!Array.isArray(heard)) return [];
  return heard.filter((item): item is string => typeof item === "string");
}

/**
 * 规范化易听成写法数组：丢弃空串、与本词条术语相同的项，按 termKey 去重。
 * 类型不符、某项没通过 validateTerm、去重后超过 HEARD_MAX_PER_TERM 时整条词条违规。
 */
export function normalizeHeard(raw: unknown, term: string): Valid<string[]> | InvalidReason {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "易听成写法必须是字符串数组" };
  const out: string[] = [];
  const seen = new Set<string>();
  const selfKey = termKey(term);
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false, reason: "易听成写法必须是字符串" };
    const trimmed = item.trim();
    if (trimmed === "") continue;
    const checked = validateTerm(trimmed);
    if (!checked.ok) return { ok: false, reason: `易听成写法：${checked.reason}` };
    const key = termKey(checked.value);
    if (key === selfKey) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(checked.value);
  }
  if (out.length > HEARD_MAX_PER_TERM) {
    return { ok: false, reason: `易听成写法不得超过 ${HEARD_MAX_PER_TERM} 项` };
  }
  return { ok: true, value: out };
}

/** 跨词条判断：同一个写法被两个不同术语声明，或写法与任一词条术语相同。返回拒绝原因，没问题时返回 null。 */
export function checkHeardSubmission(
  entries: GlossaryEntry[],
  term: string,
  heard: string[],
): InvalidReason | null {
  const selfKey = termKey(term);
  for (const raw of heard) {
    const key = termKey(raw);
    if (key === "") continue;
    if (key === selfKey) continue;
    for (const entry of entries) {
      const entryKey = termKey(entry.term);
      if (entryKey === selfKey) continue;
      if (entryKey === key) {
        return { ok: false, reason: `易听成写法「${raw}」与词条「${entry.term}」的术语相同` };
      }
    }
    for (const entry of entries) {
      const entryKey = termKey(entry.term);
      if (entryKey === selfKey) continue;
      if (entryHeard(entry).some((item) => termKey(item) === key)) {
        return { ok: false, reason: `易听成写法「${raw}」已被词条「${entry.term}」声明` };
      }
    }
  }
  return null;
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

  // 易听成写法：读盘时规范化（trim、去重、丢空串与与术语相同的项），违规时整条词条跳过。
  const heard = normalizeHeard(source.heard, term.value);
  if (!heard.ok) return heard;

  const entry: GlossaryEntry = {
    ...source,
    term: term.value,
    weight,
    superHot: typeof source.superHot === "boolean" ? source.superHot : false,
    enabled: typeof source.enabled === "boolean" ? source.enabled : true,
  };
  // heard / note 只在原始条目里有这个字段时才写回，旧文件与只填了基本字段的词条不会平白多出空字段。
  if (source.heard === undefined || source.heard === null) delete entry.heard;
  else entry.heard = heard.value;
  if (source.note === undefined || source.note === null) {
    delete entry.note;
  } else if (typeof source.note === "string") {
    const note = clampNote(source.note);
    if (note === "") delete entry.note;
    else entry.note = note;
  } else {
    // note 不是字符串时按空串处理
    delete entry.note;
  }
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

const backedUpCorruption: string[] = [];
const BACKUP_MEMORY_MAX = 32;

/** 损坏时把原文件复制成 glossary.corrupt-<时间戳>.json，同一份内容只备份一次。 */
export function backupCorruptGlossary(file: string = GLOSSARY_FILE, now: Date = new Date()): string | null {
  try {
    const stat = fs.statSync(file);
    const signature = `${file}:${stat.mtimeMs}:${stat.size}`;
    if (backedUpCorruption.includes(signature)) return null;
    const target = path.join(path.dirname(file), `glossary.corrupt-${timestampCompact(now)}.json`);
    fs.copyFileSync(file, target);
    // 只记最近若干条签名，避免长期运行时这个列表无限增长。
    backedUpCorruption.push(signature);
    if (backedUpCorruption.length > BACKUP_MEMORY_MAX) backedUpCorruption.shift();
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

/** 写临时文件 → fsync → 原子改名。目录由调用方保证存在（术语库与候选文件共用）。 */
export function writeTextAtomic(file: string, payload: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, payload, "utf-8");
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 清不掉临时文件也不掩盖原始错误 */
    }
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    // Windows 上编辑器/杀软占用目标文件时会抛 EPERM/EBUSY，清掉临时文件再抛给调用方。
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw error;
  }
  try {
    // 目录 fsync 让改名落盘；Windows 不支持对目录 fsync，失败时忽略。
    const dirFd = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    /* ignore */
  }
}

/** 写临时文件 → fsync → 原子改名。调用方负责先读最新内容再合并。 */
export function writeGlossaryAtomic(entries: unknown[], file: string = GLOSSARY_FILE): void {
  ensureDataDirs(file);
  writeTextAtomic(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

export type Mutator = (current: GlossaryEntry[]) => GlossaryEntry[];

let writeQueue: Promise<unknown> = Promise.resolve();

export type RawGlossaryRead = { ok: true; entries: unknown[] } | { ok: false; corrupt: true; reason: string };

/** 读磁盘上的原始 entries 数组，不做词条校验（写路径用它保留外部编辑器写的违规词条）。 */
export function readRawEntries(file: string = GLOSSARY_FILE): RawGlossaryRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { ok: true, entries: [] };
    return { ok: false, corrupt: true, reason: `读盘失败：${code ?? "unknown"}` };
  }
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
  return { ok: true, entries: root.entries };
}

export type RawSlot =
  | { kind: "valid"; entry: GlossaryEntry; key: string }
  | { kind: "invalid"; raw: unknown }
  | { kind: "duplicate"; raw: unknown; key: string };

/**
 * 把磁盘原始数组按读盘口径（skip 模式）分成三类槽位，顺序与文件一致：
 * 合法词条、解析不了/违规的原始条目、与前面合法词条重名的原始条目。
 */
export function classifyRawEntries(rawEntries: unknown[]): RawSlot[] {
  const slots: RawSlot[] = [];
  const seen = new Set<string>();
  for (const raw of rawEntries) {
    const normalized = normalizeEntry(raw, "skip");
    if (!normalized.ok) {
      slots.push({ kind: "invalid", raw });
      continue;
    }
    const key = termKey(normalized.value.entry.term);
    if (seen.has(key)) {
      slots.push({ kind: "duplicate", raw, key });
      continue;
    }
    seen.add(key);
    slots.push({ kind: "valid", entry: normalized.value.entry, key });
  }
  return slots;
}

/**
 * 写盘合并：本次操作的结果按术语套回原始槽位，文件顺序不变；
 * 违规条目原样保留（不删别人写的东西），重名条目跟着它对应的术语一起留或删，新增词条追加在末尾。
 */
export function mergeMutatedEntries(slots: RawSlot[], next: GlossaryEntry[]): unknown[] {
  const byKey = new Map<string, number[]>();
  next.forEach((entry, index) => {
    const key = termKey(entry.term);
    const list = byKey.get(key);
    if (list) list.push(index);
    else byKey.set(key, [index]);
  });
  const nextKeys = new Set(byKey.keys());
  const consumed = new Set<number>();
  const out: unknown[] = [];
  for (const slot of slots) {
    if (slot.kind === "invalid") {
      out.push(slot.raw);
      continue;
    }
    if (slot.kind === "duplicate") {
      if (nextKeys.has(slot.key)) out.push(slot.raw);
      continue;
    }
    const list = byKey.get(slot.key);
    if (list && list.length > 0) {
      const index = list.shift() as number;
      consumed.add(index);
      out.push(next[index]);
    }
    // 找不到就说明本次操作删掉了这个术语，磁盘上的这一条随之移除。
  }
  next.forEach((entry, index) => {
    if (!consumed.has(index)) out.push(entry);
  });
  return out;
}

/**
 * 统计磁盘上「读盘会跳过、但术语与给定术语相同」的违规原始条目数量。
 * 面板删除合法词条时用它如实提示：同名的违规条目按「不删别人写的东西」原样留在文件里。
 */
export function countInvalidSameTerm(file: string, term: string): number {
  const raw = readRawEntries(file);
  if (!raw.ok) return 0;
  const key = termKey(term);
  let count = 0;
  for (const item of raw.entries) {
    if (normalizeEntry(item, "skip").ok) continue;
    const rawTerm = typeof item === "object" && item !== null && !Array.isArray(item) ? (item as Record<string, unknown>).term : undefined;
    if (typeof rawTerm === "string" && rawTerm.trim() !== "" && termKey(rawTerm) === key) count += 1;
  }
  return count;
}

function corruptGlossaryError(): Error {
  const error = new Error("glossary_corrupt") as Error & { code?: string };
  error.code = "glossary_corrupt";
  return error;
}

/**
 * 进程内所有写操作串行在一个 Promise 队列里。
 * 每次写入前重新读盘并以磁盘最新内容为基做合并：本次操作只改它动到的词条，
 * 其余条目（含外部编辑器写的违规条目）原样写回。本次操作没改动任何词条时不写盘。
 * 术语库损坏时拒绝写盘，抛出 code=glossary_corrupt 的错误。
 */
export function mutateGlossary(mutator: Mutator, file: string = GLOSSARY_FILE): Promise<GlossaryEntry[]> {
  const run = async (): Promise<GlossaryEntry[]> => {
    const raw = readRawEntries(file);
    if (!raw.ok) throw corruptGlossaryError();
    const slots = classifyRawEntries(raw.entries);
    const current = slots.filter((slot): slot is Extract<RawSlot, { kind: "valid" }> => slot.kind === "valid").map((slot) => slot.entry);
    const next = mutator(current);
    if (JSON.stringify(next) === JSON.stringify(current)) return current;
    writeGlossaryAtomic(mergeMutatedEntries(slots, next), file);
    return next;
  };
  const chained = writeQueue.then(run, run);
  writeQueue = chained.then(
    () => undefined,
    () => undefined,
  );
  return chained;
}

export type NewEntryExtras = { heard?: string[]; note?: string };

export function addEntry(
  entries: GlossaryEntry[],
  term: string,
  weight: number = DEFAULT_WEIGHT,
  superHot: boolean = false,
  extras: NewEntryExtras = {},
): GlossaryEntry[] {
  const entry: GlossaryEntry = { term: term.trim(), weight, superHot, enabled: true };
  const heard = entryHeard(extras);
  if (heard.length > 0) entry.heard = [...heard];
  const note = clampNote(extras.note);
  if (note !== "") entry.note = note;
  return [...entries, entry];
}

export type Patch = { weight?: number; superHot?: boolean; enabled?: boolean; heard?: string[]; note?: string };

export function patchEntry(entries: GlossaryEntry[], term: string, patch: Patch): GlossaryEntry[] {
  const key = termKey(term);
  return entries.map((entry) => {
    if (termKey(entry.term) !== key) return entry;
    const next: GlossaryEntry = { ...entry };
    if (patch.weight !== undefined) next.weight = patch.weight;
    if (patch.superHot !== undefined) next.superHot = patch.superHot;
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    // 空数组与空串表示清掉这个字段，别在文件里留一堆空值。
    if (patch.heard !== undefined) {
      if (patch.heard.length > 0) next.heard = [...patch.heard];
      else delete next.heard;
    }
    if (patch.note !== undefined) {
      // 与读盘、候选写入同一口径：trim 后截断到 NOTE_MAX_CHARS，空串表示清掉说明。
      const note = clampNote(patch.note);
      if (note === "") delete next.note;
      else next.note = note;
    }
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
  if (trimmed.startsWith("{")) {
    // 以 { 开头必须是 JSON：解析失败或结构不符时整次拒绝，不回落到按行解析。
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: "导入文件不是合法 JSON" };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "导入文件结构不符" };
    }
    const root = parsed as Record<string, unknown>;
    if (root.version !== undefined && root.version !== 1) {
      return { ok: false, error: "导入文件 version 不为 1" };
    }
    if (!Array.isArray(root.entries)) return { ok: false, error: "导入文件缺少 entries 数组" };
    rawEntries = root.entries;
  } else if (trimmed.startsWith("[")) {
    // 以 [ 开头先试 JSON 数组；解析不了就按每行一个词的纯文本处理（术语本身就可能是 [xxx] 开头）。
    let parsed: unknown;
    let parsedOk = false;
    try {
      parsed = JSON.parse(trimmed);
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
    if (parsedOk) {
      if (!Array.isArray(parsed)) return { ok: false, error: "导入文件结构不符" };
      rawEntries = parsed as unknown[];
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
