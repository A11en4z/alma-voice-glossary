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
import { asciiLower, clampNote, entryHeard, termKey, validateTerm } from "./glossary.ts";
import type { GlossaryEntry } from "./glossary.ts";
import { redactSummary } from "./state.ts";
import { callUpstream, describeError } from "./upstream.ts";
import type { UsageInfo } from "./upstream.ts";

export type SuggestTerm = { term: string; note: string };

export type SuggestItem = { name: string; note: string; heard: string[] };

export const SUGGEST_SYSTEM_PROMPT = [
  "你是一个中文语音识别术语助手。用户会给你一段语音识别结果，以及用户术语库里已有的术语。",
  "请找出这段文本里因为冷门、不常见、没有术语库就容易识别错的词，作为可以加入术语库的候选。",
  "只提这类词：专有名词、人名、地名、产品名、项目代号与行业内部术语。",
  "不要提：常见词、通用技术词、界面常用名词（按钮、页面、列表、看板、图表、清单、弹窗、抽屉、术语库、候选词条、录音、转写这一类）、日常动词与形容词；这段文本里已经写对、不靠术语库也能识别对的词也不要提。",
  "拿不准就不提，宁可一条都不给。",
  "要求：",
  "1. name 用这段文本里实际出现的写法，必须是这段文本里有的词；只有第 3 条（术语库里的词被听错）是例外，那时 name 用术语库里的写法。",
  "2. heard 只放这段文本里实际出现、读音或字形与 name 相近的错写；没有就给空数组 []，不要编造，不要放整句，也不要放包含 name 本身的片段。术语库里没有的词，heard 一律给空数组 []。",
  "3. 已经在术语库里的词不要重复提，除非这段文本里出现了它的错写：这时 name 用术语库里的写法（可以不是这段文本里的词），heard 填这段文本里的错写。",
  "4. note 用几个词说明它是谁或是什么。",
  "5. 最多 5 条，宁缺毋滥；没有合适的就输出空数组 []。",
  "6. 只输出一个 JSON 数组，不要解释、不要代码块、不要改写整句。示例：",
  '   [{"name":"星轨计划","note":"项目代号","heard":[]},{"name":"核信接口","note":"内部接口名","heard":["和信接口"]}]',
  "   第二条的 heard 只有在术语库里已经有「核信接口」、且这段文本里出现了它的错写「和信接口」时才这样填；其余候选（术语库里没有的词）的 heard 都给 []。",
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
  /**
   * 必填：发给模型的同一段截断文本（`clampSuggestText` 之后）。`name` 必须在这段文本里出现（词库术语的错写例外），
   * 候选的 `heard` 每一项也必须在这段文本里出现。漏传（`undefined`）直接抛 TypeError，
   * 免得「没传 text」被当成「模型什么都没提」静默吞掉；传空串才是「文本为空」，此时非词库术语的候选一律被丢弃。
   */
  text: string;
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
 * 校验模型返回的候选（v2.1 收紧口径）：
 * - `name` 必须通过 validateTerm，且必须出现在这段文本里（`asciiLower` 折叠后做子串包含）——词库术语的错写除外。
 * - `heard` 不是数组时视为空数组；每项必须通过 validateTerm、去重、剔除含 `name` 本身的项、剔除文本里没出现的项。
 *   词库里没有的词一律丢掉模型给的 `heard`：插件不知道它的正确写法，模型的断言无从核实。
 * - `name` 命中现有词条时只有带上词库里还没有的 `heard` 才保留，`name` 用词库写法；否则整条丢弃。
 * - 与已忽略名单相同的 `name` 丢弃；`note` 非字符串按空串、超过 NOTE_MAX_CHARS 截断；单次最多 max 条。
 * 同一批里两个不同候选共享同一个写法时，先出现的那个声明它，后面的丢掉这一项——
 * 否则两个都进候选，到「加入所选」时才会被跨词条冲突整批拒掉。
 */
export function validateSuggestItems(raw: unknown[], options: SuggestValidateOptions): SuggestItem[] {
  // text 必填：漏传是调用方的 bug，不能表现成「模型什么都没提」（非词库候选会被整批丢弃）。
  if (options === null || typeof options !== "object" || typeof options.text !== "string") {
    throw new TypeError("validateSuggestItems 需要 text（发给模型的同一段转写文本）");
  }
  const max = options.max ?? SUGGEST_MAX_PER_RUN;
  const dismissed = options.dismissed ?? [];
  const dismissedKeys = new Set(dismissed.map((item) => termKey(item)));
  // 与发给模型的文本同一口径（同样截断到 SUGGEST_TEXT_MAX_CHARS）。
  const foldedText = asciiLower(clampSuggestText(options.text));
  const appearsInText = (value: string): boolean => {
    const folded = asciiLower(value);
    return folded !== "" && foldedText.includes(folded);
  };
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
    const name = checked.value;
    const key = termKey(name);
    if (dismissedKeys.has(key)) continue;
    const existing = existingByKey.get(key);

    const heardResult = sanitizeHeardStrict(source.heard, name);
    if (!heardResult.ok) continue;
    const nameFolded = asciiLower(name);
    // 写法必须在文本里出现、且不能包含 name 本身（挡整句与「正词 + 语气词」这类片段）。
    const usableHeard = heardResult.value
      .filter((heardItem) => appearsInText(heardItem))
      .filter((heardItem) => !asciiLower(heardItem).includes(nameFolded));

    let heard: string[] = [];
    if (existing) {
      // 已在词库的词：只有带来词库里还没有的错写时才保留；写法与任一现有词条术语相同的直接丢掉（写不进替换规则）。
      heard = usableHeard
        .filter((heardItem) => !existingTermKeys.has(termKey(heardItem)))
        .filter((heardItem) => !existing.heardKeys.has(termKey(heardItem)))
        .filter((heardItem) => !claimedHeardKeys.has(termKey(heardItem)));
      if (heard.length === 0) continue;
    } else if (!appearsInText(name)) {
      // 词库里没有的词：name 必须真的在这段文本里出现，否则整条丢弃；它自带的 heard 一律不采信。
      continue;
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
    out.push({ name: existing ? existing.term : name, note: normalizedNote, heard });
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
