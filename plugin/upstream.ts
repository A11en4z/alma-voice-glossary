// 上游客户端：两条链路的请求构造、响应文本提取、错误分类、WAV 头解析与音频格式判定。
// 只发请求与解析响应，不决定降级与否（降级决策在 server.ts 的请求流水线里）。
import {
  MODEL_FALLBACK,
  MODEL_PRIMARY,
  SUGGEST_PATH,
  SUGGEST_URL,
  UPSTREAM_PATH,
  UPSTREAM_TEST_ENV,
  UPSTREAM_TEST_PATTERN,
  UPSTREAM_URL,
} from "./constants.ts";

export type AudioFormat = "wav" | "mp3" | "opus";
export type UpstreamLabel = "dashscope" | "stub";

export type UpstreamEndpoint = {
  /** 识别端点。 */
  url: string;
  /** 文本生成端点（候选词提取），与识别端点同 host、同 region、同一把密钥。 */
  suggestUrl: string;
  label: UpstreamLabel;
  /** 环境变量存在但不符合回环规则时，这里带上说明，调用方用它决定是否 warn。 */
  ignoredReason: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// ---------------------------------------------------------------------------
// 端点与地址
// ---------------------------------------------------------------------------

/**
 * 默认百炼北京端点；`ALMA_VOICE_GLOSSARY_UPSTREAM` 只认回环桩的裸 origin，不匹配时忽略并带上说明。
 * 覆盖生效时两条链路都把各自的标准路径接到裸 origin 后面（识别 `/api/v1/services/aigc/multimodal-generation/generation`、
 * 候选提取 `/api/v1/services/aigc/text-generation/generation`），桩服务按路径与请求体的 `model` 字段区分。
 */
export function resolveUpstreamEndpoint(env: Record<string, string | undefined> = process.env): UpstreamEndpoint {
  const raw = env?.[UPSTREAM_TEST_ENV];
  if (raw === undefined || raw === null) {
    return { url: UPSTREAM_URL, suggestUrl: SUGGEST_URL, label: "dashscope", ignoredReason: null };
  }
  const value = String(raw).trim();
  if (UPSTREAM_TEST_PATTERN.test(value)) {
    const origin = value.replace(/\/+$/, "");
    return {
      url: `${origin}${UPSTREAM_PATH}`,
      suggestUrl: `${origin}${SUGGEST_PATH}`,
      label: "stub",
      ignoredReason: null,
    };
  }
  // 设了环境变量但不匹配回环规则（含空串、带路径、非回环主机）一律忽略并 warn，免得设错变量名时无声无息。
  return {
    url: UPSTREAM_URL,
    suggestUrl: SUGGEST_URL,
    label: "dashscope",
    ignoredReason:
      value === ""
        ? `${UPSTREAM_TEST_ENV} 为空，已忽略`
        : `${UPSTREAM_TEST_ENV} 不是回环地址，已忽略`,
  };
}

/**
 * 复刻 Alma 的 baseUrl 拼接（Dqa）：去掉末尾斜杠，已以 /audio/transcriptions 结尾则原样使用，
 * 否则追加 /audio/transcriptions。本地服务自己不用它，供面板显示与单测对齐 Alma 行为。
 */
export function resolveTranscriptionUrl(baseUrl: string | null | undefined): string | null {
  const trimmed = (baseUrl ?? "").trim();
  if (!/^https?:\/\/[^/]/i.test(trimmed)) return null;
  const withoutSlash = trimmed.replace(/\/+$/, "");
  return /\/audio\/transcriptions$/i.test(withoutSlash) ? withoutSlash : `${withoutSlash}/audio/transcriptions`;
}

// ---------------------------------------------------------------------------
// 音频：格式判定、WAV 头解析、静音 WAV 构造
// ---------------------------------------------------------------------------

function asciiAt(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  const limit = Math.min(end, bytes.length);
  for (let i = start; i < limit; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

/** 前 4 字节 RIFF 且第 8–11 字节 WAVE 记为 wav；mime 含 mpeg/mp3 记 mp3；含 ogg/opus 记 opus；其余 null。 */
export function detectAudioFormat(bytes: Uint8Array, mime: string | null | undefined): AudioFormat | null {
  if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 12) === "WAVE") return "wav";
  const lower = (mime ?? "").toLowerCase();
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  if (lower.includes("ogg") || lower.includes("opus")) return "opus";
  return null;
}

/** 上游 data URL 用的规范 mime，与 Alma qUa 一致。 */
export function canonicalMime(format: AudioFormat): string {
  if (format === "mp3") return "audio/mpeg";
  if (format === "opus") return "audio/ogg";
  return "audio/wav";
}

export type WavInfo = {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataBytes: number;
};

/** 解析 WAV 头的 fmt 块与 data 块长度。解析失败返回 null，不抛错。 */
export function parseWavHeader(bytes: Uint8Array): WavInfo | null {
  if (bytes.length < 12) return null;
  if (asciiAt(bytes, 0, 4) !== "RIFF" || asciiAt(bytes, 8, 12) !== "WAVE") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let fmt: Omit<WavInfo, "dataBytes"> | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = asciiAt(bytes, offset, offset + 4);
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    if (id === "fmt " && bodyStart + 16 <= bytes.length) {
      fmt = {
        audioFormat: view.getUint16(bodyStart, true),
        channels: view.getUint16(bodyStart + 2, true),
        sampleRate: view.getUint32(bodyStart + 4, true),
        bitsPerSample: view.getUint16(bodyStart + 14, true),
      };
    } else if (id === "data") {
      if (!fmt) return null;
      let dataBytes = size;
      if (dataBytes === 0 || dataBytes === 0xffffffff || bodyStart + dataBytes > bytes.length) {
        dataBytes = bytes.length - bodyStart;
      }
      return { ...fmt, dataBytes };
    }
    offset = bodyStart + size + (size % 2);
  }
  return null;
}

/** 音频时长（毫秒）= dataBytes / (sampleRate × channels × bitsPerSample / 8) × 1000。 */
export function wavAudioMs(info: WavInfo | null | undefined): number | null {
  if (!info) return null;
  const { sampleRate, channels, bitsPerSample, dataBytes } = info;
  if (sampleRate <= 0 || channels <= 0 || bitsPerSample <= 0) return null;
  const bytesPerSecond = (sampleRate * channels * bitsPerSample) / 8;
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return null;
  return Math.round((dataBytes / bytesPerSecond) * 1000);
}

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
}

/** 生成一段 16 bit PCM 静音 WAV，启用前置的连通校验用它探测上游，不读盘、不含用户音频。 */
export function buildSilentWav(durationMs: number, sampleRate: number = 16000, channels: number = 1): Uint8Array {
  const frames = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const dataBytes = frames * channels * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  writeAscii(out, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(out, 8, "WAVE");
  writeAscii(out, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(out, 36, "data");
  view.setUint32(40, dataBytes, true);
  return out;
}

// ---------------------------------------------------------------------------
// 请求构造
// ---------------------------------------------------------------------------

export type PrimaryRequestInput = {
  audioBase64: string;
  mime: string;
  format: AudioFormat;
  sampleRate: number | null;
  language: string | null;
  vocabulary: Record<string, number> | null;
};

/** 主链路：qwen-audio-3.1-asr-flash + 即时热词，形态照 Alma 的 qUa。 */
export function buildPrimaryBody(input: PrimaryRequestInput): Record<string, unknown> {
  const parameters: Record<string, unknown> = { format: input.format };
  if (input.format === "wav") {
    const rate = input.sampleRate && input.sampleRate > 0 ? input.sampleRate : 16000;
    parameters.sample_rate = String(rate);
  }
  if (input.language) parameters.language_hints = [input.language];
  if (input.vocabulary && Object.keys(input.vocabulary).length > 0) {
    parameters.vocabulary = input.vocabulary;
  }
  return {
    model: MODEL_PRIMARY,
    input: {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "input_audio",
              input_audio: { data: `data:${input.mime};base64,${input.audioBase64}` },
            },
          ],
        },
      ],
    },
    parameters,
  };
}

export type FallbackRequestInput = {
  audioBase64: string;
  mime: string;
  language: string | null;
};

/** 降级链路：qwen3-asr-flash 直连，不带任何热词字段，形态照 Alma 的 mki qwen-asr 分支。 */
export function buildFallbackBody(input: FallbackRequestInput): Record<string, unknown> {
  const asrOptions: Record<string, unknown> = { enable_itn: false };
  if (input.language) asrOptions.language = input.language;
  return {
    model: MODEL_FALLBACK,
    input: {
      messages: [
        {
          role: "user",
          content: [{ audio: `data:${input.mime};base64,${input.audioBase64}` }],
        },
      ],
    },
    parameters: { asr_options: asrOptions },
  };
}

// ---------------------------------------------------------------------------
// 响应解析
// ---------------------------------------------------------------------------

/** 与 Alma 的 jG 同一套判定：上一段末字符或下一段首字符落在中日韩区段内就不插空格。 */
export const CJK_RANGE = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/;

export function joinSegments(segments: Array<string | null | undefined>): string {
  let out = "";
  for (const raw of segments) {
    const segment = typeof raw === "string" ? raw.trim() : "";
    if (segment === "") continue;
    out += out && !CJK_RANGE.test(out.slice(-1)) && !CJK_RANGE.test(segment[0]) ? ` ${segment}` : segment;
  }
  return out;
}

/**
 * 两条链路共用的文本提取顺序，照 Alma 的 hki：
 * 1. output.choices[0].message.content（数组时拼接各段 text）
 * 2. output.text 字符串
 * 3. output.sentence（数组拼接各段 text，对象取 text）
 * 都取不到时返回空字符串，调用方按失败处理。
 */
export function extractText(payload: unknown): string {
  const root = asRecord(payload);
  const output = asRecord(root?.output);
  if (!output) return "";

  const choices = output.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const message = asRecord(asRecord(choices[0])?.message);
    const content = message?.content;
    if (Array.isArray(content) && content.length > 0) {
      // 照 Alma 的 jG：每段先 trim，段间按两侧是否中日韩标点决定是否插空格。
      return joinSegments(
        content.map((part) => {
          const text = asRecord(part)?.text;
          return typeof text === "string" ? text : "";
        }),
      );
    }
    if (typeof content === "string" && content !== "") return content;
  }

  if (typeof output.text === "string") return output.text;

  const sentence = output.sentence;
  if (Array.isArray(sentence)) {
    return joinSegments(sentence.map((item) => asRecord(item)?.text as string | undefined));
  }
  const sentenceObject = asRecord(sentence);
  if (sentenceObject && typeof sentenceObject.text === "string") return sentenceObject.text;
  return "";
}

const LANGUAGE_PATTERN = /^[a-z]{2,3}([-_][a-z0-9]+)*$/i;

/** 降级链路可以从 output.choices[0].message.annotations[0].language 取到语言，主链路取不到。 */
export function extractLanguage(payload: unknown): string | null {
  const root = asRecord(payload);
  const output = asRecord(root?.output);
  const choices = output?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const message = asRecord(asRecord(choices[0])?.message);
  const annotations = message?.annotations;
  if (!Array.isArray(annotations) || annotations.length === 0) return null;
  const language = asRecord(annotations[0])?.language;
  if (typeof language !== "string") return null;
  const trimmed = language.trim();
  return LANGUAGE_PATTERN.test(trimmed) ? trimmed : null;
}

/** 响应里取不到语言就回填请求里的 language，再取不到写 zh。 */
export function resolveLanguage(fromPayload: string | null | undefined, requestLanguage: string | null | undefined): string {
  const fromResponse = (fromPayload ?? "").trim();
  if (fromResponse !== "") return fromResponse;
  const requested = (requestLanguage ?? "").trim();
  return requested !== "" ? requested : "zh";
}

export type UsageInfo = {
  inputTokens: number | null;
  outputTokens: number | null;
  /** 主链路的 usage.duration 或降级链路的 usage.seconds，都是整数秒。 */
  durationSeconds: number | null;
  /** 降级链路的 usage.audio_tokens，主链路拆不出这个值，记 null。 */
  audioTokens: number | null;
};

export function extractUsage(payload: unknown): UsageInfo | null {
  const usage = asRecord(asRecord(payload)?.usage);
  if (!usage) return null;
  const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const duration = num(usage.duration) ?? num(usage.seconds);
  return {
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
    durationSeconds: duration,
    audioTokens: num(usage.audio_tokens),
  };
}

export function extractRequestId(payload: unknown): string | null {
  const id = asRecord(payload)?.request_id;
  return typeof id === "string" && id !== "" ? id : null;
}

// ---------------------------------------------------------------------------
// 错误摘要与调用
// ---------------------------------------------------------------------------

const SUMMARY_MAX_CHARS = 300;

/** 上游非 2xx 的摘要，取响应体里的 error / error.message / message / detail，截断到 300 字符。 */
export function summarizeHttpError(status: number, bodyText: string): string {
  let detail = "";
  const text = (bodyText ?? "").trim();
  if (text !== "") {
    try {
      const parsed = asRecord(JSON.parse(text));
      const pick = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
      const errorField = parsed?.error;
      detail =
        pick(errorField) ||
        pick(asRecord(errorField)?.message) ||
        pick(parsed?.message) ||
        pick(parsed?.detail) ||
        pick(parsed?.err_msg) ||
        "";
    } catch {
      detail = text;
    }
  }
  const summary = detail === "" ? `HTTP ${status}` : `HTTP ${status} ${detail}`;
  return summary.length > SUMMARY_MAX_CHARS ? summary.slice(0, SUMMARY_MAX_CHARS) : summary;
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: { code?: string } }).cause;
    return cause?.code ? `${error.message} (${cause.code})` : error.message;
  }
  return String(error);
}

export type UpstreamResponse =
  | {
      ok: true;
      status: number;
      text: string;
      /** 只从响应 annotations 里取；取不到为 null，由调用方回填请求语言。 */
      language: string | null;
      usage: UsageInfo | null;
      requestId: string | null;
    }
  | { ok: false; kind: "http"; status: number; summary: string }
  | { ok: false; kind: "network" | "aborted"; summary: string };

export type UpstreamCall = {
  url: string;
  apiKey: string;
  body: unknown;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
};

/** 发一次上游请求。不重试、不降级，只把结果分类返回。 */
export async function callUpstream(call: UpstreamCall): Promise<UpstreamResponse> {
  const doFetch = call.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await doFetch(call.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${call.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(call.body),
      signal: call.signal,
    });
  } catch (error) {
    if (call.signal.aborted) return { ok: false, kind: "aborted", summary: "请求已中止" };
    return { ok: false, kind: "network", summary: describeError(error) };
  }

  if (!response.ok) {
    let bodyText = "";
    try {
      bodyText = await response.text();
    } catch {
      bodyText = "";
    }
    return { ok: false, kind: "http", status: response.status, summary: summarizeHttpError(response.status, bodyText) };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (call.signal.aborted) return { ok: false, kind: "aborted", summary: "请求已中止" };
    return { ok: false, kind: "network", summary: `上游响应不是 JSON：${describeError(error)}` };
  }

  return {
    ok: true,
    status: response.status,
    text: extractText(payload),
    language: extractLanguage(payload),
    usage: extractUsage(payload),
    requestId: extractRequestId(payload),
  };
}
