// 状态栏四态、错误摘要脱敏与元数据日志写入/轮转。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { appendLogLine, redactSummary, suggestLogRecord, StatusState } from "../plugin/state.ts";

// ---------------------------------------------------------------------------
// 错误摘要脱敏
// ---------------------------------------------------------------------------

test("redactSummary：替换 sk- 密钥与 Bearer 令牌，再截断到 200 字符", () => {
  assert.equal(redactSummary("invalid key sk-abcdefgh12345678 rejected"), "invalid key <redacted> rejected");
  assert.equal(redactSummary("Authorization: Bearer abc.def.ghi failed"), "Authorization: <redacted> failed");
  assert.equal(redactSummary("bearer xyz"), "<redacted>");
  assert.equal(redactSummary("no secrets here"), "no secrets here");
  assert.equal(redactSummary("  padded  "), "padded");
  assert.equal(redactSummary(null), "");
  assert.equal(redactSummary(undefined), "");
  assert.equal(redactSummary(12345), "12345");

  const long = redactSummary(`sk-abcdefgh12345678 ${"x".repeat(400)}`);
  assert.equal(long.length, 200);
  assert.equal(long.includes("sk-abcdefgh"), false);
});

test("redactSummary：不含 sk- 前缀的连字符文本不被误替换", () => {
  assert.equal(redactSummary("qwen-audio-3.1-asr-flash"), "qwen-audio-3.1-asr-flash");
  assert.equal(redactSummary("token-1234567890"), "token-1234567890");
});

// ---------------------------------------------------------------------------
// 状态栏四态
// ---------------------------------------------------------------------------

test("StatusState：未启用、启用、增强、降级四态的固定文案", () => {
  const state = new StatusState();
  assert.equal(state.kind, "off");
  assert.equal(state.text, "未启用");

  state.onEnabled();
  assert.equal(state.kind, "enhanced");
  assert.equal(state.text, "术语库增强");

  state.onTranscribeSuccess("fallback");
  assert.equal(state.kind, "fallback");
  assert.equal(state.text, "直连降级（无热词）");

  state.onTranscribeSuccess("enhanced");
  assert.equal(state.kind, "enhanced");
  assert.equal(state.text, "术语库增强");

  state.onDisabled();
  assert.equal(state.kind, "off");
  assert.equal(state.text, "未启用");
});

test("StatusState：错误优先级最高，转写成功只清除转写错误，术语库损坏要等读盘成功才清", () => {
  const state = new StatusState();
  state.onEnabled();

  state.onTranscribeError("上游转写失败（500）");
  assert.equal(state.kind, "error");
  assert.equal(state.text, "错误：上游转写失败（500）");

  state.onTranscribeSuccess("enhanced");
  assert.equal(state.kind, "enhanced");
  assert.equal(state.text, "术语库增强");

  state.onGlossaryCorrupt("术语库文件损坏");
  assert.equal(state.text, "错误：术语库文件损坏");
  state.onTranscribeSuccess("enhanced");
  assert.equal(state.text, "错误：术语库文件损坏", "转写成功不清除术语库错误");
  assert.equal(state.glossaryCorrupt, true);
  state.onGlossaryOk();
  assert.equal(state.text, "术语库增强");
  assert.equal(state.glossaryCorrupt, false);

  state.onEnableFailure("端口 23901 被占用");
  assert.equal(state.text, "错误：端口 23901 被占用");
  state.onEnabled();
  assert.equal(state.text, "术语库增强", "重新启用成功会清除启用失败错误");
});

test("StatusState：未启用时转写成功仍显示未启用，启用失败的错误不被转写成功清掉", () => {
  const state = new StatusState();
  state.onTranscribeSuccess("enhanced");
  assert.equal(state.featureEnabled, false);
  assert.equal(state.kind, "off", "未启用优先于增强态");
  assert.equal(state.text, "未启用");

  state.onEnabled();
  state.onEnableFailure("上游不可达");
  assert.equal(state.text, "错误：上游不可达");
  state.onTranscribeSuccess("enhanced");
  assert.equal(state.text, "错误：上游不可达", "转写成功只清转写类错误");
  state.onDisabled();
  assert.equal(state.text, "未启用");
});

test("StatusState：tooltip 带状态、原因、上游与日志路径", () => {
  const state = new StatusState();
  state.logPath = "C:\\tmp\\voice-glossary.log";
  state.onEnabled();
  state.onTranscribeSuccess("fallback");
  const tooltip = state.tooltip;
  assert.ok(tooltip.includes("直连降级（无热词）"));
  assert.ok(tooltip.includes("原因：主链路不可用"));
  assert.ok(tooltip.includes("上游：百炼"));
  assert.ok(tooltip.includes("日志：C:\\tmp\\voice-glossary.log"));

  state.upstreamLabel = "stub";
  assert.ok(state.tooltip.includes("上游：测试上游"));
});

// ---------------------------------------------------------------------------
// 元数据日志
// ---------------------------------------------------------------------------

test("appendLogLine：一行一个 JSON，超阈值时先轮转到 .1", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-state-test-"));
  try {
    const logFile = path.join(dir, "logs", "voice-glossary.log");
    assert.equal(appendLogLine({ ts: "2026-12-27T03:00:00.000Z", audioMs: 9075, tier: "enhanced" }, logFile), true);
    const first = fs.readFileSync(logFile, "utf-8").trim().split("\n");
    assert.equal(first.length, 1);
    assert.deepEqual(JSON.parse(first[0]), { ts: "2026-12-27T03:00:00.000Z", audioMs: 9075, tier: "enhanced" });

    // 阈值设成 10 字节：第二条写入前把旧文件轮转成 .1
    appendLogLine({ ts: "2026-12-27T03:00:01.000Z", audioMs: null, tier: "none" }, logFile, 10);
    assert.ok(fs.existsSync(`${logFile}.1`));
    const lines = fs.readFileSync(logFile, "utf-8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).audioMs, null);
    assert.equal(JSON.parse(fs.readFileSync(`${logFile}.1`, "utf-8").trim()).audioMs, 9075);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("appendLogLine：目录不存在时自动创建，写入失败只返回 false 不抛错", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-state-test-"));
  try {
    const nested = path.join(dir, "a", "b", "voice-glossary.log");
    assert.equal(appendLogLine({ ok: true }, nested), true);
    assert.ok(fs.existsSync(nested));
    // 用一个已存在的文件当目录，写入必然失败
    const blocking = path.join(dir, "blocking");
    fs.writeFileSync(blocking, "x", "utf-8");
    assert.equal(appendLogLine({ ok: true }, path.join(blocking, "voice-glossary.log")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("suggestLogRecord：固定 event=suggest 字段并脱敏 errorSummary，不含文本", () => {
  // 哨兵在运行时拼出来，避免仓库里出现看起来像真密钥的字面量
  const sentinel = ["sk", "sentinel", "voice", "glossary", "unit", "test"].join("-");
  const record = suggestLogRecord(new Date("2026-12-27T07:30:00.000Z"), {
    model: "qwen-flash",
    upstreamMs: 420,
    inputTokens: 120,
    outputTokens: 30,
    candidates: 2,
    merged: 2,
    errorCode: null,
    errorSummary: null,
    upstream: "dashscope",
  });
  assert.deepEqual(record, {
    ts: "2026-12-27T07:30:00.000Z",
    event: "suggest",
    model: "qwen-flash",
    upstreamMs: 420,
    inputTokens: 120,
    outputTokens: 30,
    candidates: 2,
    merged: 2,
    errorCode: null,
    errorSummary: null,
    upstream: "dashscope",
  });

  const failed = suggestLogRecord(new Date("2026-12-27T07:30:00.000Z"), {
    model: "qwen-flash",
    upstreamMs: 30,
    inputTokens: null,
    outputTokens: null,
    candidates: 0,
    merged: 0,
    errorCode: "500",
    errorSummary: `HTTP 500 boom ${sentinel} Bearer abc.def`,
    upstream: "stub",
  });
  assert.equal(failed.errorCode, "500");
  assert.ok(!String(failed.errorSummary).includes(sentinel), "错误摘要要脱敏");
  assert.ok(!String(failed.errorSummary).includes("Bearer"));
});
