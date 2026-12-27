// 本地转写服务的请求流水线：用回环桩上游跑通主链路、降级、400、401/500 不降级、安全检查、
// 空词库与术语库损坏分支。不联网、不计费，也不占用 23901。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MODEL_FALLBACK, MODEL_PRIMARY } from "../plugin/constants.ts";
import { writeGlossaryAtomic } from "../plugin/glossary.ts";
import type { GlossaryEntry } from "../plugin/glossary.ts";
import { createTranscriptionServer } from "../plugin/server.ts";
import type { TranscribedInfo } from "../plugin/server.ts";
import { StatusState } from "../plugin/state.ts";
import { buildSilentWav } from "../plugin/upstream.ts";

const TEST_TOKEN = "test-local-token";
// 哨兵密钥在运行时拼出来，避免仓库里出现看起来像真密钥的字面量；401 分支用它验证错误摘要脱敏。
const TEST_API_KEY = ["sk", "sentinel", "voice", "glossary", "unit", "test"].join("-");
const BOUNDARY = "----VgPipelineBoundary";

type StubCall = { model: string; body: any };
// null 表示「这次不响应，挂着」，用来造超时、并发排队与客户端断开。
type StubReply = { status: number; body: unknown } | null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs: number = 2000, label: string = "条件"): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`等待${label}超时（${timeoutMs} 毫秒）`);
}

async function startStub(handler: (call: StubCall) => StubReply) {
  const calls: StubCall[] = [];
  let aborted = 0;
  const pending: Array<(reply: StubReply) => void> = [];
  const respond = (res: http.ServerResponse, reply: StubReply) => {
    if (reply === null || res.writableEnded || res.destroyed) return;
    res.writeHead(reply.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body));
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    // 服务端主动中止在途请求（超时或客户端断开）时，连接会在响应写完前关闭。
    res.on("close", () => {
      if (!res.writableEnded) aborted += 1;
    });
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let parsed: any = null;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        parsed = null;
      }
      const call: StubCall = { model: String(parsed?.model ?? ""), body: parsed };
      calls.push(call);
      const reply = handler(call);
      if (reply === null) {
        pending.push((later) => respond(res, later));
        return;
      }
      respond(res, reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/upstream`,
    calls,
    pending,
    get aborted(): number {
      return aborted;
    },
    /** 给所有挂起的请求回一个响应（并发排队用例里用）。 */
    releaseAll: (reply: StubReply) => {
      const waiting = pending.splice(0, pending.length);
      for (const resolve of waiting) resolve(reply);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function multipartBody(audio: Buffer, language: string = "zh"): Buffer {
  const chunks: Buffer[] = [];
  const push = (text: string) => chunks.push(Buffer.from(text, "utf8"));
  push(`--${BOUNDARY}\r\n`);
  push('Content-Disposition: form-data; name="file"; filename="speech.wav"\r\n');
  push("Content-Type: audio/wav\r\n\r\n");
  chunks.push(audio);
  push("\r\n");
  push(`--${BOUNDARY}\r\n`);
  push('Content-Disposition: form-data; name="model"\r\n\r\n');
  push("whisper-1\r\n");
  if (language !== "") {
    push(`--${BOUNDARY}\r\n`);
    push('Content-Disposition: form-data; name="language"\r\n\r\n');
    push(`${language}\r\n`);
  }
  push(`--${BOUNDARY}--\r\n`);
  return Buffer.concat(chunks);
}

type Environment = Awaited<ReturnType<typeof setup>>;

async function setup(
  handler: (call: StubCall) => StubReply,
  entries: GlossaryEntry[] | null,
  options: {
    corruptGlossary?: boolean;
    apiKey?: string | null;
    serverOptions?: Record<string, unknown>;
    /** 「用易听成写法纠正转写文本」开关，默认开。 */
    heardFixEnabled?: boolean;
    onTranscribed?: (info: TranscribedInfo) => void;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-pipeline-test-"));
  const glossaryFile = path.join(dir, "glossary.json");
  const logFile = path.join(dir, "logs", "voice-glossary.log");
  if (options.corruptGlossary) fs.writeFileSync(glossaryFile, "{ broken", "utf-8");
  else if (entries) writeGlossaryAtomic(entries, glossaryFile);

  const stub = await startStub(handler);
  const port = await freePort();
  const state = new StatusState();
  state.featureEnabled = true;
  state.logPath = logFile;
  const apiKey = options.apiKey === undefined ? TEST_API_KEY : options.apiKey;
  const heardFixEnabled = options.heardFixEnabled !== false;
  const server = createTranscriptionServer({
    state,
    runtime: () => ({ localToken: TEST_TOKEN, apiKey, upstreamUrl: stub.url, upstreamLabel: "stub", heardFixEnabled }),
    glossaryFile,
    logFile,
    port,
    host: "127.0.0.1",
    ...(options.onTranscribed ? { onTranscribed: options.onTranscribed } : {}),
    ...(options.serverOptions ?? {}),
  });
  const started = await server.start();
  assert.equal(started.ok, true, "本地服务应能绑定测试端口");

  const base = `http://127.0.0.1:${port}`;
  return {
    dir,
    port,
    glossaryFile,
    logFile,
    stub,
    state,
    server,
    base,
    get: async (pathname: string, headers: Record<string, string> = {}) => {
      const response = await fetch(`${base}${pathname}`, { headers });
      const text = await response.text();
      return { status: response.status, text, json: safeJson(text) };
    },
    transcribe: async (options2: { token?: string; origin?: string; contentType?: string; body?: Buffer; language?: string } = {}) => {
      const audio = Buffer.from(buildSilentWav(200, 16000, 1));
      const body = options2.body ?? multipartBody(audio, options2.language ?? "zh");
      const headers: Record<string, string> = {
        "Content-Type": options2.contentType ?? `multipart/form-data; boundary=${BOUNDARY}`,
      };
      if (options2.token !== "") headers.Authorization = `Bearer ${options2.token ?? TEST_TOKEN}`;
      if (options2.origin) headers.Origin = options2.origin;
      const response = await fetch(`${base}/audio/transcriptions`, { method: "POST", headers, body });
      const text = await response.text();
      return { status: response.status, text, json: safeJson(text) };
    },
    logLines: (): any[] => {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, "utf-8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    transcribeLog: (): any => {
      const lines = ((): any[] => {
        if (!fs.existsSync(logFile)) return [];
        return fs
          .readFileSync(logFile, "utf-8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      })();
      return lines.filter((line) => line.tier !== undefined).pop();
    },
    teardown: async () => {
      await server.stop();
      await stub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function primaryOk(text: string, usage: Record<string, unknown> = { duration: 9, input_tokens: 12, output_tokens: 3 }) {
  return {
    status: 200,
    body: { request_id: "req-primary", output: { text }, usage },
  };
}

function fallbackOk(text: string) {
  return {
    status: 200,
    body: {
      request_id: "req-fallback",
      output: {
        choices: [{ message: { content: [{ text }], annotations: [{ language: "zh", type: "audio_info" }] } }],
      },
      usage: { audio_tokens: 6, input_tokens: 9, output_tokens: 4, seconds: 9 },
    },
  };
}

const FIVE_ENTRIES: GlossaryEntry[] = [
  { term: "Magpie", weight: 4, superHot: false, enabled: true },
  { term: "Alma", weight: 4, superHot: false, enabled: true },
  { term: "祺元", weight: 4, superHot: true, enabled: true },
  { term: "停用词", weight: 5, superHot: false, enabled: false },
];

// ---------------------------------------------------------------------------
// 主链路
// ---------------------------------------------------------------------------

test("流水线：主链路 200 注入 vocabulary，返回 text/language，日志只记元数据", async () => {
  const env = await setup(
    (call) => {
      assert.equal(call.model, MODEL_PRIMARY);
      return primaryOk("帮我核对 Magpie 和祺元");
    },
    FIVE_ENTRIES,
  );
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { text: "帮我核对 Magpie 和祺元", language: "zh" });

    assert.equal(env.stub.calls.length, 1, "主链路成功后不降级");
    const body = env.stub.calls[0].body;
    assert.deepEqual(body.parameters.vocabulary, { Magpie: 4, Alma: 4, 祺元: 50 });
    assert.equal("停用词" in body.parameters.vocabulary, false, "停用词条不进 vocabulary");
    assert.equal(body.parameters.format, "wav");
    assert.equal(body.parameters.sample_rate, "16000");
    assert.deepEqual(body.parameters.language_hints, ["zh"]);
    assert.ok(String(body.input.messages[0].content[0].input_audio.data).startsWith("data:audio/wav;base64,"));

    assert.equal(env.state.kind, "enhanced");
    assert.equal(env.state.text, "术语库增强");

    const log = env.transcribeLog();
    assert.equal(log.audioMs, 200);
    assert.equal(log.model, MODEL_PRIMARY);
    assert.equal(log.tier, "enhanced");
    assert.equal(log.hotwords, 3);
    assert.equal(log.superHotwords, 1);
    assert.equal(log.inputTokens, 12);
    assert.equal(log.outputTokens, 3);
    assert.equal(log.durationSeconds, 9);
    assert.equal(log.degraded, false);
    assert.equal(log.errorCode, null);
    assert.equal(log.errorSummary, null);
    assert.equal(log.upstream, "stub");
    assert.equal(typeof log.ts, "string");
    assert.equal(typeof log.localMs, "number");
    assert.equal(typeof log.upstreamMs, "number");

    const raw = fs.readFileSync(env.logFile, "utf-8");
    assert.equal(raw.includes("帮我核对"), false, "日志不记转写文本");
    assert.equal(raw.includes("Magpie"), false, "日志不记词条内容");
    assert.equal(raw.includes("input_audio"), false, "日志不记音频载荷");
    assert.equal(raw.includes(TEST_API_KEY), false, "日志不记密钥");
  } finally {
    await env.teardown();
  }
});

test("流水线：空词库时不带 vocabulary 字段", async () => {
  const env = await setup(() => primaryOk("没有热词的转写"), null);
  try {
    const result = await env.transcribe({ language: "" });
    assert.equal(result.status, 200);
    assert.equal(result.json.text, "没有热词的转写");
    const body = env.stub.calls[0].body;
    assert.equal("vocabulary" in body.parameters, false);
    assert.equal("language_hints" in body.parameters, false, "缺 language 字段时省略 language_hints");
    assert.equal(env.transcribeLog().hotwords, 0);
  } finally {
    await env.teardown();
  }
});

// ---------------------------------------------------------------------------
// 降级
// ---------------------------------------------------------------------------

test("流水线：主链路 500 降级到 qwen3-asr-flash 一次，降级请求不带热词，状态栏直连降级", async () => {
  const env = await setup(
    (call) => (call.model === MODEL_PRIMARY ? { status: 500, body: { message: "boom" } } : fallbackOk("降级后的文本")),
    FIVE_ENTRIES,
  );
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { text: "降级后的文本", language: "zh" });

    assert.equal(env.stub.calls.length, 2);
    assert.equal(env.stub.calls[0].model, MODEL_PRIMARY);
    assert.equal(env.stub.calls[1].model, MODEL_FALLBACK);
    const fallbackBody = env.stub.calls[1].body;
    assert.equal(JSON.stringify(fallbackBody).includes("vocabulary"), false, "降级请求不带任何热词字段");
    assert.deepEqual(fallbackBody.parameters, { asr_options: { enable_itn: false, language: "zh" } });
    assert.ok(String(fallbackBody.input.messages[0].content[0].audio).startsWith("data:audio/wav;base64,"));

    assert.equal(env.state.kind, "fallback");
    assert.equal(env.state.text, "直连降级（无热词）");

    const log = env.transcribeLog();
    assert.equal(log.tier, "fallback");
    assert.equal(log.model, MODEL_FALLBACK);
    assert.equal(log.degraded, true);
    assert.equal(log.errorCode, null);
    assert.equal(log.inputTokens, 9);
    assert.equal(log.outputTokens, 4);
    assert.equal(log.audioTokens, 6);
    assert.ok(log.upstreamMs >= 0);
  } finally {
    await env.teardown();
  }
});

test("流水线：主链路 400 一律降级一次（热词型 400 的摘要只有 CLIENT_ERROR）", async () => {
  const env = await setup(
    (call) =>
      call.model === MODEL_PRIMARY
        ? { status: 400, body: { request_id: "r1", code: "CLIENT_ERROR", message: "CLIENT_ERROR" } }
        : fallbackOk("400 之后降级成功"),
    FIVE_ENTRIES,
  );
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 200);
    assert.equal(result.json.text, "400 之后降级成功");
    assert.equal(env.stub.calls.length, 2);
    assert.equal(env.state.text, "直连降级（无热词）");
  } finally {
    await env.teardown();
  }
});

test("流水线：主链路 2xx 但空文本也降级，降级有文本就算成功", async () => {
  const env = await setup(
    (call) => (call.model === MODEL_PRIMARY ? primaryOk("   ") : fallbackOk("空文本后降级")),
    FIVE_ENTRIES,
  );
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 200);
    assert.equal(result.json.text, "空文本后降级");
    assert.equal(env.stub.calls.length, 2);
    assert.equal(env.state.text, "直连降级（无热词）");
  } finally {
    await env.teardown();
  }
});

// ---------------------------------------------------------------------------
// 失败：不降级与两条链路都失败
// ---------------------------------------------------------------------------

test("流水线：主链路 401 不降级，返回 502 与上游状态码，日志脱敏不回显密钥", async () => {
  const env = await setup(
    () => ({ status: 401, body: { error: { message: `Invalid API-key ${TEST_API_KEY}` } } }),
    FIVE_ENTRIES,
  );
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 502);
    assert.deepEqual(result.json, { error: "upstream_failed", code: "401" });
    assert.equal(env.stub.calls.length, 1, "401 不降级");
    assert.equal(env.state.kind, "error");
    assert.equal(env.state.text, "错误：上游转写失败（401）");

    const log = env.transcribeLog();
    assert.equal(log.tier, "none");
    assert.equal(log.errorCode, "401");
    assert.equal(log.degraded, false);
    assert.ok(String(log.errorSummary).includes("HTTP 401"));
    const raw = fs.readFileSync(env.logFile, "utf-8");
    assert.equal(raw.includes(TEST_API_KEY), false, "错误摘要已脱敏");
    assert.ok(raw.includes("<redacted>"));
  } finally {
    await env.teardown();
  }
});

test("流水线：两条链路都 500 返回 502 与最后状态码，日志记 degraded 与 errorCode", async () => {
  const env = await setup(() => ({ status: 500, body: { message: "internal error" } }), FIVE_ENTRIES);
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 502);
    assert.deepEqual(result.json, { error: "upstream_failed", code: "500" });
    assert.equal(env.stub.calls.length, 2, "可降级错误只降级一次");
    assert.equal(env.state.text, "错误：上游转写失败（500）");
    const log = env.transcribeLog();
    assert.equal(log.degraded, true);
    assert.equal(log.errorCode, "500");
    assert.equal(log.tier, "none");
    assert.ok(String(log.errorSummary).includes("HTTP 500 internal error"));
  } finally {
    await env.teardown();
  }
});

test("流水线：密钥缺失返回 500 missing_api_key，状态栏显示未配置百炼密钥，不调上游", async () => {
  const env = await setup(() => primaryOk("不该被调用"), FIVE_ENTRIES, { apiKey: null });
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 500);
    assert.deepEqual(result.json, { error: "missing_api_key" });
    assert.equal(env.stub.calls.length, 0);
    assert.equal(env.state.text, "错误：未配置百炼密钥");
    assert.equal(env.transcribeLog().errorCode, "missing_api_key");
  } finally {
    await env.teardown();
  }
});

// ---------------------------------------------------------------------------
// 安全边界与端点
// ---------------------------------------------------------------------------

test("流水线：Origin 403、Bearer 缺失或不匹配 401、非 multipart 400、GET 405、未知路径 404，都不动状态栏", async () => {
  const env = await setup(() => primaryOk("不该被调用"), FIVE_ENTRIES);
  try {
    const before = env.state.text;
    const origin = await env.transcribe({ origin: "https://evil.example" });
    assert.equal(origin.status, 403);
    assert.deepEqual(origin.json, { error: "forbidden_origin" });

    const noAuth = await env.transcribe({ token: "" });
    assert.equal(noAuth.status, 401);
    assert.deepEqual(noAuth.json, { error: "unauthorized" });

    const wrongAuth = await env.transcribe({ token: "wrong-token" });
    assert.equal(wrongAuth.status, 401);

    const badType = await env.transcribe({ contentType: "application/json", body: Buffer.from("{}") });
    assert.equal(badType.status, 400);

    const contentLength = await env.transcribe({ token: "wrong-token", contentType: "multipart/form-data" });
    assert.equal(contentLength.status, 401, "Bearer 校验在 Content-Type 之前");

    const wrongMethod = await fetch(`${env.base}/audio/transcriptions`, { method: "GET" });
    assert.equal(wrongMethod.status, 405);

    const unknown = await env.get("/nope");
    assert.equal(unknown.status, 404);

    assert.equal(env.state.text, before, "被拒绝的请求不改状态栏");
    assert.equal(env.state.error, null);
    assert.equal(env.stub.calls.length, 0, "被拒绝的请求不打上游");
    const reasons = env.logLines().map((line) => line.reason);
    assert.ok(reasons.includes("forbidden_origin"));
    assert.ok(reasons.includes("unauthorized"));
  } finally {
    await env.teardown();
  }
});

test("流水线：/healthz 不校验 Bearer，只返回状态字段", async () => {
  const env = await setup(() => primaryOk("x"), FIVE_ENTRIES);
  try {
    const health = await env.get("/healthz");
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, {
      ok: true,
      featureEnabled: true,
      state: "enhanced",
      glossary: "ok",
      upstream: "stub",
    });
    const notAllowed = await fetch(`${env.base}/healthz`, { method: "POST" });
    assert.equal(notAllowed.status, 405);
  } finally {
    await env.teardown();
  }
});

test("流水线：术语库损坏仍返回 200 但不带 vocabulary，备份原文件，状态栏显示错误", async () => {
  const env = await setup(() => primaryOk("损坏词库下的转写"), null, { corruptGlossary: true });
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 200);
    assert.equal(result.json.text, "损坏词库下的转写");
    const body = env.stub.calls[0].body;
    assert.equal("vocabulary" in body.parameters, false, "术语库损坏时不带 vocabulary");
    assert.equal(env.state.text, "错误：术语库文件损坏");
    const backups = fs.readdirSync(env.dir).filter((name) => name.startsWith("glossary.corrupt-"));
    assert.equal(backups.length, 1, "损坏文件被备份一次");
    assert.equal(fs.readFileSync(env.glossaryFile, "utf-8"), "{ broken", "损坏文件不被改写");
  } finally {
    await env.teardown();
  }
});

test("流水线：/healthz 在术语库损坏时报 glossary:corrupt", async () => {
  const env = await setup(() => primaryOk("x"), null, { corruptGlossary: true });
  try {
    const health = await env.get("/healthz");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.glossary, "corrupt");
  } finally {
    await env.teardown();
  }
});

// ---------------------------------------------------------------------------
// 不降级的失败分类（429 / 403）
// ---------------------------------------------------------------------------

test("流水线：主链路 429 限流不降级，返回 502 与 429", async () => {
  const env = await setup(() => ({ status: 429, body: { error: { message: "rate limited" } } }), FIVE_ENTRIES);
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 502);
    assert.deepEqual(result.json, { error: "upstream_failed", code: "429" });
    assert.equal(env.stub.calls.length, 1, "429 不降级，免得加重限流");
    assert.equal(env.state.text, "错误：上游转写失败（429）");
    const log = env.transcribeLog();
    assert.equal(log.errorCode, "429");
    assert.equal(log.degraded, false);
    assert.equal(log.tier, "none");
  } finally {
    await env.teardown();
  }
});

test("流水线：主链路 403 不降级，返回 502 与 403", async () => {
  const env = await setup(() => ({ status: 403, body: { error: { message: "forbidden" } } }), FIVE_ENTRIES);
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 502);
    assert.deepEqual(result.json, { error: "upstream_failed", code: "403" });
    assert.equal(env.stub.calls.length, 1, "403 不降级");
    assert.equal(env.state.text, "错误：上游转写失败（403）");
  } finally {
    await env.teardown();
  }
});

// ---------------------------------------------------------------------------
// 超时与预算
// ---------------------------------------------------------------------------

test("流水线：主链路超时且剩余预算不足时不降级，返回 504 upstream_timeout", async () => {
  const env = await setup(() => null, FIVE_ENTRIES, {
    serverOptions: { upstreamTimeoutMs: 120, totalBudgetMs: 400, minFallbackBudgetMs: 5000 },
  });
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 504);
    assert.deepEqual(result.json, { error: "upstream_timeout" });
    assert.equal(env.stub.calls.length, 1, "剩余预算不足 MIN_FALLBACK_BUDGET_MS 时不降级");
    assert.equal(env.state.text, "错误：上游超时");
    const log = env.transcribeLog();
    assert.equal(log.errorCode, "upstream_timeout");
    assert.equal(log.tier, "none");
  } finally {
    await env.teardown();
  }
});

test("流水线：主链路超时后剩余预算足够就降级，降级成功记 tier=fallback 且 hotwords 记 0", async () => {
  const env = await setup(
    (call) => (call.model === MODEL_PRIMARY ? null : fallbackOk("超时之后降级成功")),
    FIVE_ENTRIES,
    { serverOptions: { upstreamTimeoutMs: 150, totalBudgetMs: 3000, minFallbackBudgetMs: 100 } },
  );
  try {
    const result = await env.transcribe();
    assert.equal(result.status, 200);
    assert.equal(result.json.text, "超时之后降级成功");
    assert.equal(env.stub.calls.length, 2);
    assert.equal(env.stub.calls[1].model, MODEL_FALLBACK);
    assert.equal(env.state.text, "直连降级（无热词）");
    const log = env.transcribeLog();
    assert.equal(log.tier, "fallback");
    assert.equal(log.degraded, true);
    assert.equal(log.hotwords, 0, "降级请求体里没有热词，成功的这次请求没注入热词");
    assert.equal(log.superHotwords, 0);
    assert.equal(log.errorCode, null);
  } finally {
    await env.teardown();
  }
});

// ---------------------------------------------------------------------------
// 体积上限、并发与连接断开
// ---------------------------------------------------------------------------

/** 用原生 http 发请求：可以伪造 Content-Length、走 chunked，也可以中途掐断连接。 */
function rawRequest(
  port: number,
  headers: Record<string, string | number>,
  body?: Buffer,
): { req: http.ClientRequest; done: Promise<{ status: number; text: string }> } {
  let resolveDone: (value: { status: number; text: string }) => void = () => undefined;
  const done = new Promise<{ status: number; text: string }>((resolve) => {
    resolveDone = resolve;
  });
  const req = http.request(
    { host: "127.0.0.1", port, path: "/audio/transcriptions", method: "POST", headers },
    (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolveDone({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
    },
  );
  req.on("error", () => undefined);
  // Node 的 ClientRequest 默认要等第一次 write/end 才发请求头；这里显式刷出去，
  // 才能造出「只发了 30MB 声明、请求体还没写完」的请求。
  req.flushHeaders();
  if (body) req.end(body);
  return { req, done };
}

test("流水线：Content-Length 超过 25MB 直接 413，状态栏显示录音过长，不读请求体", async () => {
  const env = await setup(() => primaryOk("不该被调用"), FIVE_ENTRIES);
  try {
    const { req, done } = rawRequest(env.port, {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Type": `multipart/form-data; boundary=${BOUNDARY}`,
      "Content-Length": String(30 * 1024 * 1024),
    });
    const response = await done;
    assert.equal(response.status, 413);
    assert.deepEqual(JSON.parse(response.text), { error: "payload_too_large" });
    assert.equal(env.state.text, "错误：录音过长");
    assert.equal(env.transcribeLog().errorCode, "payload_too_large");
    assert.equal(env.stub.calls.length, 0);
    req.destroy();
  } finally {
    await env.teardown();
  }
});

test("流水线：流式累计超过上限同样 413 并销毁连接", async () => {
  const env = await setup(() => primaryOk("不该被调用"), FIVE_ENTRIES, { serverOptions: { maxBodyBytes: 2048 } });
  try {
    const audio = Buffer.from(buildSilentWav(200, 16000, 1));
    const body = multipartBody(audio);
    assert.ok(body.length > 2048);
    const { req, done } = rawRequest(env.port, {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Type": `multipart/form-data; boundary=${BOUNDARY}`,
      "Transfer-Encoding": "chunked",
    });
    req.write(body.subarray(0, 1024));
    req.write(body.subarray(1024, 3072));
    req.write(body.subarray(3072));
    req.end();
    const response = await done;
    assert.equal(response.status, 413);
    assert.deepEqual(JSON.parse(response.text), { error: "payload_too_large" });
    assert.equal(env.state.text, "错误：录音过长");
  } finally {
    await env.teardown();
  }
});

test("流水线：并发 1/队列 1 时第三个请求拿到 503 busy，前两个排队完成后仍 200", async () => {
  const env = await setup(() => null, FIVE_ENTRIES, { serverOptions: { maxConcurrent: 1, maxQueue: 1 } });
  try {
    const first = env.transcribe();
    await waitFor(() => env.stub.pending.length === 1, 2000, "上游收到第一个请求");
    const second = env.transcribe();
    await sleep(60);
    const third = await env.transcribe();
    assert.equal(third.status, 503);
    assert.deepEqual(third.json, { error: "busy" });
    assert.equal(env.state.text, "错误：本地服务繁忙");
    assert.ok(env.logLines().some((line) => line.errorCode === "busy"));

    env.stub.releaseAll(primaryOk("排队后的转写"));
    // 第一个拿到响应后槽位才交给排队的第二个，第二个随后才打到上游。
    await waitFor(() => env.stub.pending.length === 1, 3000, "第二个请求到上游");
    env.stub.releaseAll(primaryOk("排队后的转写"));
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.status, 200);
    assert.equal(secondResult.status, 200);
    assert.equal(env.stub.calls.length, 2, "被 503 拒掉的请求不打上游");
  } finally {
    env.stub.releaseAll({ status: 500, body: {} });
    await env.teardown();
  }
});

test("流水线：客户端断开时立刻中止在途上游请求", async () => {
  const env = await setup(() => null, FIVE_ENTRIES);
  try {
    const audio = Buffer.from(buildSilentWav(200, 16000, 1));
    const body = multipartBody(audio);
    const { req } = rawRequest(env.port, {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Type": `multipart/form-data; boundary=${BOUNDARY}`,
      "Content-Length": body.length,
    }, body);
    await waitFor(() => env.stub.calls.length === 1, 2000, "上游收到请求");
    await sleep(30);
    req.destroy();
    await waitFor(() => env.stub.aborted >= 1, 2000, "上游连接被中止");
    assert.ok(
      env.logLines().some((line) => line.errorCode === "client_closed"),
      "日志记 client_closed，不算转写失败",
    );
  } finally {
    await env.teardown();
  }
});

// ---------------------------------------------------------------------------
// 生命周期：start → stop → start（B1 回归）
// ---------------------------------------------------------------------------

test("流水线：stop 之后重新 start，转写不再 503（B1 回归）", async () => {
  const env = await setup(() => primaryOk("重新启用后的转写"), FIVE_ENTRIES);
  try {
    const before = await env.transcribe();
    assert.equal(before.status, 200);
    assert.equal(env.state.kind, "enhanced");

    await env.server.stop();
    assert.equal(env.server.isListening(), false);
    const stopped = await fetch(`${env.base}/healthz`).then(
      () => false,
      () => true,
    );
    assert.equal(stopped, true, "stop 之后端口不再接受连接");

    const restarted = await env.server.start();
    assert.equal(restarted.ok, true);
    assert.equal(env.server.isListening(), true);

    const after = await env.transcribe();
    assert.equal(after.status, 200, "重新 start 之后不能永久 503");
    assert.deepEqual(after.json, { text: "重新启用后的转写", language: "zh" });
    assert.equal(env.state.kind, "enhanced", "状态栏回到术语库增强");
    assert.ok(env.logLines().every((line) => line.errorCode !== "closing"), "没有 closing 错误");
    assert.equal(env.server.inflight(), 0, "重新 start 之后在途计数可继续用");
  } finally {
    await env.teardown();
  }
});

test("流水线：stop({budgetMs}) 在预算内返回，即使有在途请求挂着", async () => {
  const env = await setup(() => null, FIVE_ENTRIES, {
    serverOptions: { upstreamTimeoutMs: 20000, totalBudgetMs: 20000 },
  });
  try {
    const inflight = env.transcribe().catch(() => ({ status: 0, text: "", json: null }) as any);
    await waitFor(() => env.stub.pending.length === 1, 2000, "上游收到请求");

    const started = Date.now();
    await env.server.stop({ budgetMs: 300 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `stop 应在预算内返回，实际 ${elapsed} 毫秒`);
    assert.equal(env.server.isListening(), false);
    await inflight;
  } finally {
    await env.teardown();
  }
});

// ---------------------------------------------------------------------------
// v2：易听成写法纠正与响应后的 onTranscribed 接缝
// ---------------------------------------------------------------------------

const HEARD_ENTRIES: GlossaryEntry[] = [
  { term: "核信接口", weight: 4, superHot: false, enabled: true, heard: ["和信接口"], note: "内部接口名" },
  { term: "Magpie", weight: 4, superHot: false, enabled: true, heard: ["make pie"] },
  { term: "停用词", weight: 4, superHot: false, enabled: false, heard: ["停用错写"] },
];

test("流水线：响应文本经过易听成写法纠正，日志多一个 fixed 字段且不含文本（AC13）", async () => {
  const env = await setup(
    () => primaryOk("把和信接口和 make pie 的配置核对一下，停用错写保持原样"),
    HEARD_ENTRIES,
  );
  try {
    const response = await env.transcribe();
    assert.equal(response.status, 200);
    assert.equal(response.json.text, "把核信接口和 Magpie 的配置核对一下，停用错写保持原样");
    const log = env.transcribeLog();
    assert.equal(log.fixed, 2, "日志只多一个替换次数");
    assert.equal(log.tier, "enhanced");
    assert.equal(log.heardSkipped, 0, "没有规则被剔除时 heardSkipped 是 0");
    // 日志里不出现转写文本与词条内容
    const raw = fs.readFileSync(env.logFile, "utf-8");
    assert.ok(!raw.includes("和信接口"));
    assert.ok(!raw.includes("核信接口"));
    assert.ok(!raw.includes("停用错写"));
    assert.ok(!raw.includes("核对一下"));
  } finally {
    await env.teardown();
  }
});

test("流水线：降级链路的文本同样经过纠正", async () => {
  const env = await setup((call) => (call.model === MODEL_FALLBACK ? fallbackOk("和信接口没配好") : { status: 500, body: {} }), HEARD_ENTRIES);
  try {
    const response = await env.transcribe();
    assert.equal(response.status, 200);
    assert.equal(response.json.text, "核信接口没配好");
    const log = env.transcribeLog();
    assert.equal(log.tier, "fallback");
    assert.equal(log.fixed, 1);
    assert.equal(log.hotwords, 0);
  } finally {
    await env.teardown();
  }
});

test("流水线：关掉易听成写法纠正后同一请求不替换，fixed 记 0（AC13）", async () => {
  const env = await setup(() => primaryOk("把和信接口的配置核对一下"), HEARD_ENTRIES, { heardFixEnabled: false });
  try {
    const response = await env.transcribe();
    assert.equal(response.status, 200);
    assert.equal(response.json.text, "把和信接口的配置核对一下", "开关关闭时文本原样返回");
    assert.equal(env.transcribeLog().fixed, 0);
    assert.equal(env.transcribeLog().heardSkipped, 0, "开关关闭时不建规则，heardSkipped 记 0");
  } finally {
    await env.teardown();
  }
});

test("流水线：写法与任一词条术语相同或被两个术语声明时，同一请求里不替换（AC13）", async () => {
  const entries: GlossaryEntry[] = [
    { term: "甲", weight: 4, superHot: false, enabled: true, heard: ["乙"] },
    { term: "乙", weight: 4, superHot: false, enabled: true, heard: [] },
    { term: "核信接口", weight: 4, superHot: false, enabled: true, heard: ["和信接口"] },
    { term: "河信接口", weight: 4, superHot: false, enabled: true, heard: ["和信接口"] },
  ];
  const env = await setup(() => primaryOk("乙和和信接口"), entries);
  try {
    const response = await env.transcribe();
    assert.equal(response.status, 200);
    assert.equal(response.json.text, "乙和和信接口");
    const log = env.transcribeLog();
    assert.equal(log.fixed, 0);
    // skipped 现在会写进日志：甲（与术语同名）、核信接口与河信接口（歧义）各一条（Minor 3）
    assert.equal(log.heardSkipped, 3, "被剔除的规则数进日志，用户能看出规则被压掉");
  } finally {
    await env.teardown();
  }
});

test("流水线：停用词条声明过的写法同样计入歧义，heardSkipped 如实记录", async () => {
  const entries: GlossaryEntry[] = [
    { term: "核信接口", weight: 4, superHot: false, enabled: true, heard: ["和信接口"] },
    { term: "河信接口", weight: 4, superHot: false, enabled: false, heard: ["和信接口"] },
  ];
  const env = await setup(() => primaryOk("和信接口"), entries);
  try {
    const response = await env.transcribe();
    assert.equal(response.status, 200);
    assert.equal(response.json.text, "和信接口", "歧义不猜，不替换");
    const log = env.transcribeLog();
    assert.equal(log.fixed, 0);
    assert.equal(log.heardSkipped, 1);
  } finally {
    await env.teardown();
  }
});

test("流水线：术语库损坏时不做纠正也不报错，仍返回 200", async () => {
  const env = await setup(() => primaryOk("和信接口"), null, { corruptGlossary: true });
  try {
    const response = await env.transcribe();
    assert.equal(response.status, 200);
    assert.equal(response.json.text, "和信接口");
  } finally {
    await env.teardown();
  }
});

test("流水线：onTranscribed 在响应写出之后触发并拿到纠正后的文本，回调抛错不影响响应（AC14 接缝）", async () => {
  const seen: Array<{ text: string; tier: string; language: string; responseEnded: boolean }> = [];
  const env = await setup(() => primaryOk("把和信接口补上"), HEARD_ENTRIES, {
    onTranscribed: (info) => {
      seen.push(info);
      throw new Error("回调故意抛错");
    },
  });
  try {
    const response = await env.transcribe();
    assert.equal(response.status, 200);
    assert.equal(response.json.text, "把核信接口补上");
    await waitFor(() => seen.length === 1, 2000, "onTranscribed 触发");
    assert.deepEqual(seen[0], { text: "把核信接口补上", tier: "enhanced", language: "zh", responseEnded: true });
    await sleep(30);
    assert.equal(seen.length, 1, "只触发一次");
  } finally {
    await env.teardown();
  }
});

test("流水线：onTranscribed 不在响应路径上——回调触发时响应已经写完（主链路与降级链路）(Minor 4)", async () => {
  // 把回调挪到 sendJson 之前时 `responseEnded`（取 res.writableEnded）会变成 false，这条断言就会红。
  const seen: Array<{ label: string; responseEnded: boolean }> = [];
  const record = (label: string) => (info: { responseEnded: boolean }) => {
    seen.push({ label, responseEnded: info.responseEnded });
  };

  const primary = await setup(() => primaryOk("主链路文本"), HEARD_ENTRIES, { onTranscribed: record("primary") });
  try {
    const response = await primary.transcribe();
    assert.equal(response.status, 200);
    assert.equal(response.json.text, "主链路文本");
    await waitFor(() => seen.length === 1, 2000, "onTranscribed 触发");
    assert.equal(seen[0].label, "primary");
    assert.equal(seen[0].responseEnded, true, "回调触发时响应已经写完");
  } finally {
    await primary.teardown();
  }

  seen.length = 0;
  const fallback = await setup(
    (call) => (call.model === MODEL_FALLBACK ? fallbackOk("降级文本") : { status: 500, body: {} }),
    HEARD_ENTRIES,
    { onTranscribed: record("fallback") },
  );
  try {
    const response = await fallback.transcribe();
    assert.equal(response.status, 200);
    assert.equal(response.json.text, "降级文本");
    await waitFor(() => seen.length === 1, 2000, "降级链路的 onTranscribed 触发");
    assert.equal(seen[0].label, "fallback");
    assert.equal(seen[0].responseEnded, true, "降级链路同样在响应写出之后触发");
  } finally {
    await fallback.teardown();
  }
});

test("流水线：转写失败不触发 onTranscribed", async () => {
  let calls = 0;
  const env = await setup(() => ({ status: 500, body: { error: { message: "boom" } } }), HEARD_ENTRIES, {
    onTranscribed: () => {
      calls += 1;
    },
  });
  try {
    const response = await env.transcribe();
    assert.equal(response.status, 502);
    await sleep(40);
    assert.equal(calls, 0);
  } finally {
    await env.teardown();
  }
});
