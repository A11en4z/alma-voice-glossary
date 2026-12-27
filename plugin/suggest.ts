// 候选词提取：提示词、请求体、响应解析、单次校验、并发与超时。
// 只发请求与解析，不决定触发时机（在 main.ts）、不写词库也不写候选文件。不记转写文本。
import {
  SUGGEST_MAX_PER_RUN,
  SUGGEST_MODEL,
  SUGGEST_TERM_NOTE_MAX_CHARS,
  SUGGEST_TERMS_MAX,
  SUGGEST_TEXT_MAX_CHARS,
  SUGGEST_TIMEOUT_MS,
  SUGGEST_URL,
} from "./constants.ts";
import { clampNote, entryHeard, termKey, validateTerm } from "./glossary.ts";
import type { GlossaryEntry } from "./glossary.ts";
import { redactSummary } from "./state.ts";
import { callUpstream, describeError } from "./upstream.ts";
import type { UsageInfo } from "./upstream.ts";

export type SuggestTerm = { term: string; note: string };

export type SuggestItem = { name: string; note: string; heard: string[] };

export const SUGGEST_SYSTEM_PROMPT = [
  "你是一个中文语音转写纠错助手。用户会给你一段语音识别结果，以及用户术语库里已有的术语。",
  "请找出这段文本里值得加入术语库的专有名词。",
  "要求：",
  "1. 只提专有名词、产品名、项目名、内部术语、被念错的人名与地名；普通词汇不提。",
  "2. name 是正确写法；heard 只放这段文本里实际出现的错写，没有就给空数组，不要编造。",
  "3. 已经在术语库里的词不要重复提，除非这段文本里出现了它的错写：这时 name 用术语库里的写法，heard 填这段文本里的错写。",
  "4. note 用几个词说明它是谁或是什么。",
  "5. 最多 5 条，宁缺毋滥；没有合适的就输出空数组。",
  "6. 只输出一个 JSON 数组，不要解释、不要代码块、不要改写整句。每项形如：",
  '   {"name":"核信接口","note":"内部接口名","heard":["和信接口"]}',
].join("\n");

/** 转写文本截断到 SUGGEST_TEXT_MAX_CHARS。 */
export function clampSuggestText(text: string): string {
  const value = typeof text === "string" ? text : "";
  return value.length > SUGGEST_TEXT_MAX_CHARS ? value.slice(0, SUGGEST_TEXT_MAX_CHARS) : value;
}

/** 随文本一起发的术语：启用词条按文件顺序最多 SUGGEST_TERMS_MAX 条，只发术语名与截断过的说明。 */
export function selectSuggestTerms(entries: GlossaryEntry[], limit: number = SUGGEST_TERMS_MAX): SuggestTerm[] {
  const out: SuggestTerm[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.enabled !== true) continue;
    const term = entry.term.trim();
    const key = termKey(term);
    if (term === "" || seen.has(key)) continue;
    seen.add(key);
    const rawNote = typeof entry.note === "string" ? entry.note.trim() : "";
    const note = rawNote.length > SUGGEST_TERM_NOTE_MAX_CHARS ? rawNote.slice(0, SUGGEST_TERM_NOTE_MAX_CHARS) : rawNote;
    out.push({ term, note });
    if (out.length >= limit) break;
  }
  return out;
}

export function buildSuggestUserContent(text: string, terms: SuggestTerm[]): string {
  const lines: string[] = [];
  if (terms.length > 0) {
    lines.push("已有术语（仅供参考，不要重复提）：");
    for (const item of terms) lines.push(item.note === "" ? item.term : `${item.term}（${item.note}）`);
    lines.push("");
  }
  lines.push("语音转写文本：");
  lines.push(clampSuggestText(text));
  return lines.join("\n");
}

export function buildSuggestBody(
  request: { text: string; terms: SuggestTerm[] },
  model: string = SUGGEST_MODEL,
): Record<string, unknown> {
  return {
    model,
    input: {
      messages: [
        { role: "system", content: SUGGEST_SYSTEM_PROMPT },
        { role: "user", content: buildSuggestUserContent(request.text, request.terms) },
      ],
    },
    parameters: { result_format: "message" },
  };
}

/** 取回复文本里第一个 `[` 到最后一个 `]` 之间的内容做 JSON.parse；失败返回 bad_json / empty。 */
export function extractJsonArray(raw: string): { ok: true; items: unknown[] } | { ok: false; reason: "bad_json" | "empty" } {
  const text = (raw ?? "").trim();
  if (text === "") return { ok: false, reason: "empty" };
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) return { ok: false, reason: "bad_json" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { ok: false, reason: "bad_json" };
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: "bad_json" };
  return { ok: true, items: parsed };
}

export type SuggestValidateOptions = {
  /** 现有词条（用于「已在词库不重复提」的判断）。 */
  existing?: Array<{ term: string; heard?: string[] }>;
  /** 已忽略名单。 */
  dismissed?: string[];
  max?: number;
};

function sanitizeHeardStrict(raw: unknown, name: string): { ok: true; value: string[] } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: true, value: [] };
  const selfKey = termKey(name);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false, reason: "易听成写法必须是字符串" };
    const trimmed = item.trim();
    if (trimmed === "") continue;
    const checked = validateTerm(trimmed);
    if (!checked.ok) return { ok: false, reason: checked.reason };
    const key = termKey(checked.value);
    if (key === selfKey || seen.has(key)) continue;
    seen.add(key);
    out.push(checked.value);
  }
  return { ok: true, value: out };
}

/**
 * 校验模型返回的候选：name 必须通过 validateTerm；heard 逐项校验（不合格整条丢弃）、去重、剔除等于 name 的项；
 * 与现有词条术语相同的 name 只有带上词库里还没有的 heard 时才保留（name 用词库里的写法）；
 * 与已忽略名单相同的 name 丢弃；note 非字符串按空串、超过 NOTE_MAX_CHARS 截断；单次最多 max 条。
 * 同一批里两个不同候选共享同一个写法时，先出现的那个声明它，后面的丢掉这一项——
 * 否则两个都进候选，到「加入所选」时才会被跨词条冲突整批拒掉。
 */
export function validateSuggestItems(raw: unknown[], options: SuggestValidateOptions = {}): SuggestItem[] {
  const max = options.max ?? SUGGEST_MAX_PER_RUN;
  const dismissed = options.dismissed ?? [];
  const dismissedKeys = new Set(dismissed.map((item) => termKey(item)));
  const existingByKey = new Map<string, { term: string; heardKeys: Set<string> }>();
  const existingTermKeys = new Set<string>();
  for (const entry of options.existing ?? []) {
    const key = termKey(entry.term);
    if (key === "") continue;
    existingTermKeys.add(key);
    if (!existingByKey.has(key)) {
      existingByKey.set(key, { term: entry.term.trim(), heardKeys: new Set(entryHeard(entry).map((item) => termKey(item))) });
    }
  }

  const out: SuggestItem[] = [];
  const indexByKey = new Map<string, number>();
  // 本批里已被某个候选声明过的写法（termKey）。
  const claimedHeardKeys = new Set<string>();
  const claim = (items: string[]) => {
    for (const heardItem of items) claimedHeardKeys.add(termKey(heardItem));
  };
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const source = item as Record<string, unknown>;
    const checked = validateTerm(source.name);
    if (!checked.ok) continue;
    const heardResult = sanitizeHeardStrict(source.heard, checked.value);
    if (!heardResult.ok) continue;
    // 写法与任一现有词条的术语相同：写不进替换规则，这里直接丢掉这一项写法
    let heard = heardResult.value.filter((heardItem) => !existingTermKeys.has(termKey(heardItem)));
    // 同一批里先出现的候选已经声明过这个写法：后面的丢掉它，避免两个候选共享同一个写法
    heard = heard.filter((heardItem) => !claimedHeardKeys.has(termKey(heardItem)));

    let name = checked.value;
    const key = termKey(name);
    if (dismissedKeys.has(key)) continue;

    const existing = existingByKey.get(key);
    if (existing) {
      // 已在词库的词只有带来词库里还没有的错写时才保留，heard 只记这些新的错写
      heard = heard.filter((heardItem) => !existing.heardKeys.has(termKey(heardItem)));
      if (heard.length === 0) continue;
      name = existing.term;
    }

    const normalizedNote = clampNote(source.note);

    const at = indexByKey.get(key);
    if (at !== undefined) {
      const current = out[at];
      const merged = [...current.heard];
      const seen = new Set(merged.map((heardItem) => termKey(heardItem)));
      const added: string[] = [];
      for (const heardItem of heard) {
        const heardKey = termKey(heardItem);
        if (seen.has(heardKey)) continue;
        seen.add(heardKey);
        merged.push(heardItem);
        added.push(heardItem);
      }
      claim(added);
      out[at] = { name: current.name, note: current.note !== "" ? current.note : normalizedNote, heard: merged };
      continue;
    }
    if (out.length >= max) continue;
    indexByKey.set(key, out.length);
    out.push({ name, note: normalizedNote, heard });
    claim(heard);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 调用：同一时刻只跑一次，超时 / dispose 中止
// ---------------------------------------------------------------------------

export type SuggestRunOptions = {
  apiKey: string;
  endpointUrl?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type SuggestOutcome = {
  status: "ok" | "skipped_busy" | "error";
  /** 模型回复里的原始文本（只在进程内传给解析，不写日志、不落盘）。 */
  rawText: string;
  errorCode: string | null;
  errorSummary: string | null;
  upstreamMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
};

const EMPTY_OUTCOME: Omit<SuggestOutcome, "status" | "errorCode"> = {
  rawText: "",
  errorSummary: null,
  upstreamMs: 0,
  inputTokens: null,
  outputTokens: null,
};

export type SuggestRunner = {
  run: (request: { text: string; terms: SuggestTerm[] }, options: SuggestRunOptions) => Promise<SuggestOutcome>;
  /** dispose 时中止在途提取。 */
  abort: () => void;
  readonly running: boolean;
};

/** 进程内一个布尔位保证同一时刻只跑一次提取；运行中再来的请求返回 skipped_busy。 */
export function createSuggestRunner(): SuggestRunner {
  let running = false;
  const controllers = new Set<AbortController>();

  const run = async (
    request: { text: string; terms: SuggestTerm[] },
    options: SuggestRunOptions,
  ): Promise<SuggestOutcome> => {
    if (running) {
      return { status: "skipped_busy", ...EMPTY_OUTCOME, errorCode: "skipped_busy" };
    }
    running = true;
    const abortController = new AbortController();
    controllers.add(abortController);
    const timeoutController = new AbortController();
    const timeoutMs = Math.max(1, options.timeoutMs ?? SUGGEST_TIMEOUT_MS);
    const timer = setTimeout(() => {
      try {
        timeoutController.abort("timeout");
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    const signal = AbortSignal.any([abortController.signal, timeoutController.signal]);
    const started = Date.now();
    try {
      const result = await callUpstream({
        url: options.endpointUrl ?? SUGGEST_URL,
        apiKey: options.apiKey,
        body: buildSuggestBody(request, options.model ?? SUGGEST_MODEL),
        signal,
        fetchImpl: options.fetchImpl,
      });
      const upstreamMs = Date.now() - started;
      if (result.ok) {
        const usage: UsageInfo | null = result.usage;
        if (result.text.trim() === "") {
          return {
            status: "error",
            rawText: "",
            errorCode: "empty",
            errorSummary: "文本模型返回空文本",
            upstreamMs,
            inputTokens: usage?.inputTokens ?? null,
            outputTokens: usage?.outputTokens ?? null,
          };
        }
        return {
          status: "ok",
          rawText: result.text,
          errorCode: null,
          errorSummary: null,
          upstreamMs,
          inputTokens: usage?.inputTokens ?? null,
          outputTokens: usage?.outputTokens ?? null,
        };
      }
      const aborted = abortController.signal.aborted || result.kind === "aborted";
      const timedOut = timeoutController.signal.aborted;
      const errorCode = result.kind === "http" ? String(result.status) : timedOut ? "timeout" : aborted ? "aborted" : "network";
      return {
        status: "error",
        rawText: "",
        errorCode,
        errorSummary: redactSummary(result.summary),
        upstreamMs,
        inputTokens: null,
        outputTokens: null,
      };
    } catch (error) {
      const timedOut = timeoutController.signal.aborted;
      return {
        status: "error",
        rawText: "",
        errorCode: timedOut ? "timeout" : abortController.signal.aborted ? "aborted" : "network",
        errorSummary: redactSummary(describeError(error)),
        upstreamMs: Date.now() - started,
        inputTokens: null,
        outputTokens: null,
      };
    } finally {
      clearTimeout(timer);
      controllers.delete(abortController);
      running = false;
    }
  };

  return {
    run,
    abort: () => {
      for (const controller of controllers) {
        try {
          controller.abort("dispose");
        } catch {
          /* ignore */
        }
      }
    },
    get running() {
      return running;
    },
  };
}
