// 编排层（main.ts）：用假 context + 回环假 /api/settings 服务 + 回环桩上游，跑通
// 启用/停用/激活/释放/面板消息/导入导出，覆盖 B2、M1、M4 与「停用后再启用」的回归。
// 不联网、不计费、不占用 23901、不碰 ~/.config/alma/voice-glossary。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CANDIDATES_MAX, MODEL_PRIMARY, SUGGEST_MODEL } from "../plugin/constants.ts";
import { writeCandidatesAtomic } from "../plugin/candidates.ts";
import { activate, toSwitchValue } from "../plugin/main.ts";
import type { PluginDeps } from "../plugin/main.ts";
import { buildSilentWav, resolveUpstreamEndpoint } from "../plugin/upstream.ts";

const TEST_DASH_KEY = "unit-test-dashscope-key";
const BOUNDARY = "----VgMainBoundary";
const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugin");

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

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

function originalSettings(): Record<string, any> {
  return {
    whisper: { enabled: true, model: "small", language: "zh", provider: "dashscope" },
    speechProviders: { dashscope: { apiKey: "dashscope-key-in-settings" }, "openai-compatible": null },
    llm: { model: "whatever" },
  };
}

/** 复刻 Alma 的 PUT /api/settings 深合并语义：对象递归合并，null 覆盖。 */
function mergeDeep(base: any, patch: any): any {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out: any = base && typeof base === "object" && !Array.isArray(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) out[key] = mergeDeep(out[key], value);
  return out;
}

// ---------------------------------------------------------------------------
// 回环假服务：Alma 设置与上游桩
// ---------------------------------------------------------------------------

/**
 * 假 Alma 设置服务。`deferListen` 用来复刻重启时序：先不起监听（连接被拒），过一会儿再 `listen()`。
 * `failGetTimes` / `failGetAlways` 让 GET 先失败（模拟 API 还没就绪），`gets` 记 GET 次数。
 */
async function startAlmaStub(
  initial: Record<string, any>,
  options: { port?: number; deferListen?: boolean } = {},
) {
  const state: any = {
    settings: structuredClone(initial),
    puts: [] as any[],
    hang: false,
    failPutTimes: 0,
    gets: 0,
    failGetTimes: 0,
    failGetAlways: false,
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const reply = () => {
        if (res.writableEnded || res.destroyed) return;
        if (req.url !== "/api/settings") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        if (req.method === "GET") {
          state.gets += 1;
          if (state.failGetAlways || state.failGetTimes > 0) {
            if (state.failGetTimes > 0) state.failGetTimes -= 1;
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "starting" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(state.settings));
          return;
        }
        if (req.method === "PUT") {
          const patch = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (state.failPutTimes > 0) {
            state.failPutTimes -= 1;
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "settings_write_failed" }));
            return;
          }
          state.puts.push(patch);
          state.settings = mergeDeep(state.settings, patch);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "method_not_allowed" }));
      };
      if (state.hang) {
        const timer = setTimeout(reply, 10000);
        timer.unref?.();
        return;
      }
      reply();
    });
  });
  let listening = false;
  state.url = options.port !== undefined ? `http://127.0.0.1:${options.port}` : "";
  state.listen = () =>
    new Promise<void>((resolve, reject) => {
      if (listening) {
        resolve();
        return;
      }
      listening = true;
      const onError = (error: unknown) => reject(error);
      server.once("error", onError);
      server.listen(options.port ?? 0, "127.0.0.1", () => {
        server.removeListener("error", onError);
        if (state.url === "") {
          const address = server.address();
          state.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
        }
        resolve();
      });
    });
  if (options.deferListen !== true) await state.listen();
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      if (!listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  return state;
}

/**
 * 回环桩上游：按请求路径区分识别（`…/multimodal-generation/generation`）与候选提取（`…/text-generation/generation`）。
 * `env` 里的 `ALMA_VOICE_GLOSSARY_UPSTREAM` 只认裸 origin，插件自己把标准路径接在后面。
 */
async function startUpstreamStub() {
  const state: any = {
    calls: [] as any[],
    suggestCalls: [] as any[],
    paths: [] as string[],
    status: 200,
    text: "桩文本",
    hang: false,
    suggestStatus: 200,
    suggestText: "[]",
    suggestHang: false,
    suggestAborted: 0,
    // 真实 qwen-flash 的 content 是字符串；置 true 时改发数组形态（兼容形态用）。
    suggestContentArray: false,
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    res.on("close", () => {
      if (!res.writableEnded) state.suggestAborted += 1;
    });
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const requestPath = req.url ?? "";
      state.paths.push(requestPath);
      let body: any = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = null;
      }
      const entry = { path: requestPath, model: String(body?.model ?? ""), body };
      if (requestPath.includes("text-generation")) {
        state.suggestCalls.push(entry);
        if (state.suggestHang) return;
        if (state.suggestStatus !== 200) {
          res.writeHead(state.suggestStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "stub suggest error" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            output: {
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    // 默认按真实 qwen-flash 的形态发字符串 content（数组形态另设开关）
                    content: state.suggestContentArray ? [{ text: state.suggestText }] : state.suggestText,
                  },
                },
              ],
            },
            usage: { input_tokens: 120, output_tokens: 30 },
          }),
        );
        return;
      }
      state.calls.push(entry);
      if (state.hang) return;
      if (state.status !== 200) {
        res.writeHead(state.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub error" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ output: { text: state.text }, usage: { duration: 1, input_tokens: 5, output_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  // `ALMA_VOICE_GLOSSARY_UPSTREAM` 只认 `http://127.0.0.1:<port>` 形式，不能带路径。
  state.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return state;
}

// ---------------------------------------------------------------------------
// 假 context
// ---------------------------------------------------------------------------

function makeContext() {
  const store = new Map<string, unknown>();
  const notifications: Array<{ message: string; type: string }> = [];
  const statusItems: any[] = [];
  const panels: any[] = [];
  const commands = new Map<string, (...args: any[]) => Promise<any>>();
  const logs: string[] = [];
  const context: any = {
    extensionPath: pluginDir,
    logger: {
      info: (message: string) => logs.push(`info ${message}`),
      warn: (message: string) => logs.push(`warn ${message}`),
      error: (message: string) => logs.push(`error ${message}`),
    },
    settings: {
      get: async (key: string, fallback: unknown) => (store.has(key) ? store.get(key) : fallback),
      update: async (key: string, value: unknown) => {
        store.set(key, value);
      },
    },
    ui: {
      showNotification: (message: string, options?: { type?: string }) => {
        notifications.push({ message, type: options?.type ?? "info" });
      },
      createStatusBarItem: (options: any) => {
        const item: any = {
          id: options.id,
          text: "",
          tooltip: "",
          command: "",
          visible: false,
          disposed: false,
          show() {
            item.visible = true;
          },
          dispose() {
            item.disposed = true;
          },
        };
        statusItems.push(item);
        return item;
      },
      createPanel: (options: any) => {
        let listener: ((message: any) => unknown) | null = null;
        const panel: any = {
          id: options.id,
          html: options.html,
          posted: [] as any[],
          shown: false,
          disposed: false,
          postMessage: (message: any) => panel.posted.push(message),
          onMessage: (callback: (message: any) => unknown) => {
            listener = callback;
            return {
              dispose() {
                listener = null;
              },
            };
          },
          show() {
            panel.shown = true;
          },
          dispose() {
            panel.disposed = true;
          },
          /** 测试侧模拟面板发来的消息。 */
          emit: async (message: any) => {
            if (listener) await listener(message);
          },
        };
        panels.push(panel);
        return panel;
      },
      showInputBox: async () => "",
    },
    commands: {
      register: (id: string, options: any) => {
        commands.set(id, options.handler);
        return {
          dispose: () => commands.delete(id),
        };
      },
    },
  };
  return { context, store, notifications, statusItems, panels, commands, logs };
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

async function setup(
  options: {
    settings?: Record<string, any>;
    store?: Record<string, unknown>;
    deps?: Partial<PluginDeps>;
    localPort?: number;
    /** 启动竞态夹具：固定 Alma 端口 / 先不监听 / 过多久才监听 / GET 先失败几次（-1 表示一直失败）。 */
    almaPort?: number;
    deferAlmaListen?: boolean;
    listenAlmaAfterMs?: number;
    almaFailGets?: number;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vg-main-test-"));
  const glossaryFile = path.join(dir, "glossary.json");
  const logFile = path.join(dir, "logs", "voice-glossary.log");
  const exportsDir = path.join(dir, "exports");
  const candidatesFile = path.join(dir, "candidates.json");
  const dismissedFile = path.join(dir, "glossary-dismissed.json");
  const localPort = options.localPort ?? (await freePort());
  const alma = await startAlmaStub(options.settings ?? originalSettings(), {
    port: options.almaPort,
    deferListen: options.deferAlmaListen === true,
  });
  if (options.almaFailGets !== undefined) {
    if (options.almaFailGets < 0) alma.failGetAlways = true;
    else alma.failGetTimes = options.almaFailGets;
  }
  const upstream = await startUpstreamStub();
  const ctx = makeContext();
  for (const [key, value] of Object.entries(options.store ?? {})) ctx.store.set(key, value);

  const deps: PluginDeps = {
    almaBaseUrl: alma.url,
    env: { DASHSCOPE_API_KEY: TEST_DASH_KEY, ALMA_VOICE_GLOSSARY_UPSTREAM: upstream.url },
    localPort,
    glossaryFile,
    logFile,
    exportsDir,
    candidatesFile,
    dismissedFile,
    ...(options.deps ?? {}),
  };
  // 启动竞态：Alma 的 HTTP API 在 activate 进行到一半时才开始监听。
  let listenTimer: ReturnType<typeof setTimeout> | null = null;
  if (options.listenAlmaAfterMs !== undefined) {
    listenTimer = setTimeout(() => {
      listenTimer = null;
      void alma.listen();
    }, options.listenAlmaAfterMs);
    listenTimer.unref?.();
  }
  const handle = await activate(ctx.context, deps);
  const localBaseUrl = `http://127.0.0.1:${localPort}`;
  const suggestLogLines = (): any[] => {
    if (!fs.existsSync(logFile)) return [];
    return fs
      .readFileSync(logFile, "utf-8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((line) => line.event === "suggest");
  };
  // 兜底：上游覆盖必须真的生效，否则启用流程会打真实百炼端点（既慢又可能计费）。
  // 覆盖值只能是裸 origin，插件自己把两条链路的路径接在后面。
  const endpoint = resolveUpstreamEndpoint(deps.env);
  if (
    endpoint.label !== "stub" ||
    !endpoint.url.startsWith(`${upstream.url}/`) ||
    !endpoint.suggestUrl.startsWith(`${upstream.url}/`)
  ) {
    throw new Error(`上游桩没接上：label=${endpoint.label} url=${endpoint.url} suggestUrl=${endpoint.suggestUrl}`);
  }
  return {
    dir,
    glossaryFile,
    logFile,
    exportsDir,
    candidatesFile,
    dismissedFile,
    localPort,
    localBaseUrl,
    alma,
    upstream,
    deps,
    handle,
    ...ctx,
    enable: async () => ctx.commands.get("enable")!(),
    disable: async () => ctx.commands.get("disable")!(),
    dispose: async () => {
      await handle.dispose();
    },
    transcribe: async () => transcribeLocal(localBaseUrl, String(ctx.store.get("localToken") ?? "")),
    /** 等到候选提取写完日志行（异步，响应写出之后才跑）；`count` 是期望累计的 suggest 行数。 */
    waitForSuggestLog: async (count: number = 1, timeoutMs: number = 3000): Promise<any> => {
      let found: any = null;
      await waitFor(
        () => {
          const all = suggestLogLines();
          if (all.length < count) return false;
          found = all[all.length - 1];
          return true;
        },
        timeoutMs,
        `候选提取日志（第 ${count} 行）`,
      );
      return found;
    },
    suggestLogLines: (): any[] => suggestLogLines(),
    teardown: async () => {
      if (listenTimer !== null) {
        clearTimeout(listenTimer);
        listenTimer = null;
      }
      await handle.dispose();
      await alma.close();
      await upstream.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function transcribeLocal(base: string, token: string): Promise<{ status: number; json: any }> {
  const audio = Buffer.from(buildSilentWav(200, 16000, 1));
  const chunks: Buffer[] = [];
  const push = (text: string) => chunks.push(Buffer.from(text, "utf8"));
  push(`--${BOUNDARY}\r\n`);
  push('Content-Disposition: form-data; name="file"; filename="speech.wav"\r\n');
  push("Content-Type: audio/wav\r\n\r\n");
  chunks.push(audio);
  push("\r\n");
  push(`--${BOUNDARY}\r\n`);
  push('Content-Disposition: form-data; name="language"\r\n\r\n');
  push("zh\r\n");
  push(`--${BOUNDARY}--\r\n`);
  const response = await fetch(`${base}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/form-data; boundary=${BOUNDARY}` },
    body: Buffer.concat(chunks),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

// ---------------------------------------------------------------------------
// activate：未启用
// ---------------------------------------------------------------------------

test("编排：featureEnabled=false 时不监听端口，状态栏未启用，命令与面板都注册", async () => {
  const h = await setup();
  try {
    assert.equal(h.statusItems[0].id, "voice-glossary-status");
    assert.equal(h.statusItems[0].text, "未启用");
    assert.equal(h.statusItems[0].visible, true);
    assert.equal(h.statusItems[0].command, "voice-glossary.openPanel");
    assert.deepEqual([...h.commands.keys()].sort(), ["disable", "enable", "export", "import", "openPanel"]);
    assert.equal(h.panels.length, 1);
    assert.ok(String(h.panels[0].html).includes("语音术语库"), "panel.html 从 extensionPath 读到了");
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`), "未启用不监听端口");
    assert.equal(h.alma.puts.length, 0, "未启用时不改全局设置");
    // 上游接线：ALMA_VOICE_GLOSSARY_UPSTREAM 生效后 tooltip 显示测试上游
    assert.ok(h.statusItems[0].tooltip.includes("上游：测试上游"));
  } finally {
    await h.teardown();
  }
});

test("编排：未启用但设置残留指向本插件时，activate 立即恢复快照并清空它", async () => {
  const localPort = await freePort();
  const dirty = originalSettings();
  dirty.whisper.provider = "openai-compatible";
  dirty.speechProviders["openai-compatible"] = { baseUrl: `http://127.0.0.1:${localPort}`, apiKey: "old-token" };
  const h = await setup({
    settings: dirty,
    localPort,
    store: {
      localToken: "b".repeat(64),
      settingsSnapshot: { whisper: originalSettings().whisper, openaiCompatible: null, capturedAt: "2026-12-27T00:00:00.000Z" },
    },
  });
  try {
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
    assert.equal(h.alma.settings.speechProviders["openai-compatible"], null);
    assert.equal(h.store.get("settingsSnapshot"), null);
    assert.equal(h.statusItems[0].text, "未启用");
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------------------
// 启用 / 停用
// ---------------------------------------------------------------------------

test("编排：启用成功写入全局设置并回读确认，状态栏变为术语库增强", async () => {
  const h = await setup();
  try {
    const result = await h.enable();
    assert.equal(result.ok, true);
    assert.equal(result.baseUrl, h.localBaseUrl);
    assert.equal(result.upstream, "stub");

    const token = String(h.store.get("localToken"));
    assert.equal(token.length, 64);

    const settings = h.alma.settings;
    assert.equal(settings.whisper.provider, "openai-compatible");
    assert.equal(settings.whisper.model, "small", "不碰 whisper 的其他键");
    assert.equal(settings.whisper.language, "zh");
    assert.equal(settings.speechProviders["openai-compatible"].baseUrl, h.localBaseUrl);
    assert.equal(settings.speechProviders["openai-compatible"].apiKey, token);
    assert.equal(settings.speechProviders.dashscope.apiKey, "dashscope-key-in-settings", "不碰百炼密钥");
    assert.deepEqual(settings.llm, { model: "whatever" }, "不碰无关设置");

    const snapshot = h.store.get("settingsSnapshot") as any;
    assert.equal(snapshot.whisper.provider, "dashscope", "快照存启用前的 whisper");
    assert.equal(snapshot.openaiCompatible, null);
    assert.equal(JSON.stringify(snapshot).includes(TEST_DASH_KEY), false, "快照不含百炼密钥");
    assert.equal(JSON.stringify(snapshot).includes("dashscope-key-in-settings"), false);
    assert.equal(h.store.get("featureEnabled"), true);
    assert.equal(h.statusItems[0].text, "术语库增强");

    const health = await fetch(`${h.localBaseUrl}/healthz`).then((response) => response.json());
    assert.deepEqual(health, { ok: true, featureEnabled: true, state: "enhanced", glossary: "ok", upstream: "stub" });

    assert.equal(h.upstream.calls.length, 1, "启用只做一次上游连通校验");
    assert.equal(h.upstream.calls[0].model, MODEL_PRIMARY);
    assert.equal("vocabulary" in h.upstream.calls[0].body.parameters, false, "校验请求不带热词");

    const notice = h.notifications.find((item) => item.type === "success");
    assert.ok(notice && notice.message.includes("已启用"));

    const raw = fs.readFileSync(h.logFile, "utf-8");
    assert.ok(raw.includes("enableCheck"));
    assert.equal(raw.includes(TEST_DASH_KEY), false, "日志不含百炼密钥");
    assert.equal(raw.includes(token), false, "日志不含本地 token");
  } finally {
    await h.teardown();
  }
});

test("编排：端口被占用时启用失败，全局设置不变，状态栏与通知说明端口冲突", async () => {
  const h = await setup();
  const blocker = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(h.localPort, "127.0.0.1", resolve);
    });
    const result = await h.enable();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "EADDRINUSE");
    assert.equal(h.alma.puts.length, 0, "没写全局设置");
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
    assert.equal(h.statusItems[0].text, `错误：端口 ${h.localPort} 被占用`);
    const notice = h.notifications.find((item) => item.type === "error");
    assert.ok(notice && notice.message.includes("被占用"));
    assert.equal(h.upstream.calls.length, 0, "端口都没绑上，不调上游（不花钱）");
    assert.equal(h.store.get("featureEnabled") ?? false, false);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await h.teardown();
  }
});

test("编排：启用 → 停用 → 再启用之后本地服务仍能转写 200（B1 回归）", async () => {
  const h = await setup();
  try {
    assert.equal((await h.enable()).ok, true);
    const first = await h.transcribe();
    assert.equal(first.status, 200);
    assert.equal(first.json.text, "桩文本");

    const disabled = await h.disable();
    assert.equal(disabled.ok, true);
    assert.equal(disabled.settingsRestored, true);
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
    assert.equal(h.alma.settings.speechProviders["openai-compatible"], null);
    assert.equal(h.statusItems[0].text, "未启用");
    assert.equal(h.store.get("featureEnabled"), false);
    assert.equal(h.store.get("settingsSnapshot"), null);
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`), "停用后端口释放");

    assert.equal((await h.enable()).ok, true, "第二次启用");
    const second = await h.transcribe();
    assert.equal(second.status, 200, "停用后再启用不能 503");
    assert.equal(second.json.text, "桩文本");
    assert.equal(h.statusItems[0].text, "术语库增强");
    assert.equal(h.alma.settings.whisper.provider, "openai-compatible");
  } finally {
    await h.teardown();
  }
});

test("编排：停用时全局设置已被用户改成别的通道就不覆盖，只关本地服务", async () => {
  const h = await setup();
  try {
    assert.equal((await h.enable()).ok, true);
    // 用户在 Alma 设置界面里手动把识别通道切回 dashscope
    h.alma.settings.whisper.provider = "dashscope";
    const putsBefore = h.alma.puts.length;
    const disabled = await h.disable();
    assert.equal(disabled.ok, true);
    assert.equal(h.alma.puts.length, putsBefore, "不覆盖用户的通道选择");
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
    assert.equal(h.store.get("featureEnabled"), false);
    assert.equal(h.store.get("settingsSnapshot"), null, "没有脏指向时也清掉快照");
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`));
  } finally {
    await h.teardown();
  }
});

test("编排：已启用时再次执行启用走重新对齐分支，不覆盖快照", async () => {
  const h = await setup();
  try {
    assert.equal((await h.enable()).ok, true);
    const snapshotBefore = JSON.stringify(h.store.get("settingsSnapshot"));
    const again = await h.enable();
    assert.equal(again.ok, true);
    assert.equal(JSON.stringify(h.store.get("settingsSnapshot")), snapshotBefore, "不把插件自己写的值存成快照");
    assert.equal(h.alma.settings.whisper.provider, "openai-compatible");
    const disabled = await h.disable();
    assert.equal(disabled.settingsRestored, true);
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------------------
// 失败语义（M4）
// ---------------------------------------------------------------------------

test("编排：首次启用时上游 401，设置保持原样、本地服务关掉、通知说保持原通道", async () => {
  const h = await setup();
  try {
    h.upstream.status = 401;
    const result = await h.enable();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "upstream_check_failed");
    assert.equal(result.outcome, "untouched");
    assert.equal(h.alma.puts.length, 0);
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
    assert.equal(h.statusItems[0].text, "错误：百炼密钥无效（HTTP 401）");
    const notice = h.notifications.find((item) => item.type === "error");
    assert.ok(notice && notice.message.includes("保持原通道"));
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`), "失败后本地服务已关");
    assert.equal(h.store.get("featureEnabled") ?? false, false);
    assert.equal(fs.readFileSync(h.logFile, "utf-8").includes(TEST_DASH_KEY), false);
  } finally {
    await h.teardown();
  }
});

test("编排：重新对齐启用失败时不关本地服务，通知与状态与实际一致（M4 回归）", async () => {
  const h = await setup();
  try {
    assert.equal((await h.enable()).ok, true);
    h.upstream.status = 401;
    const again = await h.enable();
    assert.equal(again.ok, false);
    assert.equal(again.outcome, "kept-running");

    const health = await fetch(`${h.localBaseUrl}/healthz`).then((response) => response.json());
    assert.equal(health.ok, true, "重新对齐失败不该把本地服务关掉");
    assert.equal(h.alma.settings.whisper.provider, "openai-compatible", "设置仍指向本插件");
    assert.equal(h.store.get("featureEnabled"), true);
    assert.equal(h.statusItems[0].text, "错误：百炼密钥无效（HTTP 401）");

    const notice = h.notifications.filter((item) => item.type === "error").pop();
    assert.ok(notice && notice.message.includes("本地服务继续运行"));
    assert.equal(notice!.message.includes("保持原通道"), false, "不能说语音保持原通道");

    const disabled = await h.disable();
    assert.equal(disabled.settingsRestored, true, "用户仍能靠停用命令恢复原设置");
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
  } finally {
    await h.teardown();
  }
});

test("编排：写入 Alma 设置失败时回滚原设置并关本地服务，通知说明已恢复原值", async () => {
  const h = await setup();
  try {
    // 只有首次 PUT 失败，回滚时的那次 PUT 正常
    h.alma.failPutTimes = 1;
    const result = await h.enable();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "settings_write_failed");
    assert.equal(result.outcome, "restored");
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
    assert.equal(h.statusItems[0].text, "错误：写入 Alma 设置失败（HTTP 500）");
    const notice = h.notifications.find((item) => item.type === "error");
    assert.ok(notice && notice.message.includes("恢复为启用前的原值"));
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`), "回滚后本地服务已关");
    assert.equal(h.store.get("featureEnabled") ?? false, false);
  } finally {
    await h.teardown();
  }
});

test("编排：回滚也写不进设置时如实提示，并把本地服务关掉（首次启用）", async () => {
  const h = await setup();
  try {
    h.alma.failPutTimes = 99;
    const result = await h.enable();
    assert.equal(result.ok, false);
    assert.equal(result.outcome, "untouched");
    assert.equal(h.alma.settings.whisper.provider, "dashscope", "PUT 全失败，全局设置没变");
    const notice = h.notifications.find((item) => item.type === "error");
    assert.ok(notice && notice.message.includes("保持原通道"));
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`));
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------------------
// B2：dispose 保留快照、activate 补抓快照
// ---------------------------------------------------------------------------

test("编排：dispose 之后重新 activate（featureEnabled=true）再停用仍能恢复原设置（B2 回归）", async () => {
  const h = await setup();
  try {
    assert.equal((await h.enable()).ok, true);
    assert.equal(h.alma.settings.whisper.provider, "openai-compatible");

    // 模拟插件刷新：dispose 恢复原设置，但保留快照与 featureEnabled
    await h.dispose();
    assert.equal(h.alma.settings.whisper.provider, "dashscope", "dispose 先把原设置还回去");
    assert.equal(h.alma.settings.speechProviders["openai-compatible"], null);
    assert.equal(h.store.get("featureEnabled"), true, "dispose 不改 featureEnabled");
    const snapshotAfterDispose = h.store.get("settingsSnapshot") as any;
    assert.ok(snapshotAfterDispose, "dispose 成功后不清空快照");
    assert.equal(snapshotAfterDispose.whisper.provider, "dashscope");

    // 新实例接管：activate 重新对齐
    const again = await activate(h.context, h.deps);
    try {
      assert.equal(h.alma.settings.whisper.provider, "openai-compatible", "activate 重新对齐");
      assert.equal(h.statusItems[h.statusItems.length - 1].text, "术语库增强");

      const disabled = await h.disable();
      assert.equal(disabled.ok, true);
      assert.equal(disabled.settingsRestored, true, "刷新之后停用命令仍能恢复原设置");
      assert.equal(h.alma.settings.whisper.provider, "dashscope");
      assert.equal(h.alma.settings.speechProviders["openai-compatible"], null);
      assert.equal(h.alma.settings.whisper.model, "small");
      assert.equal(h.store.get("settingsSnapshot"), null, "停用成功恢复之后才清空快照");
    } finally {
      await again.dispose();
    }
  } finally {
    await h.teardown();
  }
});

test("编排：featureEnabled=true 但快照缺失时 activate 先补抓快照，之后停用仍能恢复（B2 兜底）", async () => {
  const h = await setup({ store: { featureEnabled: true, localToken: "t".repeat(64) } });
  try {
    // activate 时全局设置还是原值（dashscope），正好是要留下的快照
    assert.equal(h.alma.settings.whisper.provider, "openai-compatible", "activate 对齐到本插件");
    const snapshot = h.store.get("settingsSnapshot") as any;
    assert.ok(snapshot, "补抓了快照");
    assert.equal(snapshot.whisper.provider, "dashscope");
    assert.equal(snapshot.openaiCompatible, null);
    assert.equal(h.statusItems[0].text, "术语库增强");

    const disabled = await h.disable();
    assert.equal(disabled.settingsRestored, true);
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
    assert.equal(h.alma.settings.speechProviders["openai-compatible"], null);
  } finally {
    await h.teardown();
  }
});

test("编排：快照缺失且设置已指向本插件时，activate 不抓脏快照，停用时如实告警", async () => {
  const localPort = await freePort();
  const token = "a".repeat(64);
  const dirty = originalSettings();
  dirty.whisper.provider = "openai-compatible";
  dirty.speechProviders["openai-compatible"] = { baseUrl: `http://127.0.0.1:${localPort}`, apiKey: token };
  const h = await setup({
    settings: dirty,
    localPort,
    store: { featureEnabled: true, localToken: token },
  });
  try {
    assert.equal(h.store.get("settingsSnapshot") ?? null, null, "指向本插件的设置不能当原值快照存下来");
    assert.ok(h.logs.some((line) => line.includes("没有可恢复的原始设置")));
    assert.equal(h.statusItems[0].text, "术语库增强");

    const disabled = await h.disable();
    assert.equal(disabled.ok, true);
    assert.equal(disabled.settingsRestored, false);
    assert.ok(String(disabled.warning).includes("缺少设置快照"));
    const notice = h.notifications.filter((item) => item.type === "warning").pop();
    assert.ok(notice && notice.message.includes("恢复 Alma 设置失败"));
    assert.equal(h.alma.settings.whisper.provider, "openai-compatible", "无处可取时不改全局设置");
    assert.equal(h.store.get("featureEnabled"), false);
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------------------
// N1 / N2：复审第二轮的回归
// ---------------------------------------------------------------------------

test("编排：停用恢复失败后再启用，保留原快照，最终停用仍能恢复原设置（N1 回归）", async () => {
  const h = await setup();
  try {
    assert.equal((await h.enable()).ok, true);
    const token = String(h.store.get("localToken"));

    // 停用时恢复 PUT 失败：全局设置仍指向本插件，featureEnabled 变 false，好快照必须留着
    h.alma.failPutTimes = 1;
    const failed = await h.disable();
    assert.equal(failed.ok, true);
    assert.equal(failed.settingsRestored, false);
    assert.ok(String(failed.warning).includes("HTTP 500"));
    assert.equal(h.alma.settings.whisper.provider, "openai-compatible");
    assert.equal(h.alma.settings.speechProviders["openai-compatible"].baseUrl, h.localBaseUrl);
    const goodSnapshot = h.store.get("settingsSnapshot") as any;
    assert.equal(goodSnapshot.whisper.provider, "dashscope", "恢复失败时好快照要留着");
    assert.equal(h.store.get("featureEnabled"), false);

    // 用户这时点启用（featureEnabled=false 的首次启用分支）：不能把指向本插件的脏值存成「原值」
    const again = await h.enable();
    assert.equal(again.ok, true);
    const snapshotAfter = h.store.get("settingsSnapshot") as any;
    assert.equal(snapshotAfter.whisper.provider, "dashscope", "旧快照不能被脏值覆盖");
    assert.equal(snapshotAfter.openaiCompatible, null);
    assert.equal(JSON.stringify(snapshotAfter).includes(token), false, "快照里不能出现本地 token");
    assert.ok(h.logs.some((line) => line.includes("保留旧快照")));

    // 再次停用必须真的把设置恢复成 dashscope，而不是把脏快照「成功」写回去
    const disabled = await h.disable();
    assert.equal(disabled.settingsRestored, true);
    assert.equal(h.alma.settings.whisper.provider, "dashscope");
    assert.equal(h.alma.settings.speechProviders["openai-compatible"], null);
    assert.equal(h.store.get("settingsSnapshot"), null);
  } finally {
    await h.teardown();
  }
});

test("编排：端口占用且原本启用、回滚又失败时，通知写「本地服务未在监听」（N2 回归）", async () => {
  const localPort = await freePort();
  const blocker = net.createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(localPort, "127.0.0.1", resolve);
  });
  const token = "c".repeat(64);
  const h = await setup({
    localPort,
    store: {
      featureEnabled: true,
      localToken: token,
      settingsSnapshot: {
        whisper: { enabled: true, model: "small", language: "zh", provider: "dashscope" },
        openaiCompatible: null,
        capturedAt: "2026-12-27T00:00:00.000Z",
      },
    },
  });
  try {
    // activate 时端口已被别的进程占用：状态栏报错，设置没指向本插件所以 featureEnabled 保持 true
    assert.equal(h.statusItems[0].text, `错误：端口 ${localPort} 被占用`);
    assert.equal(h.store.get("featureEnabled"), true);
    assert.equal(h.upstream.calls.length, 0, "端口没绑上不调上游");

    // 再点启用：绑端口仍失败，回滚的恢复 PUT 也失败
    h.alma.failPutTimes = 99;
    const result = await h.enable();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "EADDRINUSE");
    assert.equal(result.outcome, "kept-stopped");
    assert.equal(h.upstream.calls.length, 0);

    const notice = h.notifications.filter((item) => item.type === "error").pop();
    assert.ok(notice && notice.message.includes("本地服务未在监听"));
    assert.equal(notice!.message.includes("本地服务继续运行"), false, "服务根本没起来，不能说继续运行");
    assert.ok(notice!.message.includes("停用命令恢复原设置"), "仍然告诉用户怎么恢复");
    assert.equal(h.alma.settings.whisper.provider, "dashscope", "设置既没被写坏，也没被恢复成别的值");
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await h.teardown();
  }
});

// ---------------------------------------------------------------------------
// 面板消息与命令
// ---------------------------------------------------------------------------

test("编排：面板消息处理词条新增/改写/删除与非法输入", async () => {
  const h = await setup();
  try {
    const panel = h.panels[0];
    await panel.emit({ type: "ready" });
    const first = panel.posted.find((item: any) => item.type === "state");
    assert.equal(first.glossary.state, "ok");
    assert.deepEqual(first.glossary.entries, []);
    assert.equal(first.featureEnabled, false);
    assert.equal(first.status.text, "未启用");
    assert.equal(first.limits.maxHotwords, 2000);

    await panel.emit({ type: "add", term: "  Magpie ", weight: 5, superHot: true });
    let entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.deepEqual(entries, [{ term: "Magpie", weight: 5, superHot: true, enabled: true }]);

    await panel.emit({ type: "add", term: "magpie" });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.ok === false && item.text.includes("已存在")));

    await panel.emit({ type: "add", term: "" });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.ok === false && item.text.includes("术语为空")));

    await panel.emit({ type: "add", term: "Alma", weight: 9 });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.ok === false && item.text.includes("权重")));

    await panel.emit({ type: "add", term: "Alma", weight: "4" });
    await panel.emit({ type: "update", term: "Magpie" });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("没有要修改的字段")));

    await panel.emit({ type: "update", term: "Magpie", weight: 2, enabled: false });
    entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.equal(entries[0].weight, 2);
    assert.equal(entries[0].enabled, false);
    assert.equal(entries[0].superHot, true, "没传的字段保持不变");

    await panel.emit({ type: "update", term: "Magpie", superHot: "yes" });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("布尔")));

    await panel.emit({ type: "update", term: "不存在", weight: 3 });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.ok === false && item.text.includes("未找到")));

    await panel.emit({ type: "remove", term: "MAGPIE" });
    entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.deepEqual(entries, []);

    await panel.emit({ type: "nope" });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("未知操作")));

    // 面板上的「清空后计数」：hotwords 与 superHotwords 回到 0
    const lastState = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(lastState.glossary.hotwords, 0);
    assert.equal(lastState.glossary.total, 0);
  } finally {
    await h.teardown();
  }
});

test("编排：面板写入不动外部编辑器写的违规词条（M2 回归）", async () => {
  const h = await setup();
  try {
    fs.writeFileSync(
      h.glossaryFile,
      JSON.stringify({
        version: 1,
        entries: [
          { term: "Magpie", weight: 4, superHot: false, enabled: true },
          { term: "手动加的词", weight: 10, superHot: false, enabled: true },
        ],
      }),
      "utf-8",
    );
    const panel = h.panels[0];
    await panel.emit({ type: "ready" });
    const state = panel.posted.find((item: any) => item.type === "state");
    assert.equal(state.glossary.skipped, 1, "读盘仍把违规条目算作跳过");

    await panel.emit({ type: "add", term: "Alma", weight: 3 });
    const entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.deepEqual(
      entries.map((item: any) => item.term),
      ["Magpie", "手动加的词", "Alma"],
      "违规条目没有被面板写盘删掉",
    );
    assert.equal(entries[1].weight, 10);
  } finally {
    await h.teardown();
  }
});

test("编排：删除合法词条时面板如实提示同名违规条目仍留在文件里（N3）", async () => {
  const h = await setup();
  try {
    fs.writeFileSync(
      h.glossaryFile,
      JSON.stringify({
        version: 1,
        entries: [
          { term: "Alma", weight: 10, superHot: false, enabled: true },
          { term: "Alma", weight: 3, superHot: false, enabled: true },
        ],
      }),
      "utf-8",
    );
    const panel = h.panels[0];
    await panel.emit({ type: "remove", term: "Alma" });

    const remaining = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.deepEqual(remaining, [{ term: "Alma", weight: 10, superHot: false, enabled: true }], "违规条目原样留盘");
    const feedback = panel.posted.filter((item: any) => item.type === "feedback").pop();
    assert.equal(feedback.ok, true);
    assert.ok(feedback.text.includes("已删除「Alma」"));
    assert.ok(feedback.text.includes("另有 1 条同名条目因违规被读盘跳过"), "面板要说清楚没删干净");
  } finally {
    await h.teardown();
  }
});

test("编排：术语库损坏时面板拒绝写盘，文件不被改写，导出也失败", async () => {
  const h = await setup();
  try {
    fs.writeFileSync(h.glossaryFile, "{ broken", "utf-8");
    const panel = h.panels[0];
    await panel.emit({ type: "ready" });
    const state = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(state.glossary.state, "corrupt");

    await panel.emit({ type: "add", term: "Magpie" });
    assert.ok(
      panel.posted.some((item: any) => item.type === "feedback" && item.ok === false && item.text.includes("术语库文件损坏")),
    );
    assert.equal(fs.readFileSync(h.glossaryFile, "utf-8"), "{ broken", "损坏文件不被改写");

    const exported = await h.commands.get("export")!();
    assert.equal(exported.ok, false);
    assert.equal(exported.error, "glossary_corrupt");
  } finally {
    await h.teardown();
  }
});

test("编排：导入命令追加合并、导出命令写出文件并通知路径，缺文件与空路径如实反馈", async () => {
  const h = await setup();
  try {
    const importFile = path.join(h.dir, "import.json");
    fs.writeFileSync(
      importFile,
      JSON.stringify({ version: 1, entries: [{ term: "Magpie", weight: 5 }, { term: "祺元", weight: 4, superHot: true }] }),
      "utf-8",
    );

    const imported = await h.commands.get("import")!(importFile);
    assert.equal(imported.ok, true);
    assert.equal(imported.added, 2);
    assert.ok(h.notifications.some((item) => item.message.includes("导入完成")));

    const again = await h.commands.get("import")!(importFile);
    assert.equal(again.ok, true);
    assert.equal(again.added, 0);
    assert.equal(again.deduped, 2);

    const exported = await h.commands.get("export")!();
    assert.equal(exported.ok, true);
    assert.equal(exported.entries, 2);
    assert.ok(String(exported.path).startsWith(h.exportsDir));
    assert.ok(fs.existsSync(String(exported.path)));
    const roundTrip = JSON.parse(fs.readFileSync(String(exported.path), "utf-8"));
    assert.equal(roundTrip.version, 1);
    assert.deepEqual(
      roundTrip.entries.map((item: any) => item.term),
      ["Magpie", "祺元"],
    );

    const cancelled = await h.commands.get("import")!();
    assert.deepEqual(cancelled, { ok: false, cancelled: true });

    const missing = await h.commands.get("import")!(path.join(h.dir, "nope.json"));
    assert.equal(missing.ok, false);
    assert.equal(missing.error, "read_failed");
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------------------
// dispose
// ---------------------------------------------------------------------------

test("编排：dispose 释放状态栏、面板与命令，端口不再监听", async () => {
  const h = await setup();
  try {
    assert.equal(h.statusItems[0].visible, true);
    assert.equal(h.commands.size, 5);
    await h.dispose();
    assert.equal(h.statusItems[0].disposed, true);
    assert.equal(h.panels[0].disposed, true);
    assert.equal(h.commands.size, 0);
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`));
  } finally {
    await h.teardown();
  }
});

test("编排：dispose 在预算内返回，即使 Alma 设置接口很慢且有待处理请求（M1 回归）", async () => {
  const h = await setup({ deps: { disposeBudgetMs: 700, settingsTimeoutMs: 400 } });
  try {
    assert.equal((await h.enable()).ok, true);
    const token = String(h.store.get("localToken"));

    // 挂一个在途转写请求（桩上游不响应）
    h.upstream.hang = true;
    const inflight = transcribeLocal(h.localBaseUrl, token).catch(() => null);
    await waitFor(() => h.upstream.calls.length === 2, 3000, "上游收到在途转写");

    // Alma 设置接口变慢，dispose 的读/写都会撞到超时
    h.alma.hang = true;
    const started = Date.now();
    await h.dispose();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1600, `dispose 应在预算内返回，实际 ${elapsed} 毫秒`);

    await inflight;
    assert.ok(h.logs.some((line) => line.includes("dispose")), "慢响应被记进日志");
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------------------
// 启动竞态：Alma 重启时先起插件激活链、后让 HTTP API 监听，
// 所以 activate 里第一次 GET /api/settings 可能被拒（ECONNREFUSED）。
// ---------------------------------------------------------------------------

test("启动竞态：API 晚就绪时 activate 有界等待后进入未启用状态（不显示错误）", async () => {
  const almaPort = await freePort();
  const h = await setup({
    almaPort,
    deferAlmaListen: true,
    listenAlmaAfterMs: 300,
    deps: { startupWaitMs: 2000, startupRetryMs: 50, startupRecheckMs: 5000, startupRecheckMax: 1 },
  });
  try {
    assert.equal(h.statusItems[0].text, "未启用");
    assert.ok(h.alma.gets >= 1, "API 起来后读到了设置");
    assert.equal(h.alma.puts.length, 0, "未启用时不改全局设置");
    assert.equal(h.store.get("featureEnabled") ?? false, false);
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`), "未启用不监听端口");
    assert.equal(
      h.logs.some((line) => line.includes("读不到 Alma 设置")),
      false,
      "等待成功时不该留下「读不到 Alma 设置」的日志",
    );
  } finally {
    await h.teardown();
  }
});

test("启动竞态：API 晚就绪且 featureEnabled=true 时 activate 最终绑端口并对齐设置", async () => {
  const almaPort = await freePort();
  const localPort = await freePort();
  const h = await setup({
    almaPort,
    localPort,
    deferAlmaListen: true,
    listenAlmaAfterMs: 300,
    store: {
      featureEnabled: true,
      localToken: "c".repeat(64),
      settingsSnapshot: {
        whisper: originalSettings().whisper,
        openaiCompatible: null,
        capturedAt: "2026-12-27T00:00:00.000Z",
      },
    },
    deps: { startupWaitMs: 2000, startupRetryMs: 50, startupRecheckMs: 5000, startupRecheckMax: 1 },
  });
  try {
    assert.equal(h.statusItems[0].text, "术语库增强");
    const health: any = await fetch(`${h.localBaseUrl}/healthz`).then((response) => response.json());
    assert.equal(health.ok, true);
    assert.equal(health.featureEnabled, true);
    assert.equal(h.alma.settings.whisper.provider, "openai-compatible");
    assert.equal(h.alma.settings.speechProviders["openai-compatible"].baseUrl, h.localBaseUrl);
    assert.equal(h.alma.settings.speechProviders["openai-compatible"].apiKey, "c".repeat(64));
    assert.equal(h.upstream.calls.length, 0, "启动对齐不调上游（不花钱）");
    assert.equal((h.store.get("settingsSnapshot") as any).whisper.provider, "dashscope", "原快照保留");
  } finally {
    await h.teardown();
  }
});

test("启动竞态：设置接口一直读不到时到时限后显示错误、不监听端口，复查用尽后不再请求", async () => {
  const almaPort = await freePort();
  const h = await setup({
    almaPort,
    deferAlmaListen: true, // 全程不监听：连接被拒
    deps: { startupWaitMs: 200, startupRetryMs: 40, startupRecheckMs: 40, startupRecheckMax: 2 },
  });
  try {
    assert.equal(h.statusItems[0].text, "错误：读不到 Alma 设置");
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`), "读不到设置时不监听端口");
    // 等两次复查都跑完（间隔 40 毫秒），再让 API 起来：不应该还有残留的复查定时器在打它
    await sleep(250);
    await h.alma.listen();
    await sleep(300);
    assert.equal(h.alma.gets, 0, "复查次数用尽后不再请求设置接口");
    assert.ok(
      h.logs.some((line) => line.includes("启动期复查 Alma 设置")),
      "复查耗尽记了日志",
    );
  } finally {
    await h.teardown();
  }
});

test("启动竞态：后台复查读到设置后把错误状态恢复为未启用", async () => {
  const h = await setup({
    almaFailGets: 8, // 前 8 次 GET 都 503，耗尽 activate 内的等待，交给后台复查
    deps: { startupWaitMs: 200, startupRetryMs: 40, startupRecheckMs: 40, startupRecheckMax: 10 },
  });
  try {
    assert.equal(h.statusItems[0].text, "错误：读不到 Alma 设置", "activate 返回时还没读到设置");
    assert.ok(h.alma.gets >= 2, `activate 内应重试过设置接口，实际 ${h.alma.gets} 次`);
    await waitFor(() => h.statusItems[0].text === "未启用", 3000, "后台复查把状态恢复为未启用");
    assert.ok(
      h.logs.some((line) => line.includes("启动期复查读到了 Alma 设置")),
      "复查成功记了日志",
    );
    assert.equal(h.alma.puts.length, 0, "未启用不写全局设置");
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`), "未启用不监听端口");
  } finally {
    await h.teardown();
  }
});

test("启动竞态：featureEnabled=true 时后台复查读到设置后会绑定端口并对齐", async () => {
  const localPort = await freePort();
  const h = await setup({
    localPort,
    almaFailGets: 8,
    store: {
      featureEnabled: true,
      localToken: "d".repeat(64),
      settingsSnapshot: {
        whisper: originalSettings().whisper,
        openaiCompatible: null,
        capturedAt: "2026-12-27T00:00:00.000Z",
      },
    },
    deps: { startupWaitMs: 200, startupRetryMs: 40, startupRecheckMs: 40, startupRecheckMax: 10 },
  });
  try {
    assert.equal(h.statusItems[0].text, "错误：读不到 Alma 设置");
    await assert.rejects(() => fetch(`${h.localBaseUrl}/healthz`), "读到设置前不监听端口");
    await waitFor(() => h.statusItems[0].text === "术语库增强", 3000, "后台复查完成启动对齐");
    const health: any = await fetch(`${h.localBaseUrl}/healthz`).then((response) => response.json());
    assert.equal(health.ok, true);
    assert.equal(health.featureEnabled, true);
    assert.equal(h.alma.settings.whisper.provider, "openai-compatible");
    assert.equal(h.alma.settings.speechProviders["openai-compatible"].baseUrl, h.localBaseUrl);
    assert.equal(h.alma.settings.speechProviders["openai-compatible"].apiKey, "d".repeat(64));
    assert.equal(h.upstream.calls.length, 0, "启动对齐不调上游（不花钱）");
    // 复查成功后本地服务能真的转写（桩上游返回 200）
    const result = await h.transcribe();
    assert.equal(result.status, 200);
  } finally {
    await h.teardown();
  }
});

test("启动竞态：dispose 之后后台复查不再进行", async () => {
  const h = await setup({
    almaFailGets: -1, // 一直失败
    deps: { startupWaitMs: 150, startupRetryMs: 30, startupRecheckMs: 40, startupRecheckMax: 50 },
  });
  try {
    assert.equal(h.statusItems[0].text, "错误：读不到 Alma 设置");
    const before = h.alma.gets;
    await sleep(150);
    assert.ok(h.alma.gets > before, "dispose 之前复查确实在进行");
    await h.dispose();
    await sleep(60); // 让可能已在途的那一次请求落地
    const afterDispose = h.alma.gets;
    await sleep(250);
    assert.equal(h.alma.gets, afterDispose, "dispose 之后不再复查");
    assert.equal(h.statusItems[0].disposed, true);
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------------------
// v2：易听成写法字段、候选词提取与面板候选区（AC12–AC17）
// ---------------------------------------------------------------------------

function candidateEntry(overrides: Record<string, unknown> = {}) {
  return {
    name: "核信接口",
    note: "内部接口名",
    heard: ["和信接口"],
    count: 1,
    firstSeen: "2026-12-27T07:30:00.000Z",
    lastSeen: "2026-12-27T07:30:00.000Z",
    ...overrides,
  };
}

test("编排：面板编辑 heard 与 note，非法项与跨词条冲突整次拒绝（AC12）", async () => {
  const h = await setup();
  try {
    const panel = h.panels[0];
    await panel.emit({ type: "ready" });
    const initial = panel.posted.find((item: any) => item.type === "state");
    assert.deepEqual(initial.settings, { suggestEnabled: true, heardFixEnabled: true }, "两个开关默认开");
    assert.equal(initial.candidates.total, 0);
    assert.deepEqual(initial.candidates.entries, []);

    await panel.emit({ type: "add", term: "核信接口", heard: ["和信接口", "何信接口"], weight: 4 });
    let entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.deepEqual(entries[0].heard, ["和信接口", "何信接口"]);

    // 面板把 heard 改成一项后文件里变成一项
    await panel.emit({ type: "update", term: "核信接口", heard: ["和信接口"] });
    entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.deepEqual(entries[0].heard, ["和信接口"]);

    // 超过 8 项整次被拒绝，文件不变
    const nine = Array.from({ length: 9 }, (_, index) => `错写${index}`);
    await panel.emit({ type: "update", term: "核信接口", heard: nine });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.ok === false && item.text.includes("8")));
    // 某一项没通过校验同样整次拒绝
    await panel.emit({ type: "update", term: "核信接口", heard: ["超长超长超长超长超长超长超长超长的写法"] });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.ok === false && item.text.includes("易听成写法")));
    await panel.emit({ type: "update", term: "核信接口", heard: "不是数组" });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.ok === false && item.text.includes("字符串数组")));
    entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.deepEqual(entries[0].heard, ["和信接口"], "被拒绝的提交不写盘");

    // 写法与别的词条术语相同：整次拒绝
    await panel.emit({ type: "add", term: "Alma" });
    await panel.emit({ type: "update", term: "核信接口", heard: ["Alma"] });
    assert.ok(
      panel.posted.some(
        (item: any) => item.type === "feedback" && item.ok === false && item.text.includes("与词条「Alma」的术语相同"),
      ),
    );
    // 写法被两个术语同时声明：整次拒绝
    await panel.emit({ type: "add", term: "河信接口", heard: ["和信接口"] });
    assert.ok(
      panel.posted.some((item: any) => item.type === "feedback" && item.ok === false && item.text.includes("已被词条")),
    );

    // 说明通过 update 写入并出现在面板状态里
    await panel.emit({ type: "update", term: "核信接口", note: "内部接口名" });
    entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.equal(entries[0].note, "内部接口名");
    const state = panel.posted.filter((item: any) => item.type === "state").pop();
    const row = state.glossary.entries.find((item: any) => item.term === "核信接口");
    assert.deepEqual(row.heard, ["和信接口"]);
    assert.equal(row.note, "内部接口名");
    assert.deepEqual(
      state.glossary.entries.find((item: any) => item.term === "Alma").heard,
      [],
      "没有 heard 的词条在面板状态里是空数组，面板不显示这一行",
    );
  } finally {
    await h.teardown();
  }
});

test("编排：转写后异步提取候选，写候选文件、写一行 suggest 日志；出现 3 次才进面板候选区（AC14/AC17）", async () => {
  const h = await setup();
  try {
    await h.enable();
    h.upstream.text = "帮我核对一下核信接口和洛柯的配置";
    h.upstream.suggestText = JSON.stringify([
      { name: "核信接口", note: "内部接口名", heard: [] },
      { name: "洛柯", note: "", heard: [] },
    ]);
    const response = await h.transcribe();
    assert.equal(response.status, 200);
    const log = await h.waitForSuggestLog();
    assert.equal(log.event, "suggest");
    assert.equal(log.model, SUGGEST_MODEL);
    assert.equal(log.candidates, 2);
    assert.equal(log.merged, 2);
    assert.equal(log.errorCode, null);
    assert.equal(log.upstream, "stub");
    assert.equal(typeof log.inputTokens, "number");
    assert.equal(log.outputTokens, 30);
    assert.ok(!JSON.stringify(log).includes("核信接口"), "日志不记候选与转写文本");
    assert.ok(!JSON.stringify(log).includes("洛柯"));
    assert.equal(h.statusItems[0].text, "术语库增强", "候选提取不改状态栏");

    // 上行的请求体：文本模型、result_format、转写文本与启用术语
    const call = h.upstream.suggestCalls[0];
    assert.ok(call.path.includes("text-generation"));
    assert.equal(call.body.model, SUGGEST_MODEL);
    assert.equal(call.body.parameters.result_format, "message");
    assert.ok(String(call.body.input.messages[1].content).includes("核信接口"));

    // 候选文件只存六个字段，不存转写原文
    const raw = JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8"));
    assert.equal(raw.version, 1);
    assert.deepEqual(
      raw.entries.map((item: any) => item.name),
      ["核信接口", "洛柯"],
    );
    assert.deepEqual(Object.keys(raw.entries[0]).sort(), ["count", "firstSeen", "heard", "lastSeen", "name", "note"]);
    assert.equal(raw.entries[0].count, 1);

    // 出现 1 次：候选留在文件里，但面板不显示（门槛 3），待达标条数告诉面板
    const panel = h.panels[0];
    await panel.emit({ type: "ready" });
    let state = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(state.candidates.total, 2);
    assert.equal(state.candidates.shown, 0);
    assert.equal(state.candidates.pending, 2, "没到门槛的候选留在文件里，面板写待达标条数");
    assert.equal(state.candidates.minCount, 3);
    assert.deepEqual(state.candidates.entries, []);
    assert.ok(String(panel.html).includes("次以上"), "面板卡片写明门槛");
    assert.ok(String(panel.html).includes("minCount"), "门槛文案由 minCount 拼出");
    assert.ok(String(panel.html).includes("候选词只推荐不自动写入"), "卡片静态节点保留不含量化信息的半句");
    assert.ok(!String(panel.html).includes("出现 3 次以上"), "门槛文案只有一处来源，静态节点不再写死次数（Nit 6）");

    // 第 2 次提取：次数变 2，面板仍不显示
    await h.transcribe();
    const second = await h.waitForSuggestLog(2);
    assert.equal(second.candidates, 2);
    assert.equal(JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8")).entries[0].count, 2);
    await panel.emit({ type: "ready" });
    state = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(state.candidates.shown, 0);
    assert.equal(state.candidates.pending, 2);

    // 第 3 次提取：count 到 3，面板「候选词条」区才出现它：名字、说明、出现 3 次
    await h.transcribe();
    await h.waitForSuggestLog(3);
    await panel.emit({ type: "ready" });
    state = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(state.candidates.total, 2);
    assert.equal(state.candidates.shown, 2);
    assert.equal(state.candidates.pending, 0);
    const first = state.candidates.entries[0];
    assert.equal(first.name, "核信接口");
    assert.equal(first.note, "内部接口名");
    assert.deepEqual(first.heard, []);
    assert.equal(first.count, 3);
    assert.ok(!Number.isNaN(Date.parse(first.lastSeen)), "带最近出现时间");
  } finally {
    await h.teardown();
  }
});

test("编排：词库术语的错写立即进面板候选区并带 heard，不受 3 次门槛限制（AC14/AC17）", async () => {
  const h = await setup();
  try {
    await h.enable();
    fs.writeFileSync(
      h.glossaryFile,
      JSON.stringify({ version: 1, entries: [{ term: "核信接口", weight: 4, superHot: false, enabled: true }] }),
      "utf-8",
    );
    h.upstream.text = "把和信接口的配置核对一下";
    h.upstream.suggestText = JSON.stringify([
      { name: "核信接口", note: "内部接口名", heard: ["和信接口"] },
      { name: "没在文本里的词", note: "", heard: [] },
    ]);
    await h.transcribe();
    const log = await h.waitForSuggestLog();
    assert.equal(log.candidates, 1, "name 不在文本里且不是词库术语的候选整条丢弃");
    const saved = JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8")).entries;
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0].heard, ["和信接口"], "词库术语的错写保留 heard");

    const panel = h.panels[0];
    await panel.emit({ type: "ready" });
    const state = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(state.candidates.shown, 1);
    assert.equal(state.candidates.pending, 0);
    assert.equal(state.candidates.entries[0].name, "核信接口");
    assert.deepEqual(state.candidates.entries[0].heard, ["和信接口"]);
    assert.equal(state.candidates.entries[0].count, 1, "count 才 1 次，靠 heard 直通门槛");
  } finally {
    await h.teardown();
  }
});

test("编排：候选加入词库带上 heard 与 note，加入后从候选移除，下次转写 vocabulary 含该术语（AC14）", async () => {
  const h = await setup();
  try {
    writeCandidatesAtomic(
      [candidateEntry({ count: 2 }), candidateEntry({ name: "Alma", note: "", heard: [], count: 1 })],
      h.candidatesFile,
    );
    const panel = h.panels[0];
    await panel.emit({ type: "candidateAdd", names: ["核信接口"] });

    const entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.deepEqual(entries, [
      { term: "核信接口", weight: 4, superHot: false, enabled: true, heard: ["和信接口"], note: "内部接口名" },
    ]);
    const feedback = panel.posted.filter((item: any) => item.type === "feedback").pop();
    assert.equal(feedback.ok, true);
    assert.ok(feedback.text.includes("已加入 1 条词条"));
    assert.deepEqual(
      JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8")).entries.map((item: any) => item.name),
      ["Alma"],
      "加入后该候选从候选文件移除",
    );

    // 下一次转写请求的 vocabulary 含该术语
    await h.enable();
    await h.transcribe();
    const primary = h.upstream.calls.filter((call: any) => call.model === MODEL_PRIMARY).pop();
    assert.deepEqual(primary.body.parameters.vocabulary, { 核信接口: 4 });

    // 已有同名术语再次加入：只补 heard 与空 note，不动权重与开关
    writeCandidatesAtomic([candidateEntry({ heard: ["和信接口", "何信接口"] })], h.candidatesFile);
    await panel.emit({ type: "candidateAdd", names: ["核信接口"] });
    const merged = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries[0];
    assert.deepEqual(merged.heard, ["和信接口", "何信接口"]);
    assert.equal(merged.weight, 4);
  } finally {
    await h.teardown();
  }
});

test("编排：候选的写法与任一词条术语相同时整次拒绝，词库与候选都不动", async () => {
  const h = await setup();
  try {
    fs.writeFileSync(
      h.glossaryFile,
      JSON.stringify({ version: 1, entries: [{ term: "Alma", weight: 4, superHot: false, enabled: true }] }),
      "utf-8",
    );
    writeCandidatesAtomic([candidateEntry({ heard: ["Alma"] })], h.candidatesFile);
    const panel = h.panels[0];
    await panel.emit({ type: "candidateAdd", names: ["核信接口"] });

    const feedback = panel.posted.filter((item: any) => item.type === "feedback").pop();
    assert.equal(feedback.ok, false);
    assert.ok(feedback.text.includes("加入失败"));
    assert.ok(feedback.text.includes("与词条「Alma」的术语相同"));
    assert.deepEqual(
      JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries.map((item: any) => item.term),
      ["Alma"],
      "拒绝后不做部分写入",
    );
    assert.equal(JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8")).entries.length, 1);

    await panel.emit({ type: "candidateAdd", names: [] });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("请先勾选")));
    await panel.emit({ type: "candidateAdd", names: ["不存在的候选"] });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("已不在候选列表")));
  } finally {
    await h.teardown();
  }
});

test("编排：忽略候选后它从候选区消失、写进忽略名单，之后的提取也不再推荐（AC14/AC17）", async () => {
  const h = await setup();
  try {
    writeCandidatesAtomic(
      [candidateEntry(), candidateEntry({ name: "Alma", note: "", heard: [] })],
      h.candidatesFile,
    );
    const panel = h.panels[0];
    await panel.emit({ type: "candidateDismiss", names: ["核信接口"] });
    assert.deepEqual(JSON.parse(fs.readFileSync(h.dismissedFile, "utf-8")), { version: 1, names: ["核信接口"] });
    assert.deepEqual(
      JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8")).entries.map((item: any) => item.name),
      ["Alma"],
    );
    const feedback = panel.posted.filter((item: any) => item.type === "feedback").pop();
    assert.equal(feedback.ok, true);

    // 之后的提取即使模型又提了这个名字，也不会再进候选文件
    await h.enable();
    h.upstream.suggestText = JSON.stringify([{ name: "核信接口", note: "", heard: ["和信接口"] }]);
    await h.transcribe();
    const log = await h.waitForSuggestLog();
    assert.equal(log.candidates, 0, "已忽略的名字被校验丢弃");
    assert.equal(log.errorCode, "empty");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8")).entries.map((item: any) => item.name),
      ["Alma"],
    );

    await panel.emit({ type: "candidateDismiss", names: [] });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("请先勾选")));
  } finally {
    await h.teardown();
  }
});

test("编排：候选提取失败（500 / 非法 JSON / 超时）不影响转写返回与状态栏，只多一行 event=suggest（AC16）", async () => {
  const h = await setup({ deps: { suggestTimeoutMs: 250 } });
  try {
    await h.enable();
    // 1. HTTP 500
    h.upstream.suggestStatus = 500;
    let response = await h.transcribe();
    assert.equal(response.status, 200);
    let log = await h.waitForSuggestLog(1);
    assert.equal(log.errorCode, "500");
    assert.equal(log.candidates, 0);
    assert.equal(log.merged, 0);
    assert.equal(h.statusItems[0].text, "术语库增强");
    assert.equal(h.notifications.filter((item) => item.type !== "success").length, 0, "失败不弹通知");

    // 2. 非法 JSON
    h.upstream.suggestStatus = 200;
    h.upstream.suggestText = "好的，这里是结果：{ 不是 JSON";
    response = await h.transcribe();
    assert.equal(response.status, 200);
    log = await h.waitForSuggestLog(2);
    assert.equal(log.errorCode, "bad_json");
    assert.equal(fs.existsSync(h.candidatesFile), false, "解析失败不写候选文件");

    // 3. 超时：响应照样 200
    h.upstream.suggestHang = true;
    const started = Date.now();
    response = await h.transcribe();
    assert.equal(response.status, 200);
    assert.ok(Date.now() - started < 2000, "转写不等候选提取");
    log = await h.waitForSuggestLog(3, 4000);
    assert.equal(log.errorCode, "timeout");
    assert.equal(h.statusItems[0].text, "术语库增强");
  } finally {
    await h.teardown();
  }
});

test("编排：关掉「转写后自动推荐候选词」后不再发文本给模型，开关持久化在插件私有设置（AC16）", async () => {
  const h = await setup();
  try {
    await h.enable();
    const panel = h.panels[0];
    await panel.emit({ type: "setSuggestEnabled", enabled: false });
    assert.equal(h.store.get("suggestEnabled"), false);
    assert.ok(
      panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("已关闭转写后自动推荐候选词")),
    );

    h.upstream.text = "帮我核对一下核信接口";
    h.upstream.suggestText = JSON.stringify([{ name: "核信接口", heard: [] }]);
    const response = await h.transcribe();
    assert.equal(response.status, 200);
    await sleep(120);
    assert.equal(h.upstream.suggestCalls.length, 0, "关掉后桩收不到文本生成请求");
    assert.equal(fs.existsSync(h.candidatesFile), false);
    assert.equal(h.suggestLogLines().length, 0, "关掉后不写 suggest 日志");

    // 开关必须是布尔值
    await panel.emit({ type: "setSuggestEnabled", enabled: "no" });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("布尔")));

    // 重新打开后恢复提取
    await panel.emit({ type: "setSuggestEnabled", enabled: true });
    assert.equal(h.store.get("suggestEnabled"), true);
    await h.transcribe();
    const log = await h.waitForSuggestLog(1);
    assert.equal(log.candidates, 1);
  } finally {
    await h.teardown();
  }
});

test("编排：易听成写法纠正开关持久化，关掉后转写文本不被替换（AC13）", async () => {
  const h = await setup();
  try {
    await h.enable();
    fs.writeFileSync(
      h.glossaryFile,
      JSON.stringify({
        version: 1,
        entries: [{ term: "核信接口", weight: 4, superHot: false, enabled: true, heard: ["和信接口"] }],
      }),
      "utf-8",
    );
    h.upstream.text = "把和信接口的配置核对一下";
    h.upstream.suggestText = "[]";

    let response = await h.transcribe();
    assert.equal(response.json.text, "把核信接口的配置核对一下", "默认开：替换生效");

    const panel = h.panels[0];
    await panel.emit({ type: "setHeardFixEnabled", enabled: false });
    assert.equal(h.store.get("heardFixEnabled"), false);
    response = await h.transcribe();
    assert.equal(response.json.text, "把和信接口的配置核对一下", "关掉后文本原样返回");
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("已关闭用易听成写法纠正")));
  } finally {
    await h.teardown();
  }
});

test("编排：候选隐私——候选文件、日志与 logger 里没有转写原文特征词与密钥（AC15）", async () => {
  const h = await setup();
  try {
    await h.enable();
    // 候选名必须在文本里出现（v2.1 校验规则），所以文本里同时放特征词与候选名。
    h.upstream.text = "帮我核对一下核信接口，机密原文特征词甲乙丙";
    h.upstream.suggestText = JSON.stringify([{ name: "核信接口", note: "内部接口名", heard: [] }]);
    await h.transcribe();
    await h.waitForSuggestLog();

    const candidatesRaw = fs.readFileSync(h.candidatesFile, "utf-8");
    const logRaw = fs.readFileSync(h.logFile, "utf-8");
    const loggerText = h.logs.join("\n");
    for (const raw of [candidatesRaw, logRaw, loggerText]) {
      assert.ok(!raw.includes("机密原文特征词"), "转写原文不落盘、不进日志");
      assert.ok(!raw.includes(TEST_DASH_KEY), "密钥不进候选文件与日志");
    }
    assert.ok(!candidatesRaw.includes('"text"'), "候选文件没有整句原文字段");
    // 候选自身的字段是允许落盘的（词库里没有的词不带 heard，见 v2.1）
    assert.ok(candidatesRaw.includes("核信接口"));
    assert.ok(candidatesRaw.includes("内部接口名"));
    assert.deepEqual(JSON.parse(candidatesRaw).entries[0].heard, []);
  } finally {
    await h.teardown();
  }
});

test("编排：dispose 中止在途的候选提取，不被 8 秒超时拖住", async () => {
  const h = await setup({ deps: { suggestTimeoutMs: 8000 } });
  try {
    await h.enable();
    h.upstream.suggestHang = true;
    await h.transcribe();
    await waitFor(() => h.upstream.suggestCalls.length === 1, 2000, "候选提取请求");
    const started = Date.now();
    await h.dispose();
    assert.ok(Date.now() - started < 2000, "dispose 不等候选提取超时");
    await waitFor(() => h.upstream.suggestAborted >= 1, 2000, "在途提取被中止");
    await sleep(80);
    assert.equal(h.suggestLogLines().length, 0, "被 dispose 中止的提取不再补写 suggest 日志（Nit 5）");
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------------------
// v2 审查 Minor / Nit（round 1）：开关持久化失败、说明截断、候选共享写法等
// ---------------------------------------------------------------------------

test("编排：面板写入的说明同样截断到 60 个字符（Minor 1）", async () => {
  const h = await setup();
  try {
    const panel = h.panels[0];
    await panel.emit({ type: "add", term: "核信接口" });
    await panel.emit({ type: "update", term: "核信接口", note: "说".repeat(80) });
    const entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.equal(entries[0].note.length, 60, "面板 update{note} 与候选写入、读盘同一口径");
    const state = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(state.glossary.entries[0].note, "说".repeat(60));

    // 说明不是字符串时如实拒绝
    await panel.emit({ type: "update", term: "核信接口", note: 42 });
    assert.ok(panel.posted.some((item: any) => item.type === "feedback" && item.text.includes("说明必须是字符串")));
  } finally {
    await h.teardown();
  }
});

test("编排：两个开关持久化失败时回滚内存值并如实反馈，不回「已开启/已关闭」（Minor 2）", async () => {
  const h = await setup();
  try {
    const panel = h.panels[0];
    const original = h.context.settings.update;
    h.context.settings.update = async () => {
      throw new Error("settings store unavailable");
    };
    try {
      await panel.emit({ type: "setSuggestEnabled", enabled: false });
      let feedback = panel.posted.filter((item: any) => item.type === "feedback").pop();
      assert.equal(feedback.ok, false);
      assert.equal(feedback.text, "开关没能保存，请重试");
      assert.equal(h.store.has("suggestEnabled"), false, "没写进私有设置");
      let state = panel.posted.filter((item: any) => item.type === "state").pop();
      assert.deepEqual(state.settings, { suggestEnabled: true, heardFixEnabled: true }, "内存里的开关回到原值");

      await panel.emit({ type: "setHeardFixEnabled", enabled: false });
      feedback = panel.posted.filter((item: any) => item.type === "feedback").pop();
      assert.equal(feedback.ok, false);
      assert.equal(feedback.text, "开关没能保存，请重试");
      state = panel.posted.filter((item: any) => item.type === "state").pop();
      assert.equal(state.settings.heardFixEnabled, true, "内存里的开关回到原值");
    } finally {
      h.context.settings.update = original;
    }

    // 存储恢复后开关又能正常切换
    await panel.emit({ type: "setSuggestEnabled", enabled: false });
    assert.equal(h.store.get("suggestEnabled"), false);
    const saved = panel.posted.filter((item: any) => item.type === "feedback").pop();
    assert.equal(saved.ok, true);
    assert.ok(saved.text.includes("已关闭转写后自动推荐候选词"));
  } finally {
    await h.teardown();
  }
});

test("编排：同一批两个候选共享同一个写法时只有先出现的留 heard，加入所选不再整批被拒（Nit 1）", async () => {
  const h = await setup();
  try {
    await h.enable();
    // 只有词库术语的错写才带 heard（v2.1），所以两条候选都已在词库里，各带一个新写法。
    fs.writeFileSync(
      h.glossaryFile,
      JSON.stringify({
        version: 1,
        entries: [
          { term: "核信接口", weight: 4, superHot: false, enabled: true },
          { term: "河信接口", weight: 4, superHot: false, enabled: true },
        ],
      }),
      "utf-8",
    );
    h.upstream.text = "核对一下核信接口和河信接口，之前叫和信接口和河新接口";
    h.upstream.suggestText = JSON.stringify([
      { name: "核信接口", note: "内部接口名", heard: ["和信接口"] },
      { name: "河信接口", note: "", heard: ["和信接口", "河新接口"] },
    ]);
    await h.transcribe();
    await h.waitForSuggestLog();

    const saved = JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8")).entries;
    assert.deepEqual(
      saved.map((item: any) => item.name),
      ["核信接口", "河信接口"],
    );
    assert.deepEqual(saved[0].heard, ["和信接口"]);
    assert.deepEqual(saved[1].heard, ["河新接口"], "重复写法在提取校验阶段就丢掉，留到加入时会被整批拒掉");

    // 两条一起加入：成功，共享写法不会把整批拒掉
    const panel = h.panels[0];
    await panel.emit({ type: "candidateAdd", names: ["核信接口", "河信接口"] });
    const feedback = panel.posted.filter((item: any) => item.type === "feedback").pop();
    assert.equal(feedback.ok, true);
    const entries = JSON.parse(fs.readFileSync(h.glossaryFile, "utf-8")).entries;
    assert.deepEqual(
      entries.map((item: any) => item.term),
      ["核信接口", "河信接口"],
    );
    assert.deepEqual(entries[0].heard, ["和信接口"]);
    assert.deepEqual(entries[1].heard, ["河新接口"]);
  } finally {
    await h.teardown();
  }
});

test("编排：候选文件超量时 shown 与 entries 一起按 CANDIDATES_MAX 封顶（Nit 1）", async () => {
  const h = await setup();
  try {
    const many = Array.from({ length: CANDIDATES_MAX + 5 }, (_, index) =>
      candidateEntry({ name: `候选${index}`, heard: [], count: 3 }),
    );
    writeCandidatesAtomic(many, h.candidatesFile);

    const panel = h.panels[0];
    await panel.emit({ type: "ready" });
    const state = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(state.candidates.total, CANDIDATES_MAX + 5);
    assert.equal(state.candidates.shown, CANDIDATES_MAX, "shown 跟着封顶后的条数走");
    assert.equal(state.candidates.entries.length, CANDIDATES_MAX);
    assert.equal(state.candidates.pending, 0);
  } finally {
    await h.teardown();
  }
});

test("编排：候选没有带来新内容时如实说词库未改动（Nit 3）", async () => {
  const h = await setup();
  try {
    fs.writeFileSync(
      h.glossaryFile,
      JSON.stringify({
        version: 1,
        entries: [{ term: "核信接口", weight: 4, superHot: false, enabled: true, heard: ["和信接口"], note: "内部接口名" }],
      }),
      "utf-8",
    );
    const glossaryBefore = fs.readFileSync(h.glossaryFile, "utf-8");
    writeCandidatesAtomic([candidateEntry()], h.candidatesFile);

    const panel = h.panels[0];
    await panel.emit({ type: "candidateAdd", names: ["核信接口"] });
    const feedback = panel.posted.filter((item: any) => item.type === "feedback").pop();
    assert.equal(feedback.ok, true);
    assert.ok(feedback.text.includes("词库未改动"));
    assert.equal(fs.readFileSync(h.glossaryFile, "utf-8"), glossaryBefore, "没有变化时不写盘");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8")).entries.map((item: any) => item.name),
      [],
      "候选仍从候选区移除（内容已在词库里）",
    );
  } finally {
    await h.teardown();
  }
});

test("编排：面板状态带候选文件损坏原因，面板据此提示（Nit 6）", async () => {
  const h = await setup();
  try {
    fs.writeFileSync(h.candidatesFile, "{ broken", "utf-8");
    const panel = h.panels[0];
    await panel.emit({ type: "ready" });
    const state = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(state.candidates.corrupt, true);
    assert.equal(state.candidates.reason, "JSON 解析失败");
    assert.deepEqual(state.candidates.entries, []);
    // 面板模板里有对应横幅元素
    assert.ok(String(panel.html).includes('id="cand-banner"'), "面板有候选文件损坏横幅");

    // 没有损坏时候选状态是干净的
    writeCandidatesAtomic([candidateEntry()], h.candidatesFile);
    await panel.emit({ type: "refresh" });
    const clean = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.equal(clean.candidates.corrupt, false);
    assert.equal(clean.candidates.reason, null);
  } finally {
    await h.teardown();
  }
});

test("编排：文本模型返回数组形态 content 时同样能提取候选（兼容形态）", async () => {
  const h = await setup();
  try {
    await h.enable();
    h.upstream.text = "帮我核对一下核信接口";
    h.upstream.suggestContentArray = true;
    h.upstream.suggestText = JSON.stringify([{ name: "核信接口", note: "内部接口名", heard: [] }]);
    const response = await h.transcribe();
    assert.equal(response.status, 200);
    const log = await h.waitForSuggestLog();
    assert.equal(log.candidates, 1);
    assert.equal(log.errorCode, null);
    const saved = JSON.parse(fs.readFileSync(h.candidatesFile, "utf-8")).entries;
    assert.deepEqual(
      saved.map((item: any) => item.name),
      ["核信接口"],
    );
  } finally {
    await h.teardown();
  }
});

test("编排：两个开关的读盘口径——只有明确 false（含字符串 \"false\"）才关（Nit 8）", async () => {
  const h = await setup({ store: { suggestEnabled: "false", heardFixEnabled: "true" } });
  try {
    const panel = h.panels[0];
    await panel.emit({ type: "ready" });
    const state = panel.posted.filter((item: any) => item.type === "state").pop();
    assert.deepEqual(state.settings, { suggestEnabled: false, heardFixEnabled: true });
    assert.equal(toSwitchValue("false"), false);
    assert.equal(toSwitchValue(false), false);
    assert.equal(toSwitchValue("true"), true);
    assert.equal(toSwitchValue(undefined), true);
    assert.equal(toSwitchValue("乱写的"), true, "意外值按默认开处理");
  } finally {
    await h.teardown();
  }
});
