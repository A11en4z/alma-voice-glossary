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
import { StatusState } from "../plugin/state.ts";
import { buildSilentWav } from "../plugin/upstream.ts";

const TEST_TOKEN = "test-local-token";
// 哨兵密钥在运行时拼出来，避免仓库里出现看起来像真密钥的字面量；401 分支用它验证错误摘要脱敏。
const TEST_API_KEY = ["sk", "sentinel", "voice", "glossary", "unit", "test"].join("-");
const BOUNDARY = "----VgPipelineBoundary";

type StubCall = { model: string; body: any };
type StubReply = { status: number; body: unknown };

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

async function startStub(handler: (call: StubCall) => StubReply) {
  const calls: StubCall[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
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
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/upstream`,
    calls,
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
  options: { corruptGlossary?: boolean; apiKey?: string | null } = {},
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
  const server = createTranscriptionServer({
    state,
    runtime: () => ({ localToken: TEST_TOKEN, apiKey, upstreamUrl: stub.url, upstreamLabel: "stub" }),
    glossaryFile,
    logFile,
    port,
    host: "127.0.0.1",
  });
  const started = await server.start();
  assert.equal(started.ok, true, "本地服务应能绑定测试端口");

  const base = `http://127.0.0.1:${port}`;
  return {
    dir,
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
