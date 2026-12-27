// 本地转写服务：监听 127.0.0.1:23901、Origin 拒绝、Bearer 校验、体积上限、multipart 解析、
// 并发与超时预算、主链路与降级链路、响应归一化、元数据日志。
// 不读写全局设置，不写术语库（只有读盘与损坏备份）。
import crypto from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  DISPOSE_INFLIGHT_MS,
  DRAIN_POLL_MS,
  GLOSSARY_FILE,
  HOST,
  LOCAL_BASE_URL,
  LOG_FILE,
  MAX_BODY_BYTES,
  MAX_CONCURRENT,
  MAX_QUEUE,
  MIN_FALLBACK_BUDGET_MS,
  MODEL_FALLBACK,
  MODEL_PRIMARY,
  PORT,
  SERVER_HEADERS_TIMEOUT_MS,
  SERVER_KEEP_ALIVE_TIMEOUT_MS,
  STATUS_TEXT_AUDIO_TOO_LONG,
  STATUS_TEXT_BUSY,
  STATUS_TEXT_GLOSSARY_CORRUPT,
  STATUS_TEXT_NO_KEY,
  STATUS_TEXT_UNSUPPORTED_AUDIO,
  STATUS_TEXT_UPSTREAM_TIMEOUT,
  TOTAL_BUDGET_MS,
  UPSTREAM_TIMEOUT_CAP_MS,
  UPSTREAM_TIMEOUT_MS,
} from "./constants.ts";
import { backupCorruptGlossary, buildVocabulary, readGlossary } from "./glossary.ts";
import { applyHeardFix, buildHeardFixRules } from "./heard-fix.ts";
import type { HeardFixPlan } from "./heard-fix.ts";
import { appendLogLine, redactSummary } from "./state.ts";
import type { StatusState } from "./state.ts";
import {
  buildFallbackBody,
  buildPrimaryBody,
  callUpstream,
  canonicalMime,
  describeError,
  detectAudioFormat,
  parseWavHeader,
  resolveLanguage,
  wavAudioMs,
} from "./upstream.ts";
import type { AudioFormat, UpstreamLabel, UsageInfo, WavInfo } from "./upstream.ts";

// ---------------------------------------------------------------------------
// 安全边界：Bearer 比较、boundary 提取、multipart 解析
// ---------------------------------------------------------------------------

/** Authorization 必须是 `Bearer <token>`，长度不同直接判失败，长度相同用 timingSafeEqual。 */
export function authorized(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== "string" || token === "") return false;
  const provided = Buffer.from(header.trim(), "utf8");
  const expected = Buffer.from(`Bearer ${token}`, "utf8");
  if (provided.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(provided, expected);
  } catch {
    return false;
  }
}

export function extractBoundary(contentType: string | undefined | null): string | null {
  if (typeof contentType !== "string") return null;
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const value = (match?.[1] ?? match?.[2] ?? "").trim();
  return value === "" ? null : value;
}

export type MultipartPart = {
  name: string | null;
  filename: string | null;
  contentType: string | null;
  data: Buffer;
};

function parsePartHeaders(text: string): { name: string | null; filename: string | null; contentType: string | null } {
  let name: string | null = null;
  let filename: string | null = null;
  let contentType: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "content-disposition") {
      const nameMatch = /name="([^"]*)"/i.exec(value);
      if (nameMatch) name = nameMatch[1];
      const fileMatch = /filename="([^"]*)"/i.exec(value);
      if (fileMatch) filename = fileMatch[1];
    } else if (key === "content-type") {
      contentType = value;
    }
  }
  return { name, filename, contentType };
}

/** 按 boundary 切分 multipart，不引第三方依赖。找不到起始 boundary 或格式不完整返回 null。 */
export function parseMultipartBody(body: Buffer, boundary: string): MultipartPart[] | null {
  const clean = (boundary ?? "").trim();
  if (clean === "") return null;
  const marker = Buffer.from(`--${clean}`, "latin1");
  let cursor = body.indexOf(marker);
  if (cursor === -1) return null;
  const parts: MultipartPart[] = [];
  while (cursor !== -1) {
    cursor += marker.length;
    if (body[cursor] === 0x2d && body[cursor + 1] === 0x2d) break; // 结束标记 --
    if (body[cursor] === 0x0d && body[cursor + 1] === 0x0a) cursor += 2;
    else if (body[cursor] === 0x0a) cursor += 1;
    const headerEnd = body.indexOf("\r\n\r\n", cursor, "latin1");
    if (headerEnd === -1) return null;
    const headerText = body.subarray(cursor, headerEnd).toString("utf8");
    const dataStart = headerEnd + 4;
    const nextMarker = body.indexOf(marker, dataStart);
    if (nextMarker === -1) return null;
    let dataEnd = nextMarker;
    if (dataEnd - dataStart >= 2 && body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) dataEnd -= 2;
    else if (dataEnd - dataStart >= 1 && body[dataEnd - 1] === 0x0a) dataEnd -= 1;
    parts.push({ ...parsePartHeaders(headerText), data: body.subarray(dataStart, dataEnd) });
    cursor = nextMarker;
  }
  return parts;
}

// ---------------------------------------------------------------------------
// 并发槽位
// ---------------------------------------------------------------------------

export class BusyError extends Error {
  constructor() {
    super("busy");
    this.name = "BusyError";
  }
}

export class ClosedError extends Error {
  constructor() {
    super("closed");
    this.name = "ClosedError";
  }
}

/** 计数信号量：在途上限 max，等待队列上限 maxQueue，队列满时拒绝。 */
export class Semaphore {
  readonly max: number;
  readonly maxQueue: number;
  private active = 0;
  private closed = false;
  private waiters: Array<{ resolve: (release: () => void) => void; reject: (error: Error) => void }> = [];

  constructor(max: number, maxQueue: number) {
    this.max = max;
    this.maxQueue = maxQueue;
  }

  get inflight(): number {
    return this.active;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  acquire(): Promise<() => void> {
    if (this.closed) return Promise.reject(new ClosedError());
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    if (this.waiters.length >= this.maxQueue) return Promise.reject(new BusyError());
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
    const pending = this.waiters;
    this.waiters = [];
    for (const waiter of pending) waiter.reject(new ClosedError());
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.resolve(this.makeRelease());
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }
}

// ---------------------------------------------------------------------------
// 服务依赖与类型
// ---------------------------------------------------------------------------

export type RuntimeInfo = {
  localToken: string;
  apiKey: string | null;
  upstreamUrl: string;
  upstreamLabel: UpstreamLabel;
  /** 「用易听成写法纠正转写文本」开关。关掉后不做替换。 */
  heardFixEnabled: boolean;
};

/** 响应写出之后交给编排层的转写结果（只在进程内传递，不落盘、不进日志）。 */
export type TranscribedInfo = {
  text: string;
  tier: "enhanced" | "fallback";
  language: string;
  /**
   * 触发回调时 HTTP 响应是否已经写完。设计契约要求恒为 true（回调只在 `res.end` 的完成回调里触发，
   * 不在响应路径上）；单测用这个字段抓住「把回调挪到响应写出之前」的改动。
   */
  responseEnded: boolean;
};

export type ServerDeps = {
  state: StatusState;
  runtime: () => RuntimeInfo;
  onStateChange?: () => void;
  /** 响应写出之后回调（候选词提取的触发点）；回调里的异常全部吞掉，不影响已经写出的响应。 */
  onTranscribed?: (info: TranscribedInfo) => void;
  glossaryFile?: string;
  logFile?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (message: string) => void;
  /** 只给单测用：默认固定 PORT，生产代码不传它。 */
  port?: number;
  host?: string;
  /** 只给单测用：默认取 constants 里的值，生产代码不传它。 */
  maxConcurrent?: number;
  maxQueue?: number;
  maxBodyBytes?: number;
  upstreamTimeoutMs?: number;
  totalBudgetMs?: number;
  minFallbackBudgetMs?: number;
};

export type StartResult = { ok: true } | { ok: false; code: string; message: string };

export type StopOptions = {
  /** 整个关闭过程的时间上界（毫秒），不传时用 DISPOSE_INFLIGHT_MS + 400。 */
  budgetMs?: number;
};

export type TranscriptionServer = {
  start: () => Promise<StartResult>;
  stop: (options?: StopOptions) => Promise<void>;
  isListening: () => boolean;
  inflight: () => number;
};

type AttemptSuccess = {
  ok: true;
  text: string;
  language: string | null;
  usage: UsageInfo | null;
  elapsedMs: number;
};

type AttemptFailure = {
  ok: false;
  kind: "http" | "network" | "timeout" | "client";
  status: number | null;
  summary: string;
  elapsedMs: number;
};

type Attempt = AttemptSuccess | AttemptFailure;

type LogRecord = Record<string, unknown>;

// ---------------------------------------------------------------------------
// HTTP 小工具
// ---------------------------------------------------------------------------

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  options: { close?: boolean; onSent?: () => void } = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (options.close) headers.Connection = "close";
  try {
    res.writeHead(status, headers);
  } catch {
    return;
  }
  const payload = JSON.stringify(body);
  if (options.onSent) res.end(payload, options.onSent);
  else res.end(payload);
}

function readBody(
  req: IncomingMessage,
  limit: number,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; reason: "too_large" | "aborted" }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: { ok: true; bytes: Buffer } | { ok: false; reason: "too_large" | "aborted" }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buffer.length;
      if (total > limit) {
        finish({ ok: false, reason: "too_large" });
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => finish({ ok: true, bytes: Buffer.concat(chunks) }));
    req.on("error", () => finish({ ok: false, reason: "aborted" }));
    req.on("aborted", () => finish({ ok: false, reason: "aborted" }));
    req.on("close", () => {
      if (!req.complete) finish({ ok: false, reason: "aborted" });
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// ---------------------------------------------------------------------------
// 服务本体
// ---------------------------------------------------------------------------

export function createTranscriptionServer(deps: ServerDeps): TranscriptionServer {
  const state = deps.state;
  const glossaryFile = deps.glossaryFile ?? GLOSSARY_FILE;
  const logFile = deps.logFile ?? LOG_FILE;
  const now = deps.now ?? (() => new Date());
  const fetchImpl = deps.fetchImpl ?? fetch;
  const listenPort = deps.port ?? PORT;
  const listenHost = deps.host ?? HOST;
  const maxConcurrent = deps.maxConcurrent ?? MAX_CONCURRENT;
  const maxQueue = deps.maxQueue ?? MAX_QUEUE;
  const bodyLimit = deps.maxBodyBytes ?? MAX_BODY_BYTES;
  const upstreamTimeout = Math.min(deps.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS, UPSTREAM_TIMEOUT_CAP_MS);
  const totalBudget = deps.totalBudgetMs ?? TOTAL_BUDGET_MS;
  const minFallbackBudget = deps.minFallbackBudgetMs ?? MIN_FALLBACK_BUDGET_MS;

  // 信号量跟着服务实例的生命周期走：stop() 关闭它（排队中的请求立刻拿到 503），
  // start() 再重新建一个，否则「停用 → 再启用」之后每次转写都会永久 503。
  let semaphore = new Semaphore(maxConcurrent, maxQueue);

  let server: http.Server | null = null;
  let listening = false;
  let activeResponses = 0;

  const notifyState = () => {
    try {
      deps.onStateChange?.();
    } catch {
      /* 状态栏刷新失败不影响转写 */
    }
  };

  const writeLog = (record: LogRecord) => {
    appendLogLine(record, logFile);
  };

  const buildHealth = () => {
    const glossary = readGlossary(glossaryFile);
    return {
      ok: true,
      featureEnabled: state.featureEnabled,
      state: state.kind,
      glossary: glossary.ok ? "ok" : "corrupt",
      upstream: deps.runtime().upstreamLabel,
    };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    activeResponses += 1;
    res.once("close", () => {
      activeResponses = Math.max(0, activeResponses - 1);
    });

    const startMs = Date.now();
    const startedAt = now();
    const clientAbort = new AbortController();
    // 响应连接断开（Alma 的 30 秒响应头超时或客户端放弃）时立刻中止在途上游请求，避免重复调用。
    res.on("close", () => {
      if (!res.writableEnded) {
        try {
          clientAbort.abort("client");
        } catch {
          /* ignore */
        }
      }
    });

    // 1. Origin 拒绝
    if (typeof req.headers.origin === "string" && req.headers.origin !== "") {
      writeLog({ ts: startedAt.toISOString(), event: "rejected", reason: "forbidden_origin" });
      sendJson(res, 403, { error: "forbidden_origin" });
      return;
    }

    const url = new URL(req.url ?? "/", LOCAL_BASE_URL);

    if (url.pathname === "/healthz") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }
      sendJson(res, 200, buildHealth());
      return;
    }

    if (url.pathname !== "/audio/transcriptions") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    // 2. Bearer 校验
    const runtime = deps.runtime();
    if (!authorized(req.headers.authorization, runtime.localToken)) {
      writeLog({ ts: startedAt.toISOString(), event: "rejected", reason: "unauthorized" });
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    // 3. 体积上限（Content-Length）
    const declaredLength = Number(req.headers["content-length"] ?? Number.NaN);
    if (Number.isFinite(declaredLength) && declaredLength > bodyLimit) {
      state.onTranscribeError(STATUS_TEXT_AUDIO_TOO_LONG);
      notifyState();
      writeLog({
        ts: startedAt.toISOString(),
        audioMs: null,
        model: null,
        tier: "none",
        hotwords: 0,
        superHotwords: 0,
        localMs: Date.now() - startMs,
        upstreamMs: 0,
        inputTokens: null,
        outputTokens: null,
        degraded: false,
        errorCode: "payload_too_large",
        errorSummary: null,
        upstream: runtime.upstreamLabel,
      });
      sendJson(res, 413, { error: "payload_too_large" }, { close: true, onSent: () => req.destroy() });
      return;
    }

    // 4. Content-Type
    const contentType = String(req.headers["content-type"] ?? "");
    const boundary = extractBoundary(contentType);
    if (!contentType.toLowerCase().startsWith("multipart/form-data") || !boundary) {
      sendJson(res, 400, { error: "bad_request" });
      return;
    }

    // 5. 读请求体（流式累计超过上限同样 413）
    const bodyResult = await readBody(req, bodyLimit);
    if (!bodyResult.ok) {
      if (bodyResult.reason === "too_large") {
        state.onTranscribeError(STATUS_TEXT_AUDIO_TOO_LONG);
        notifyState();
        writeLog({
          ts: startedAt.toISOString(),
          audioMs: null,
          model: null,
          tier: "none",
          hotwords: 0,
          superHotwords: 0,
          localMs: Date.now() - startMs,
          upstreamMs: 0,
          inputTokens: null,
          outputTokens: null,
          degraded: false,
          errorCode: "payload_too_large",
          errorSummary: null,
          upstream: runtime.upstreamLabel,
        });
        sendJson(res, 413, { error: "payload_too_large" }, { close: true, onSent: () => req.destroy() });
      } else {
        sendJson(res, 400, { error: "bad_request" });
      }
      return;
    }

    // 6. multipart 解析
    const parts = parseMultipartBody(bodyResult.bytes, boundary);
    if (!parts) {
      sendJson(res, 400, { error: "bad_request" });
      return;
    }
    let filePart: MultipartPart | null = null;
    const fields = new Map<string, string>();
    for (const part of parts) {
      if (part.name === "file" && filePart === null) filePart = part;
      else if (part.name && part.name !== "file") fields.set(part.name, part.data.toString("utf8").trim());
    }
    if (!filePart || filePart.data.length === 0) {
      sendJson(res, 400, { error: "bad_request" });
      return;
    }

    // 7. 音频格式
    const declaredMime = (filePart.contentType ?? "").trim() || "audio/wav";
    const format: AudioFormat | null = detectAudioFormat(filePart.data, declaredMime);
    if (!format) {
      state.onTranscribeError(STATUS_TEXT_UNSUPPORTED_AUDIO);
      notifyState();
      writeLog({
        ts: startedAt.toISOString(),
        audioMs: null,
        model: null,
        tier: "none",
        hotwords: 0,
        superHotwords: 0,
        localMs: Date.now() - startMs,
        upstreamMs: 0,
        inputTokens: null,
        outputTokens: null,
        degraded: false,
        errorCode: "unsupported_media_type",
        errorSummary: null,
        upstream: runtime.upstreamLabel,
      });
      sendJson(res, 415, { error: "unsupported_media_type" });
      return;
    }

    // 8. WAV 头
    let wavInfo: WavInfo | null = null;
    if (format === "wav") {
      try {
        wavInfo = parseWavHeader(filePart.data);
      } catch {
        wavInfo = null;
      }
    }
    const audioMs = wavInfo ? wavAudioMs(wavInfo) : null;

    const rawLanguage = fields.get("language") ?? "";
    const language = rawLanguage !== "" && rawLanguage.toLowerCase() !== "auto" ? rawLanguage : null;
    const mime = canonicalMime(format);

    // 9. 术语库读盘（每次请求同步读，不缓存）
    const glossary = readGlossary(glossaryFile);
    let vocabulary: Record<string, number> | null = null;
    let hotwords = 0;
    let superHotwords = 0;
    // 易听成写法纠正规则：读盘之后构建一次，只取启用词条；开关关闭时不构建。
    let fixPlan: HeardFixPlan | null = null;
    // 被剔除的规则数（写法与术语同名、写法被两个术语声明）：只记进日志的 heardSkipped，不写词条内容。
    let heardSkipped = 0;
    if (!glossary.ok) {
      const backup = backupCorruptGlossary(glossaryFile, now());
      state.onGlossaryCorrupt(STATUS_TEXT_GLOSSARY_CORRUPT);
      notifyState();
      writeLog({
        ts: startedAt.toISOString(),
        event: "glossary_corrupt",
        reason: glossary.reason,
        backup: backup ? "written" : "skipped",
      });
    } else {
      state.onGlossaryOk();
      const built = buildVocabulary(glossary.entries);
      vocabulary = built.vocabulary ?? null;
      hotwords = built.hotwords;
      superHotwords = built.superHotwords;
      if (runtime.heardFixEnabled) {
        fixPlan = buildHeardFixRules(glossary.entries);
        heardSkipped = fixPlan.skipped;
      }
    }

    // hotwords / superHotwords 记本次请求按术语库生成并注入主链路的数量；降级链路本身不带热词。
    // fixed 记本次易听成写法替换次数，不记文本；heardSkipped 记被剔除的纠正规则数（歧义/与术语同名）。
    const baseLog = (): LogRecord => ({
      ts: startedAt.toISOString(),
      audioMs,
      model: null as string | null,
      tier: "none" as "none" | "enhanced" | "fallback",
      hotwords,
      superHotwords,
      fixed: 0,
      heardSkipped,
      localMs: 0,
      upstreamMs: 0,
      inputTokens: null as number | null,
      outputTokens: null as number | null,
      degraded: false,
      errorCode: null as string | null,
      errorSummary: null as string | null,
      upstream: runtime.upstreamLabel,
    });

    // 10. 并发槽位
    let release: (() => void) | null = null;
    try {
      release = await semaphore.acquire();
    } catch (error) {
      const closed = error instanceof ClosedError;
      if (!closed) {
        state.onTranscribeError(STATUS_TEXT_BUSY);
        notifyState();
      }
      writeLog({
        ...baseLog(),
        model: MODEL_PRIMARY,
        localMs: Date.now() - startMs,
        errorCode: closed ? "closing" : "busy",
      });
      sendJson(res, 503, { error: "busy" });
      return;
    }

    try {
      // 11. 密钥
      if (!runtime.apiKey) {
        state.onTranscribeError(STATUS_TEXT_NO_KEY);
        notifyState();
        writeLog({ ...baseLog(), model: MODEL_PRIMARY, localMs: Date.now() - startMs, errorCode: "missing_api_key" });
        sendJson(res, 500, { error: "missing_api_key" });
        return;
      }

      const deadline = startMs + totalBudget;
      const audioBase64 = filePart.data.toString("base64");
      let upstreamMs = 0;

      const attempt = async (body: Record<string, unknown>): Promise<Attempt> => {
        if (clientAbort.signal.aborted) {
          return { ok: false, kind: "client", status: null, summary: "连接已断开", elapsedMs: 0 };
        }
        const budget = Math.min(upstreamTimeout, Math.max(1, deadline - Date.now()));
        const timeoutController = new AbortController();
        const timer = setTimeout(() => {
          try {
            timeoutController.abort("timeout");
          } catch {
            /* ignore */
          }
        }, budget);
        const signal = AbortSignal.any([clientAbort.signal, timeoutController.signal]);
        const attemptStart = Date.now();
        try {
          const result = await callUpstream({
            url: runtime.upstreamUrl,
            apiKey: runtime.apiKey as string,
            body,
            signal,
            fetchImpl,
          });
          const elapsedMs = Date.now() - attemptStart;
          if (result.ok) {
            return { ok: true, text: result.text, language: result.language, usage: result.usage, elapsedMs };
          }
          if (result.kind === "http") {
            return { ok: false, kind: "http", status: result.status, summary: result.summary, elapsedMs };
          }
          if (clientAbort.signal.aborted) {
            return { ok: false, kind: "client", status: null, summary: result.summary, elapsedMs };
          }
          if (timeoutController.signal.aborted) {
            return { ok: false, kind: "timeout", status: null, summary: "上游超时", elapsedMs };
          }
          return { ok: false, kind: "network", status: null, summary: result.summary, elapsedMs };
        } catch (error) {
          return {
            ok: false,
            kind: clientAbort.signal.aborted ? "client" : timeoutController.signal.aborted ? "timeout" : "network",
            status: null,
            summary: describeError(error),
            elapsedMs: Date.now() - attemptStart,
          };
        } finally {
          clearTimeout(timer);
        }
      };

      const respondSuccess = (
        text: string,
        languageValue: string,
        tier: "enhanced" | "fallback",
        usage: UsageInfo | null,
      ) => {
        // 易听成写法纠正：文本 trim 之后、写响应之前做一次，主链路与降级链路都走这一步。
        const fixedText = fixPlan ? applyHeardFix(text, fixPlan) : { text, fixed: 0 };
        const finalText = fixedText.text;
        state.onTranscribeSuccess(tier);
        notifyState();
        // hotwords / superHotwords 记的是「这次成功响应对应的请求里实际带了多少热词」：
        // 降级请求体里没有任何热词字段，所以 tier=fallback 时这两个字段记 0，避免读日志的人以为带热词还降级了。
        const injected = tier === "enhanced";
        writeLog({
          ...baseLog(),
          hotwords: injected ? hotwords : 0,
          superHotwords: injected ? superHotwords : 0,
          fixed: fixedText.fixed,
          model: tier === "enhanced" ? MODEL_PRIMARY : MODEL_FALLBACK,
          tier,
          localMs: Date.now() - startMs,
          upstreamMs,
          inputTokens: usage?.inputTokens ?? null,
          outputTokens: usage?.outputTokens ?? null,
          durationSeconds: usage?.durationSeconds ?? null,
          audioTokens: usage?.audioTokens ?? null,
          degraded: tier === "fallback",
        });
        // 候选词提取在响应写出之后触发，不在响应路径上等待模型；回调异常全部吞掉。
        // `responseEnded` 在响应写出之前调用时是 false，单测用它抓住把回调挪到响应路径上的改动。
        const notifyTranscribed = () => {
          try {
            deps.onTranscribed?.({
              text: finalText,
              tier,
              language: languageValue,
              responseEnded: res.writableEnded,
            });
          } catch (error) {
            try {
              deps.log?.(`转写后回调异常：${redactSummary(describeError(error))}`);
            } catch {
              /* ignore */
            }
          }
        };
        sendJson(res, 200, { text: finalText, language: languageValue }, { onSent: notifyTranscribed });
      };

      const respondFailure = (
        httpStatus: 502 | 504,
        errorBody: Record<string, unknown>,
        errorCode: string,
        errorSummary: string,
        statusMessage: string,
        degraded: boolean,
      ) => {
        state.onTranscribeError(statusMessage);
        notifyState();
        writeLog({
          ...baseLog(),
          model: MODEL_PRIMARY,
          localMs: Date.now() - startMs,
          upstreamMs,
          degraded,
          errorCode,
          errorSummary: redactSummary(errorSummary),
        });
        sendJson(res, httpStatus, errorBody);
      };

      // 12. 主链路（带 vocabulary）
      const primaryBody = buildPrimaryBody({
        audioBase64,
        mime,
        format,
        sampleRate: wavInfo?.sampleRate ?? null,
        language,
        vocabulary,
      });
      const primary = await attempt(primaryBody);
      upstreamMs += primary.elapsedMs;

      if (primary.ok && primary.text.trim() !== "") {
        respondSuccess(primary.text.trim(), resolveLanguage(primary.language, language), "enhanced", primary.usage);
        return;
      }

      if (primary.ok === false && primary.kind === "client") {
        writeLog({
          ...baseLog(),
          model: MODEL_PRIMARY,
          localMs: Date.now() - startMs,
          upstreamMs,
          errorCode: "client_closed",
        });
        return;
      }

      // 13. 是否降级：2xx 空文本、网络错误、单次超时、5xx、400 可降级；401/403/429/其他 4xx 不降级。
      let failureStatus: number | null = primary.ok ? null : primary.status;
      let failureKind: string = primary.ok ? "empty_text" : primary.kind === "http" ? String(primary.status) : primary.kind;
      let failureSummary: string = primary.ok ? "上游返回空文本" : primary.summary;
      let fallbackAllowed: boolean;
      if (primary.ok) fallbackAllowed = true;
      else if (primary.kind === "http") {
        fallbackAllowed = primary.status === 400 || (primary.status !== null && primary.status >= 500 && primary.status <= 599);
      } else if (primary.kind === "timeout" || primary.kind === "network") fallbackAllowed = true;
      else fallbackAllowed = false;

      const remaining = deadline - Date.now();
      let fallbackRan = false;
      let fallbackAttempt: Attempt | null = null;

      if (fallbackAllowed && remaining >= minFallbackBudget) {
        fallbackRan = true;
        const fallbackBody = buildFallbackBody({ audioBase64, mime, language });
        const result = await attempt(fallbackBody);
        fallbackAttempt = result;
        upstreamMs += result.elapsedMs;
        if (result.ok && result.text.trim() !== "") {
          respondSuccess(result.text.trim(), resolveLanguage(result.language, language), "fallback", result.usage);
          return;
        }
        if (result.ok === false && result.kind === "client") {
          writeLog({
            ...baseLog(),
            model: MODEL_FALLBACK,
            localMs: Date.now() - startMs,
            upstreamMs,
            degraded: true,
            errorCode: "client_closed",
          });
          return;
        }
        if (result.ok) {
          failureStatus = null;
          failureKind = "empty_text";
          failureSummary = "降级链路返回空文本";
        } else if (result.kind === "http") {
          failureStatus = result.status;
          failureKind = String(result.status);
          failureSummary = result.summary;
        } else {
          failureStatus = null;
          failureKind = result.kind;
          failureSummary = result.summary;
        }
      }

      // 14. 全部失败：预算耗尽 504，其余 502
      const outOfBudget = Date.now() >= deadline || (primary.ok === false && primary.kind === "timeout" && remaining < minFallbackBudget);
      const fallbackTimedOut = fallbackAttempt !== null && fallbackAttempt.ok === false && fallbackAttempt.kind === "timeout";
      if (outOfBudget || fallbackTimedOut || failureKind === "timeout") {
        respondFailure(504, { error: "upstream_timeout" }, "upstream_timeout", failureSummary, STATUS_TEXT_UPSTREAM_TIMEOUT, fallbackRan);
        return;
      }
      const code = failureStatus !== null ? String(failureStatus) : failureKind;
      respondFailure(
        502,
        { error: "upstream_failed", code },
        code,
        failureSummary,
        `上游转写失败（${code}）`,
        fallbackRan,
      );
    } finally {
      try {
        release?.();
      } catch {
        /* ignore */
      }
    }
  };

  const waitForDrain = (ms: number): Promise<void> => {
    if (activeResponses === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const started = Date.now();
      const poll = () => {
        if (activeResponses === 0 || Date.now() - started >= ms) {
          resolve();
          return;
        }
        setTimeout(poll, DRAIN_POLL_MS);
      };
      setTimeout(poll, DRAIN_POLL_MS);
    });
  };

  const start = (): Promise<StartResult> => {
    if (server && listening) return Promise.resolve({ ok: true } as StartResult);
    return new Promise<StartResult>((resolve) => {
      // 上一次 stop() 关闭了信号量，重新起服务前换一个新的，否则这一轮转写会全部 503。
      if (semaphore.isClosed) semaphore = new Semaphore(maxConcurrent, maxQueue);
      const srv = http.createServer((req, res) => {
        handle(req, res).catch((error) => {
          try {
            deps.log?.(`转写请求处理异常：${redactSummary(describeError(error))}`);
          } catch {
            /* ignore */
          }
          sendJson(res, 500, { error: "internal_error" });
        });
      });
      srv.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
      srv.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
      server = srv;

      const onError = (error: NodeJS.ErrnoException) => {
        srv.removeListener("listening", onListening);
        server = null;
        listening = false;
        resolve({ ok: false, code: error?.code ?? "listen_error", message: error?.message ?? "listen failed" });
      };
      const onListening = () => {
        srv.removeListener("error", onError);
        srv.on("error", (error) => {
          try {
            deps.log?.(`本地转写服务错误：${redactSummary(describeError(error))}`);
          } catch {
            /* ignore */
          }
        });
        listening = true;
        resolve({ ok: true });
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      try {
        srv.listen(listenPort, listenHost);
      } catch (error) {
        server = null;
        listening = false;
        resolve({ ok: false, code: "listen_error", message: describeError(error) });
      }
    });
  };

  const stop = async (options: StopOptions = {}): Promise<void> => {
    const startedAt = Date.now();
    // 整个关闭过程的时间上界：默认「在途等待上限 + 400 毫秒余量」，调用方（dispose）可以按剩余预算收紧。
    const totalBudget =
      options.budgetMs !== undefined ? Math.max(200, options.budgetMs) : DISPOSE_INFLIGHT_MS + 400;
    const remaining = () => Math.max(0, totalBudget - (Date.now() - startedAt));

    const srv = server;
    server = null;
    listening = false;
    semaphore.close();
    if (!srv) return;

    let markClosed: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    try {
      srv.close(() => markClosed());
    } catch {
      markClosed();
    }
    try {
      (srv as unknown as { closeIdleConnections?: () => void }).closeIdleConnections?.();
    } catch {
      /* ignore */
    }

    // 等在途请求写完响应（默认最多 2000 毫秒，且不超过剩余预算），再强制断开剩余连接。
    const drainBudget = Math.min(DISPOSE_INFLIGHT_MS, Math.max(0, totalBudget - 400));
    await waitForDrain(drainBudget);
    if (activeResponses > 0) {
      try {
        (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      } catch {
        /* ignore */
      }
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const hardStop = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(50, remaining()));
    });
    await Promise.race([closed, hardStop]);
    if (timer) clearTimeout(timer);
    await delay(0);
  };

  return {
    start,
    stop,
    isListening: () => listening && server !== null,
    inflight: () => semaphore.inflight,
  };
}
