// 设置桥纯逻辑：脏指向判定、快照捕获与恢复补丁、启用补丁、回读校验、密钥读取优先级、读写 /api/settings。
import assert from "node:assert/strict";
import test from "node:test";

import {
  OPENAI_COMPATIBLE_KEY,
  buildEnablePatch,
  buildRestorePatch,
  captureSnapshot,
  isLocalPointer,
  pointsAtLocal,
  readAlmaSettings,
  readApiKey,
  verifyEnableSettings,
  writeAlmaSettings,
} from "../plugin/settings-bridge.ts";
import { LOCAL_BASE_URL, SETTINGS_TIMEOUT_MS } from "../plugin/constants.ts";

function fakeFetch(handler: (url: string, init: RequestInit) => Promise<any>): typeof fetch {
  return (async (url: any, init: any) => handler(String(url), init)) as unknown as typeof fetch;
}

test("pointsAtLocal：本机地址的多种写法都算指向本插件，其他地址不算", () => {
  for (const url of [
    "http://127.0.0.1:23901",
    "http://127.0.0.1:23901/",
    "http://127.0.0.1:23901///",
    "HTTP://127.0.0.1:23901",
    "http://127.0.0.1:23901/audio/transcriptions",
    "http://localhost:23901",
    " http://127.0.0.1:23901 ",
  ]) {
    assert.equal(pointsAtLocal(url), true, `${url} 应判为本地`);
  }
  for (const url of ["", "   ", "http://127.0.0.1:23902", "https://example.com", "http://127.0.0.1:23901/other", null, 42]) {
    assert.equal(pointsAtLocal(url), false, `${String(url)} 不应判为本地`);
  }
});

test("isLocalPointer：provider 与 baseUrl 同时满足才算脏指向", () => {
  const base = {
    whisper: { enabled: true, model: "small", language: "zh", provider: "openai-compatible" },
    speechProviders: { dashscope: { apiKey: "x" }, [OPENAI_COMPATIBLE_KEY]: { baseUrl: LOCAL_BASE_URL, apiKey: "t" } },
  };
  assert.equal(isLocalPointer(base), true);
  assert.equal(isLocalPointer({ ...base, whisper: { provider: "dashscope" } }), false);
  assert.equal(isLocalPointer({ ...base, speechProviders: { [OPENAI_COMPATIBLE_KEY]: null } }), false);
  assert.equal(
    isLocalPointer({ ...base, speechProviders: { [OPENAI_COMPATIBLE_KEY]: { baseUrl: "http://127.0.0.1:23902" } } }),
    false,
  );
  assert.equal(isLocalPointer(null), false);
  assert.equal(isLocalPointer({}), false);
});

test("captureSnapshot + buildRestorePatch：原对象不存在时恢复为 null，存在时补齐 baseUrl/apiKey 占位", () => {
  const original = {
    whisper: { enabled: true, model: "small", language: "zh", provider: "dashscope" },
    speechProviders: { dashscope: { apiKey: "keep" }, [OPENAI_COMPATIBLE_KEY]: null },
  };
  const snapshot = captureSnapshot(original, new Date("2026-12-27T03:00:00.000Z"));
  assert.deepEqual(snapshot.whisper, original.whisper);
  assert.equal(snapshot.openaiCompatible, null);
  assert.equal(snapshot.capturedAt, "2026-12-27T03:00:00.000Z");
  assert.deepEqual(buildRestorePatch(snapshot), {
    whisper: original.whisper,
    speechProviders: { [OPENAI_COMPATIBLE_KEY]: null },
  });
  // 快照不含百炼密钥
  assert.equal(JSON.stringify(snapshot).includes("keep"), false);

  const withExisting = captureSnapshot({
    whisper: { provider: "dashscope" },
    speechProviders: { [OPENAI_COMPATIBLE_KEY]: { baseUrl: "https://api.example.com", sttModel: "whisper-1" } },
  });
  assert.deepEqual(withExisting.openaiCompatible, {
    baseUrl: "https://api.example.com",
    sttModel: "whisper-1",
    apiKey: null,
  });

  assert.equal(buildRestorePatch(null), null);
  assert.equal(buildRestorePatch({ whisper: null, openaiCompatible: null, capturedAt: "" }), null);
});

test("buildEnablePatch：只写 whisper.provider 与 openai-compatible 的 baseUrl/apiKey，不碰 sttModel", () => {
  const patch = buildEnablePatch("local-token") as any;
  assert.deepEqual(patch, {
    whisper: { provider: "openai-compatible" },
    speechProviders: { [OPENAI_COMPATIBLE_KEY]: { baseUrl: LOCAL_BASE_URL, apiKey: "local-token" } },
  });
  assert.equal("whisper" in patch && "sttModel" in patch.whisper, false);
  assert.equal("language" in patch.whisper, false);
});

test("verifyEnableSettings：三项写入回读校验，指出不一致的字段", () => {
  const token = "local-token";
  const good = {
    whisper: { provider: "openai-compatible" },
    speechProviders: { [OPENAI_COMPATIBLE_KEY]: { baseUrl: LOCAL_BASE_URL, apiKey: token } },
  };
  assert.deepEqual(verifyEnableSettings(good, token), { ok: true, problems: [] });

  const badProvider = verifyEnableSettings(
    { ...good, whisper: { provider: "dashscope" } },
    token,
  );
  assert.equal(badProvider.ok, false);
  assert.deepEqual(badProvider.problems, ["whisper.provider"]);

  const badKey = verifyEnableSettings(
    { ...good, speechProviders: { [OPENAI_COMPATIBLE_KEY]: { baseUrl: LOCAL_BASE_URL, apiKey: "other" } } },
    token,
  );
  assert.deepEqual(badKey.problems, ["speechProviders.openai-compatible.apiKey"]);

  const missing = verifyEnableSettings({ whisper: { provider: "openai-compatible" } }, token);
  assert.deepEqual(missing.problems, ["speechProviders.openai-compatible"]);
});

test("readApiKey：环境变量优先，其次 dashscope.apiKey，都没有返回 null", () => {
  const settings = { speechProviders: { dashscope: { apiKey: "from-settings" } } };
  assert.equal(readApiKey(settings, { DASHSCOPE_API_KEY: "from-env" }), "from-env");
  assert.equal(readApiKey(settings, {}), "from-settings");
  assert.equal(readApiKey(settings, { DASHSCOPE_API_KEY: "   " }), "from-settings");
  assert.equal(readApiKey({ speechProviders: { dashscope: { apiKey: "  " } } }, {}), null);
  assert.equal(readApiKey({ speechProviders: { [OPENAI_COMPATIBLE_KEY]: { apiKey: "local" } } }, {}), null);
  assert.equal(readApiKey(null, {}), null);
  assert.equal(readApiKey({}, {}), null);
});

test("readAlmaSettings：200 返回对象，非 2xx 与网络错误返回 ok:false，超时 1500 毫秒", async () => {
  let seenInit: RequestInit | null = null;
  const ok = await readAlmaSettings(
    fakeFetch(async (url, init) => {
      seenInit = init;
      assert.equal(url, "http://127.0.0.1:23001/api/settings");
      return { ok: true, status: 200, async json() { return { whisper: { provider: "dashscope" } }; } };
    }),
    "http://127.0.0.1:23001",
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && (ok.settings.whisper as any).provider, "dashscope");
  assert.equal(seenInit?.method, "GET");
  assert.equal(SETTINGS_TIMEOUT_MS, 1500);

  const notOk = await readAlmaSettings(
    fakeFetch(async () => ({ ok: false, status: 500, async json() { return {}; } })),
    "http://127.0.0.1:23001",
  );
  assert.deepEqual(notOk, { ok: false, status: 500, error: "HTTP 500" });

  const thrown = await readAlmaSettings(
    fakeFetch(async () => {
      throw new Error("fetch failed");
    }),
    "http://127.0.0.1:23001",
  );
  assert.equal(thrown.ok, false);
  assert.equal(thrown.ok === false && thrown.error, "fetch failed");

  const arrayBody = await readAlmaSettings(
    fakeFetch(async () => ({ ok: true, status: 200, async json() { return []; } })),
    "http://127.0.0.1:23001",
  );
  assert.equal(arrayBody.ok, false);
});

test("writeAlmaSettings：PUT 补丁到 /api/settings，非 2xx 与异常返回 ok:false", async () => {
  let seenMethod = "";
  let seenBody = "";
  const ok = await writeAlmaSettings(
    { whisper: { provider: "openai-compatible" } },
    fakeFetch(async (url, init) => {
      assert.equal(url, "http://127.0.0.1:23001/api/settings");
      seenMethod = String(init.method);
      seenBody = String(init.body);
      return { ok: true, status: 200 };
    }),
    "http://127.0.0.1:23001",
  );
  assert.deepEqual(ok, { ok: true, status: 200 });
  assert.equal(seenMethod, "PUT");
  assert.equal(seenBody, JSON.stringify({ whisper: { provider: "openai-compatible" } }));

  const failed = await writeAlmaSettings(
    { whisper: { provider: "openai-compatible" } },
    fakeFetch(async () => ({ ok: false, status: 400 })),
    "http://127.0.0.1:23001",
  );
  assert.deepEqual(failed, { ok: false, status: 400, error: "HTTP 400" });

  const thrown = await writeAlmaSettings(
    { whisper: { provider: "openai-compatible" } },
    fakeFetch(async () => {
      throw new Error("fetch failed");
    }),
    "http://127.0.0.1:23001",
  );
  assert.equal(thrown.ok, false);
});
