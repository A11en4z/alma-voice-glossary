// 候选词存储：candidates.json 与 glossary-dismissed.json 的读写、合并、去重、忽略、上限与加入词库的合并规则。
// 只存 name / note / heard / count / firstSeen / lastSeen，不存转写原文。
import fs from "node:fs";
import path from "node:path";

import {
  CANDIDATES_FILE,
  CANDIDATES_MAX,
  CANDIDATE_MIN_COUNT,
  DEFAULT_WEIGHT,
  DISMISSED_FILE,
  HEARD_MAX_PER_TERM,
} from "./constants.ts";
import { clampNote, entryHeard, termKey, validateTerm, writeTextAtomic } from "./glossary.ts";
import type { GlossaryEntry } from "./glossary.ts";

export type Candidate = {
  name: string;
  note: string;
  heard: string[];
  count: number;
  firstSeen: string;
  lastSeen: string;
};

export type CandidatesRead = { ok: true; entries: Candidate[]; exists: boolean } | { ok: false; corrupt: true; reason: string };

/** 候选的 heard：逐项过滤（非字符串、非法写法、空串、等于 name 的都丢掉），按 termKey 去重。 */
export function sanitizeCandidateHeard(raw: unknown, name: string): string[] {
  if (!Array.isArray(raw)) return [];
  const selfKey = termKey(name);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed === "") continue;
    const checked = validateTerm(trimmed);
    if (!checked.ok) continue;
    const key = termKey(checked.value);
    if (key === selfKey || seen.has(key)) continue;
    seen.add(key);
    if (out.length >= HEARD_MAX_PER_TERM) break;
    out.push(checked.value);
  }
  return out;
}

function normalizeTimestamp(raw: unknown, fallback: string): string {
  if (typeof raw === "string" && raw.trim() !== "" && !Number.isNaN(Date.parse(raw))) return raw.trim();
  return fallback;
}

/** 把磁盘上的原始候选条目规整成 Candidate；name 不合格时返回 null。 */
export function normalizeCandidate(raw: unknown, fallbackNow: string = new Date(0).toISOString()): Candidate | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const name = validateTerm(source.name);
  if (!name.ok) return null;
  const firstSeen = normalizeTimestamp(source.firstSeen, fallbackNow);
  const lastSeen = normalizeTimestamp(source.lastSeen, firstSeen);
  const count =
    typeof source.count === "number" && Number.isFinite(source.count) && source.count >= 1 ? Math.floor(source.count) : 1;
  return {
    name: name.value,
    note: clampNote(source.note),
    heard: sanitizeCandidateHeard(source.heard, name.value),
    count,
    firstSeen,
    lastSeen,
  };
}

export function parseCandidatesText(text: string): CandidatesRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, corrupt: true, reason: "JSON 解析失败" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, corrupt: true, reason: "候选文件根节点不是对象" };
  }
  const root = parsed as Record<string, unknown>;
  if (root.version !== 1) return { ok: false, corrupt: true, reason: "version 不为 1" };
  if (!Array.isArray(root.entries)) return { ok: false, corrupt: true, reason: "entries 不是数组" };
  const entries: Candidate[] = [];
  for (const raw of root.entries) {
    const candidate = normalizeCandidate(raw);
    if (candidate) entries.push(candidate);
  }
  return { ok: true, entries, exists: true };
}

/** 同步读候选文件。文件不存在视为空候选，不报错。 */
export function readCandidates(file: string = CANDIDATES_FILE): CandidatesRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { ok: true, entries: [], exists: false };
    return { ok: false, corrupt: true, reason: `读盘失败：${code ?? "unknown"}` };
  }
  return parseCandidatesText(text);
}

function timestampCompact(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

const backedUpCorruption: string[] = [];
const BACKUP_MEMORY_MAX = 32;

/** 损坏时把候选文件改名为 candidates.corrupt-<时间戳>.json，同一份内容只备份一次。 */
export function backupCorruptCandidates(file: string = CANDIDATES_FILE, now: Date = new Date()): string | null {
  try {
    const stat = fs.statSync(file);
    const signature = `${file}:${stat.mtimeMs}:${stat.size}`;
    if (backedUpCorruption.includes(signature)) return null;
    const target = path.join(path.dirname(file), `candidates.corrupt-${timestampCompact(now)}.json`);
    fs.renameSync(file, target);
    backedUpCorruption.push(signature);
    if (backedUpCorruption.length > BACKUP_MEMORY_MAX) backedUpCorruption.shift();
    return target;
  } catch {
    return null;
  }
}

/** 读候选文件；损坏时改名备份并按空候选处理（`reason` 是损坏原因，面板用它提示用户）。写路径与面板都用它。 */
export function loadCandidates(
  file: string = CANDIDATES_FILE,
  now: Date = new Date(),
): { entries: Candidate[]; corrupt: boolean; backup: string | null; reason: string | null } {
  const read = readCandidates(file);
  if (read.ok) return { entries: read.entries, corrupt: false, backup: null, reason: null };
  const backup = backupCorruptCandidates(file, now);
  return { entries: [], corrupt: true, backup, reason: read.reason };
}

export function writeCandidatesAtomic(entries: Candidate[], file: string = CANDIDATES_FILE): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomic(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

function compareIso(a: string, b: string): number {
  // 写入的时间戳都是 Date#toISOString 的定长 UTC 形式，字典序即时间序。
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export type CandidateMergeResult = {
  entries: Candidate[];
  /** 本次合并进候选文件的条数。 */
  merged: number;
  added: number;
  updated: number;
  evicted: number;
};

/**
 * 合并候选：按 termKey(name) 聚合，count 累加、heard 合并去重、note 保留先出现的非空值、
 * firstSeen 保留最早、lastSeen 取最新；总数超过上限时淘汰 lastSeen 最旧的一条。
 */
export function mergeCandidates(
  existing: Candidate[],
  incoming: Candidate[],
  options: { max?: number } = {},
): CandidateMergeResult {
  const max = options.max ?? CANDIDATES_MAX;
  const out: Candidate[] = existing.map((candidate) => ({ ...candidate, heard: [...candidate.heard] }));
  const index = new Map<string, number>();
  out.forEach((candidate, position) => index.set(termKey(candidate.name), position));

  let merged = 0;
  let added = 0;
  let updated = 0;
  for (const item of incoming) {
    const key = termKey(item.name);
    if (key === "") continue;
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, out.length);
      out.push({ ...item, heard: sanitizeCandidateHeard(item.heard, item.name) });
      merged += 1;
      added += 1;
      continue;
    }
    const current = out[at];
    const heard = sanitizeCandidateHeard([...current.heard, ...item.heard], current.name);
    out[at] = {
      name: current.name,
      note: current.note !== "" ? current.note : clampNote(item.note),
      heard,
      count: current.count + Math.max(1, item.count),
      firstSeen: compareIso(current.firstSeen, item.firstSeen) <= 0 ? current.firstSeen : item.firstSeen,
      lastSeen: compareIso(current.lastSeen, item.lastSeen) >= 0 ? current.lastSeen : item.lastSeen,
    };
    merged += 1;
    updated += 1;
  }

  let evicted = 0;
  while (out.length > max) {
    let oldest = 0;
    for (let i = 1; i < out.length; i += 1) {
      if (compareIso(out[i].lastSeen, out[oldest].lastSeen) < 0) oldest = i;
    }
    out.splice(oldest, 1);
    evicted += 1;
  }
  return { entries: out, merged, added, updated, evicted };
}

/**
 * 面板达标过滤与排序：只保留 `count >= minCount` 或 `heard` 非空（只可能是词库术语的错写）的候选。
 * 排序是 `heard` 非空的在前，再按 `count` 降序，再按 `termKey(name)` 升序。
 * 返回达标条目、达标条数与未达标条数；没达标的候选留在候选文件里累加次数，这里只是不返回。
 */
export type PanelCandidates = { entries: Candidate[]; shown: number; pending: number };

export function selectPanelCandidates(entries: Candidate[], minCount: number = CANDIDATE_MIN_COUNT): PanelCandidates {
  const passed: Candidate[] = [];
  let pending = 0;
  for (const candidate of entries) {
    if (hasHeard(candidate) || candidate.count >= minCount) passed.push(candidate);
    else pending += 1;
  }
  passed.sort(comparePanelCandidates);
  return { entries: passed, shown: passed.length, pending };
}

/** 过滤与排序共用同一判定：`heard` 非空（缺失/非数组按空处理，容忍外部编辑器手写的候选条目）。 */
function hasHeard(candidate: Candidate): boolean {
  return Array.isArray(candidate.heard) && candidate.heard.length > 0;
}

function comparePanelCandidates(a: Candidate, b: Candidate): number {
  const aHeard = hasHeard(a) ? 0 : 1;
  const bHeard = hasHeard(b) ? 0 : 1;
  if (aHeard !== bHeard) return aHeard - bHeard;
  if (a.count !== b.count) return b.count - a.count;
  const aKey = termKey(a.name);
  const bKey = termKey(b.name);
  if (aKey === bKey) return 0;
  return aKey < bKey ? -1 : 1;
}

let candidateQueue: Promise<unknown> = Promise.resolve();

/** 候选文件的串行写队列：先读最新（损坏就备份并按空处理）再交给 mutator。 */
export function mutateCandidates(
  mutator: (current: Candidate[]) => Candidate[],
  file: string = CANDIDATES_FILE,
  now: Date = new Date(),
): Promise<Candidate[]> {
  const run = async (): Promise<Candidate[]> => {
    const loaded = loadCandidates(file, now);
    const current = loaded.entries;
    const next = mutator(current);
    if (JSON.stringify(next) === JSON.stringify(current)) return current;
    writeCandidatesAtomic(next, file);
    return next;
  };
  const chained = candidateQueue.then(run, run);
  candidateQueue = chained.then(
    () => undefined,
    () => undefined,
  );
  return chained;
}

// ---------------------------------------------------------------------------
// 已忽略名单
// ---------------------------------------------------------------------------

export function parseDismissedText(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const names = (parsed as Record<string, unknown>).names;
  if (!Array.isArray(names)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    const key = termKey(trimmed);
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** 读已忽略名单。文件不存在或损坏都按空名单处理，不报错。 */
export function readDismissed(file: string = DISMISSED_FILE): string[] {
  try {
    return parseDismissedText(fs.readFileSync(file, "utf-8"));
  } catch {
    return [];
  }
}

export function isDismissed(dismissed: string[], name: string): boolean {
  const key = termKey(name);
  if (key === "") return false;
  return dismissed.some((item) => termKey(item) === key);
}

export function writeDismissedAtomic(names: string[], file: string = DISMISSED_FILE): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomic(file, `${JSON.stringify({ version: 1, names }, null, 2)}\n`);
}

let dismissedQueue: Promise<unknown> = Promise.resolve();

/** 把名字加进已忽略名单（按 termKey 去重），返回合并后的名单。 */
export function dismissNames(names: string[], file: string = DISMISSED_FILE): Promise<string[]> {
  const run = async (): Promise<string[]> => {
    const current = readDismissed(file);
    const seen = new Set(current.map((item) => termKey(item)));
    const next = [...current];
    let changed = false;
    for (const raw of names) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      const key = termKey(trimmed);
      if (key === "" || seen.has(key)) continue;
      seen.add(key);
      next.push(trimmed);
      changed = true;
    }
    if (changed) writeDismissedAtomic(next, file);
    return next;
  };
  const chained = dismissedQueue.then(run, run);
  dismissedQueue = chained.then(
    () => undefined,
    () => undefined,
  );
  return chained;
}

// ---------------------------------------------------------------------------
// 加入词库的合并规则
// ---------------------------------------------------------------------------

export type CandidateInput = { name: string; note?: string; heard?: string[] };

export type CandidateGlossaryResult = {
  entries: GlossaryEntry[];
  added: boolean;
  updated: boolean;
};

/**
 * 候选加入词库：新术语按默认权重 4、非超级热词、启用写入，带上 heard 与 note；
 * 已有同名术语只补 heard（去重）与空 note，不改动权重、超级热词开关与启用状态。
 * `updated` 只在词条真的变了的时候为 true（没有新写法、也没有空 note 要补时不算改动），
 * 这样面板上「补充已有词条 N 条」与写盘是否发生一致。
 */
export function mergeCandidateIntoGlossary(entries: GlossaryEntry[], candidate: CandidateInput): CandidateGlossaryResult {
  const name = candidate.name.trim();
  const key = termKey(name);
  const note = typeof candidate.note === "string" ? clampNote(candidate.note) : "";
  const at = entries.findIndex((entry) => termKey(entry.term) === key);
  if (at === -1) {
    const heard = sanitizeCandidateHeard(candidate.heard, name);
    const entry: GlossaryEntry = { term: name, weight: DEFAULT_WEIGHT, superHot: false, enabled: true };
    if (heard.length > 0) entry.heard = heard;
    if (note !== "") entry.note = note;
    return { entries: [...entries, entry], added: true, updated: false };
  }
  const current = entries[at];
  const heard = sanitizeCandidateHeard([...entryHeard(current), ...(candidate.heard ?? [])], current.term);
  const next: GlossaryEntry = { ...current, heard };
  if (heard.length === 0) delete next.heard;
  const currentNote = typeof current.note === "string" ? current.note.trim() : "";
  if (currentNote === "" && note !== "") next.note = note;
  if (JSON.stringify(next) === JSON.stringify(current)) {
    return { entries, added: false, updated: false };
  }
  const nextEntries = [...entries];
  nextEntries[at] = next;
  return { entries: nextEntries, added: false, updated: true };
}

/** 从候选文件里移除给定名字（按 termKey）。 */
export function removeCandidatesByName(entries: Candidate[], names: string[]): Candidate[] {
  const drop = new Set(names.map((name) => termKey(name)).filter((key) => key !== ""));
  if (drop.size === 0) return entries;
  return entries.filter((candidate) => !drop.has(termKey(candidate.name)));
}
