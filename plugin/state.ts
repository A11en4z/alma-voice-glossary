// 状态栏四态、日志行写入与轮转、错误摘要脱敏。
// 不记音频、转写文本、词条内容、请求头与上游完整响应体。
import fs from "node:fs";
import path from "node:path";

import { LOG_FILE, LOG_MAX_BYTES, STATUS_TEXT } from "./constants.ts";

export const REDACT_SK = /sk-[A-Za-z0-9_-]{8,}/g;
export const REDACT_BEARER = /Bearer\s+\S+/gi;
export const SUMMARY_MAX_CHARS = 200;

/** 把密钥片段换成 <redacted>，再截断到 200 字符。写日志与返回响应前统一走这里。 */
export function redactSummary(input: unknown, maxChars: number = SUMMARY_MAX_CHARS): string {
  if (input === undefined || input === null) return "";
  let text = typeof input === "string" ? input : String(input);
  text = text.replace(REDACT_SK, "<redacted>").replace(REDACT_BEARER, "<redacted>");
  text = text.trim();
  if (text.length > maxChars) text = text.slice(0, maxChars);
  return text;
}

export type StatusTier = "none" | "enhanced" | "fallback";
export type ErrorKind = "transcribe" | "glossary" | "enable";

export type UpstreamLabel = "dashscope" | "stub";

/** 状态栏四态互斥，错误 > 降级 > 增强 > 未启用。 */
export class StatusState {
  featureEnabled = false;
  tier: StatusTier = "none";
  error: { kind: ErrorKind; message: string } | null = null;
  upstreamLabel: UpstreamLabel = "dashscope";
  logPath = LOG_FILE;
  glossaryCorrupt = false;

  get kind(): "off" | "enhanced" | "fallback" | "error" {
    if (this.error) return "error";
    if (!this.featureEnabled) return "off";
    if (this.tier === "fallback") return "fallback";
    return "enhanced";
  }

  get text(): string {
    const kind = this.kind;
    if (kind === "error" && this.error) return `${STATUS_TEXT.errorPrefix}${this.error.message}`;
    if (kind === "off") return STATUS_TEXT.off;
    if (kind === "fallback") return STATUS_TEXT.fallback;
    return STATUS_TEXT.enhanced;
  }

  /** tooltip 可以带原因、日志路径与当前上游。降级态的原因只写在 tooltip 与日志里。 */
  get tooltip(): string {
    const lines: string[] = [this.text];
    if (this.error) lines.push(`原因：${this.error.message}`);
    if (this.kind === "fallback") lines.push("原因：主链路不可用，本次转写走直连降级，没有注入热词");
    lines.push(`上游：${this.upstreamLabel === "stub" ? "测试上游" : "百炼"}`);
    lines.push(`日志：${this.logPath}`);
    return lines.join("\n");
  }

  /** 转写成功。按设计：只清除上一次转写失败，术语库损坏要等读盘成功才清。 */
  onTranscribeSuccess(tier: "enhanced" | "fallback"): void {
    this.tier = tier;
    if (this.error && this.error.kind === "transcribe") this.error = null;
  }

  onTranscribeError(message: string): void {
    this.error = { kind: "transcribe", message };
  }

  onGlossaryCorrupt(message: string): void {
    this.glossaryCorrupt = true;
    this.error = { kind: "glossary", message };
  }

  onGlossaryOk(): void {
    this.glossaryCorrupt = false;
    if (this.error && this.error.kind === "glossary") this.error = null;
  }

  onEnableFailure(message: string): void {
    this.error = { kind: "enable", message };
    this.tier = "none";
  }

  onEnabled(): void {
    this.featureEnabled = true;
    this.tier = "enhanced";
    if (this.error && this.error.kind === "enable") this.error = null;
  }

  onDisabled(): void {
    this.featureEnabled = false;
    this.tier = "none";
    if (this.error && this.error.kind === "enable") this.error = null;
  }
}

export type LogRecord = Record<string, unknown>;

export type SuggestLogFields = {
  model: string;
  upstreamMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  /** 本次通过校验的候选条数。 */
  candidates: number;
  /** 合并进候选文件的条数。 */
  merged: number;
  /** 失败时的状态码或本地错误码，取值含 skipped_busy、timeout、bad_json、empty、aborted、network。 */
  errorCode: string | null;
  errorSummary: string | null;
  upstream: string;
};

/** 候选提取单独写一行日志，不与转写日志混在一起；不记转写文本与候选内容。 */
export function suggestLogRecord(ts: Date, fields: SuggestLogFields): LogRecord {
  return {
    ts: ts.toISOString(),
    event: "suggest",
    model: fields.model,
    upstreamMs: fields.upstreamMs,
    inputTokens: fields.inputTokens,
    outputTokens: fields.outputTokens,
    candidates: fields.candidates,
    merged: fields.merged,
    errorCode: fields.errorCode,
    errorSummary: fields.errorSummary === null ? null : redactSummary(fields.errorSummary),
    upstream: fields.upstream,
  };
}

/** 追加一行 JSON 日志。超过 5MB 先把旧文件重命名成 .1。失败只吞掉并返回 false，不影响转写。 */
export function appendLogLine(record: LogRecord, logFile: string = LOG_FILE, maxBytes: number = LOG_MAX_BYTES): boolean {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    try {
      const stat = fs.statSync(logFile);
      if (stat.size > maxBytes) fs.renameSync(logFile, `${logFile}.1`);
    } catch {
      // 文件不存在时不用轮转
    }
    fs.appendFileSync(logFile, `${JSON.stringify(record)}\n`, "utf-8");
    return true;
  } catch {
    return false;
  }
}
