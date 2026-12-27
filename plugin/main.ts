// 生命周期编排：activate/dispose、面板、命令、状态栏、启用与停用流程。
// 不直接构造上游请求（在 upstream.ts），不解析 multipart（在 server.ts），
// 不改写全局设置以外的状态（设置在 settings-bridge.ts）。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  DATA_DIR,
  DEFAULT_WEIGHT,
  ENABLE_CHECK_WAV_MS,
  LOCAL_BASE_URL,
  LOG_FILE,
  MAX_HOTWORDS,
  MAX_SUPER_HOTWORDS,
  PANEL_ID,
  PANEL_MAX_ENTRIES,
  PLUGIN_ID,
  SETTING_FEATURE_ENABLED,
  SETTING_LOCAL_TOKEN,
  SETTING_SNAPSHOT,
  STATUS_BAR_ID,
  STATUS_TEXT_GLOSSARY_CORRUPT,
  STATUS_TEXT_NO_KEY,
  STATUS_TEXT_PORT_BUSY,
  STATUS_TEXT_SETTINGS_UNREADABLE,
  UPSTREAM_TIMEOUT_MS,
  WEIGHT_MAX,
  WEIGHT_MIN,
} from "./constants.ts";
import {
  addEntry,
  buildVocabulary,
  deleteEntry,
  exportGlossary,
  mergeImported,
  mutateGlossary,
  parseImportText,
  patchEntry,
  readGlossary,
  termKey,
  validateTerm,
  validateWeight,
} from "./glossary.ts";
import type { GlossaryEntry, Patch } from "./glossary.ts";
import { createTranscriptionServer } from "./server.ts";
import {
  captureSnapshot,
  buildEnablePatch,
  buildRestorePatch,
  isLocalPointer,
  readAlmaSettings,
  readApiKey,
  verifyEnableSettings,
  writeAlmaSettings,
} from "./settings-bridge.ts";
import type { SettingsSnapshot } from "./settings-bridge.ts";
import { StatusState, appendLogLine, redactSummary } from "./state.ts";
import {
  buildPrimaryBody,
  buildSilentWav,
  callUpstream,
  describeError,
  resolveUpstreamEndpoint,
} from "./upstream.ts";
import type { UpstreamEndpoint } from "./upstream.ts";

type NotificationType = "info" | "success" | "warning" | "error";

type PluginRuntime = { dispose: () => Promise<void> };

// 进程内只激活一次；重复调用返回同一个句柄。
let active: PluginRuntime | null = null;

export async function activate(context: any): Promise<{ dispose: () => Promise<void> }> {
  if (active) {
    const existing = active;
    return {
      dispose: async () => {
        await existing.dispose();
      },
    };
  }
  let runtime: PluginRuntime;
  try {
    runtime = await boot(context);
  } catch (error) {
    try {
      context?.logger?.error?.(`voice-glossary 激活失败：${redactSummary(describeError(error))}`);
    } catch {
      /* ignore */
    }
    runtime = { dispose: async () => undefined };
  }
  active = runtime;
  return {
    dispose: async () => {
      try {
        await runtime.dispose();
      } finally {
        if (active === runtime) active = null;
      }
    },
  };
}

async function boot(context: any): Promise<PluginRuntime> {
  const logger = context?.logger ?? console;
  const state = new StatusState();

  let featureEnabled = false;
  let snapshot: SettingsSnapshot | null = null;
  let localToken = "";
  let apiKey: string | null = null;
  let disposed = false;
  let enabling = false;
  let envWarned = false;

  let statusItem: any = null;
  let panel: any = null;
  let panelSub: any = null;
  const commandDisposables: any[] = [];

  const safeLog = (level: "info" | "warn" | "error", message: string) => {
    try {
      const fn = typeof logger[level] === "function" ? logger[level] : logger.info;
      fn.call(logger, `[voice-glossary] ${redactSummary(message)}`);
    } catch {
      /* 日志失败不影响主流程 */
    }
  };

  const notify = (message: string, type: NotificationType = "info") => {
    try {
      context?.ui?.showNotification?.(redactSummary(message, 300), { type });
    } catch {
      /* 通知失败不影响主流程 */
    }
  };

  const refreshStatus = () => {
    if (!statusItem) return;
    try {
      statusItem.text = state.text;
      statusItem.tooltip = state.tooltip;
    } catch {
      /* 状态栏刷新失败不影响主流程 */
    }
  };

  const resolveUpstream = (): UpstreamEndpoint => {
    const endpoint = resolveUpstreamEndpoint(process.env);
    if (endpoint.ignoredReason && !envWarned) {
      envWarned = true;
      safeLog("warn", endpoint.ignoredReason);
    }
    state.upstreamLabel = endpoint.label;
    return endpoint;
  };

  const server = createTranscriptionServer({
    state,
    runtime: () => {
      const endpoint = resolveUpstream();
      return { localToken, apiKey, upstreamUrl: endpoint.url, upstreamLabel: endpoint.label };
    },
    onStateChange: refreshStatus,
    log: (message) => safeLog("warn", message),
  });

  // -------------------------------------------------------------------------
  // 插件私有设置的读写（featureEnabled、快照、本地 token）
  // -------------------------------------------------------------------------

  const readPrivate = async (key: string, fallback: unknown): Promise<unknown> => {
    try {
      const value = await Promise.resolve(context?.settings?.get?.(key, fallback));
      return value === undefined ? fallback : value;
    } catch (error) {
      safeLog("warn", `读取插件设置 ${key} 失败：${describeError(error)}`);
      return fallback;
    }
  };

  const writePrivate = async (key: string, value: unknown): Promise<boolean> => {
    try {
      await context?.settings?.update?.(key, value);
      return true;
    } catch (error) {
      safeLog("warn", `写入插件设置 ${key} 失败：${describeError(error)}`);
      return false;
    }
  };

  const persistFeatureEnabled = async (value: boolean): Promise<void> => {
    featureEnabled = value;
    await writePrivate(SETTING_FEATURE_ENABLED, value);
  };

  const persistSnapshot = async (value: SettingsSnapshot | null): Promise<void> => {
    snapshot = value;
    await writePrivate(SETTING_SNAPSHOT, value);
  };

  const persistToken = async (value: string): Promise<void> => {
    localToken = value;
    await writePrivate(SETTING_LOCAL_TOKEN, value);
  };

  // -------------------------------------------------------------------------
  // 全局设置的恢复
  // -------------------------------------------------------------------------

  const restoreFromSnapshot = async (): Promise<{ ok: boolean; error?: string }> => {
    const patch = buildRestorePatch(snapshot);
    if (!patch) return { ok: false, error: "缺少设置快照" };
    const result = await writeAlmaSettings(patch);
    if (!result.ok) {
      safeLog("warn", `恢复 Alma 设置失败：${result.error}`);
      return { ok: false, error: result.error };
    }
    return { ok: true };
  };

  // -------------------------------------------------------------------------
  // 上游连通校验（启用前置检查，只调一次主链路，1 秒静音 WAV）
  // -------------------------------------------------------------------------

  const checkUpstream = async (endpoint: UpstreamEndpoint, key: string): Promise<{ ok: boolean; reason: string }> => {
    const wav = buildSilentWav(ENABLE_CHECK_WAV_MS, 16000, 1);
    const body = buildPrimaryBody({
      audioBase64: Buffer.from(wav).toString("base64"),
      mime: "audio/wav",
      format: "wav",
      sampleRate: 16000,
      language: null,
      vocabulary: null,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try {
        controller.abort("timeout");
      } catch {
        /* ignore */
      }
    }, UPSTREAM_TIMEOUT_MS);
    const started = Date.now();
    try {
      const result = await callUpstream({ url: endpoint.url, apiKey: key, body, signal: controller.signal });
      const elapsedMs = Date.now() - started;
      const errorCode = result.ok ? null : result.kind === "http" ? result.status : result.kind;
      appendLogLine(
        {
          ts: new Date().toISOString(),
          event: "enableCheck",
          upstreamMs: elapsedMs,
          upstream: endpoint.label,
          errorCode,
          errorSummary: result.ok ? null : redactSummary(result.summary),
        },
        LOG_FILE,
      );
      if (result.ok) return { ok: true, reason: "" };
      if (result.kind === "http") {
        if (result.status === 401 || result.status === 403) {
          return { ok: false, reason: `百炼密钥无效（HTTP ${result.status}）` };
        }
        if (result.status >= 500) return { ok: false, reason: `上游不可用（HTTP ${result.status}）` };
        // 其他 4xx 视为连通通过：密钥被接受，只是这次请求本身不合规
        return { ok: true, reason: "" };
      }
      if (result.kind === "aborted" && controller.signal.aborted) return { ok: false, reason: "上游超时" };
      return { ok: false, reason: "上游不可达" };
    } catch (error) {
      appendLogLine(
        {
          ts: new Date().toISOString(),
          event: "enableCheck",
          upstreamMs: Date.now() - started,
          upstream: endpoint.label,
          errorCode: "exception",
          errorSummary: redactSummary(describeError(error)),
        },
        LOG_FILE,
      );
      return { ok: false, reason: "上游不可达" };
    } finally {
      clearTimeout(timer);
    }
  };

  const selfCheck = async (): Promise<boolean> => {
    try {
      const response = await fetch(`${LOCAL_BASE_URL}/healthz`, { signal: AbortSignal.timeout(1500) });
      if (!response.ok) return false;
      const json: any = await response.json();
      return json?.ok === true;
    } catch {
      return false;
    }
  };

  // -------------------------------------------------------------------------
  // 启用 / 停用
  // -------------------------------------------------------------------------

  const rollbackEnable = async (wasEnabled: boolean): Promise<void> => {
    const restored = await restoreFromSnapshot();
    if (restored.ok) await persistSnapshot(null);
    await server.stop();
    await persistFeatureEnabled(false);
    if (wasEnabled) safeLog("info", "启用失败，已回滚到原设置");
  };

  const runEnable = async (): Promise<Record<string, unknown>> => {
    if (disposed) return { ok: false, reason: "disposed" };
    if (enabling) return { ok: false, reason: "busy" };
    enabling = true;
    const wasEnabled = featureEnabled === true;
    const fail = (reason: string, code: string) => {
      state.onEnableFailure(reason);
      refreshStatus();
      notify(`启用失败：${reason}。语音识别保持原通道；如需手动恢复，在 Alma 语音设置里把识别通道切回 dashscope。`, "error");
      postPanelState();
      return { ok: false, reason: code };
    };
    try {
      const endpoint = resolveUpstream();

      // 1-2. 读全局设置与密钥
      const read = await readAlmaSettings();
      if (!read.ok) {
        return fail(STATUS_TEXT_SETTINGS_UNREADABLE, "settings_unreadable");
      }
      const key = readApiKey(read.settings, process.env);
      if (!key) {
        return fail(STATUS_TEXT_NO_KEY, "missing_api_key");
      }
      apiKey = key;

      // 3. 本地 token：生成或复用
      if (!localToken) {
        await persistToken(crypto.randomBytes(32).toString("hex"));
      }

      // 4. 绑定端口（失败时全局设置保持不变）
      if (!server.isListening()) {
        const started = await server.start();
        if (!started.ok) {
          const reason = started.code === "EADDRINUSE" ? STATUS_TEXT_PORT_BUSY : `端口绑定失败（${started.code}）`;
          return fail(reason, started.code);
        }
      }

      // 5. 上游连通校验（付费调用一次）
      const check = await checkUpstream(endpoint, key);
      if (!check.ok) {
        await server.stop();
        return fail(check.reason, "upstream_check_failed");
      }

      // 6. 保存快照（仅当 featureEnabled 由 false 变 true）
      if (!wasEnabled) {
        const before = await readAlmaSettings();
        if (!before.ok) {
          await server.stop();
          return fail(STATUS_TEXT_SETTINGS_UNREADABLE, "settings_unreadable");
        }
        await persistSnapshot(captureSnapshot(before.settings));
      }

      // 7. 写全局设置
      const put = await writeAlmaSettings(buildEnablePatch(localToken));
      if (!put.ok) {
        await rollbackEnable(wasEnabled);
        return fail(`写入 Alma 设置失败（${put.error}）`, "settings_write_failed");
      }

      // 8. 回读确认
      const after = await readAlmaSettings();
      if (!after.ok) {
        await rollbackEnable(wasEnabled);
        return fail(`回读 Alma 设置失败（${after.error}）`, "settings_read_failed");
      }
      const verify = verifyEnableSettings(after.settings, localToken);
      if (!verify.ok) {
        await rollbackEnable(wasEnabled);
        return fail(`设置未生效：${verify.problems.join("、")}`, "settings_verify_failed");
      }

      // 9. 持久化 + 状态栏 + 通知
      await persistFeatureEnabled(true);
      state.onEnabled();
      refreshStatus();
      notify("语音术语库增强已启用：语音输入现在按本地术语库注入热词。", "success");
      postPanelState();
      return { ok: true, featureEnabled: true, baseUrl: LOCAL_BASE_URL, upstream: endpoint.label };
    } catch (error) {
      await rollbackEnable(wasEnabled);
      return fail(`启用异常：${describeError(error)}`, "exception");
    } finally {
      enabling = false;
    }
  };

  const runDisable = async (): Promise<Record<string, unknown>> => {
    if (disposed) return { ok: false, reason: "disposed" };
    const read = await readAlmaSettings();
    // 读不到设置时无法判断是否被用户改道，按仍指向本插件处理，避免语音停在打不通的端口上。
    const shouldRestore = !read.ok || isLocalPointer(read.settings);
    let restored = false;
    let restoreError: string | null = null;
    if (shouldRestore) {
      const restore = await restoreFromSnapshot();
      restored = restore.ok;
      if (!restore.ok) restoreError = restore.error ?? "恢复失败";
    }
    await server.stop();
    await persistFeatureEnabled(false);
    if (restored || !shouldRestore) await persistSnapshot(null);
    state.onDisabled();
    refreshStatus();
    if (restoreError) {
      notify(
        `停用完成，但恢复 Alma 设置失败：${restoreError}。请在 Alma 语音设置里把识别通道切回 dashscope。`,
        "warning",
      );
    } else {
      notify("语音术语库增强已停用，识别通道已恢复。", "success");
    }
    postPanelState();
    return { ok: true, restored, settingsRestored: restored, warning: restoreError ?? null };
  };

  // -------------------------------------------------------------------------
  // 导入 / 导出
  // -------------------------------------------------------------------------

  const importError = (error: unknown): string => {
    const code = (error as { code?: string } | null)?.code;
    if (code === "glossary_corrupt") return "术语库文件损坏，文件修复前拒绝写盘";
    return describeError(error);
  };

  const runImport = async (filePath: string): Promise<Record<string, unknown>> => {
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf-8");
    } catch (error) {
      const message = `读取导入文件失败：${describeError(error)}`;
      notify(`导入失败：${redactSummary(message)}`, "error");
      postPanelState();
      return { ok: false, error: "read_failed" };
    }
    const parsed = parseImportText(text, "repair");
    if (!parsed.ok) {
      notify(`导入失败：${parsed.error}`, "error");
      postPanelState();
      return { ok: false, error: parsed.error };
    }
    try {
      let added = 0;
      let deduped = 0;
      await mutateGlossary((current: GlossaryEntry[]) => {
        const merged = mergeImported(current, parsed.entries);
        added = merged.added;
        deduped = merged.deduped;
        return merged.entries;
      });
      notify(
        `导入完成：新增 ${added} 条，去重 ${deduped} 条，跳过 ${parsed.skipped} 条，修正权重 ${parsed.repaired} 条。`,
        "success",
      );
      postPanelState();
      return { ok: true, added, deduped, skipped: parsed.skipped, repaired: parsed.repaired };
    } catch (error) {
      const message = importError(error);
      notify(`导入失败：${redactSummary(message)}`, "error");
      postPanelState();
      return { ok: false, error: message };
    }
  };

  const runExport = async (): Promise<Record<string, unknown>> => {
    const glossary = readGlossary();
    if (!glossary.ok) {
      notify("导出失败：术语库文件损坏，请先修复文件。", "error");
      return { ok: false, error: "glossary_corrupt" };
    }
    try {
      const target = exportGlossary(glossary.entries);
      notify(`已导出 ${glossary.entries.length} 条术语到 ${target}`, "success");
      return { ok: true, path: target, entries: glossary.entries.length };
    } catch (error) {
      notify(`导出失败：${redactSummary(describeError(error))}`, "error");
      return { ok: false, error: describeError(error) };
    }
  };

  // -------------------------------------------------------------------------
  // 面板
  // -------------------------------------------------------------------------

  const buildPanelState = () => {
    const glossary = readGlossary();
    if (!glossary.ok) {
      return {
        type: "state",
        featureEnabled,
        status: { kind: state.kind, text: state.text, tooltip: state.tooltip },
        upstream: state.upstreamLabel,
        glossary: { state: "corrupt", reason: glossary.reason, total: 0, entries: [] },
        limits: {
          maxEntries: PANEL_MAX_ENTRIES,
          maxHotwords: MAX_HOTWORDS,
          maxSuperHotwords: MAX_SUPER_HOTWORDS,
          weights: [WEIGHT_MIN, WEIGHT_MAX],
          defaultWeight: DEFAULT_WEIGHT,
        },
        dataDir: DATA_DIR,
        logFile: LOG_FILE,
      };
    }
    const built = buildVocabulary(glossary.entries);
    return {
      type: "state",
      featureEnabled,
      status: { kind: state.kind, text: state.text, tooltip: state.tooltip },
      upstream: state.upstreamLabel,
      glossary: {
        state: "ok",
        exists: glossary.exists,
        total: glossary.entries.length,
        shown: Math.min(glossary.entries.length, PANEL_MAX_ENTRIES),
        skipped: glossary.skipped,
        hotwords: built.hotwords,
        superHotwords: built.superHotwords,
        dropped: built.truncated,
        entries: glossary.entries.slice(0, PANEL_MAX_ENTRIES).map((entry) => ({
          term: entry.term,
          weight: entry.weight,
          superHot: entry.superHot === true,
          enabled: entry.enabled === true,
        })),
      },
      limits: {
        maxEntries: PANEL_MAX_ENTRIES,
        maxHotwords: MAX_HOTWORDS,
        maxSuperHotwords: MAX_SUPER_HOTWORDS,
        weights: [WEIGHT_MIN, WEIGHT_MAX],
        defaultWeight: DEFAULT_WEIGHT,
      },
      dataDir: DATA_DIR,
      logFile: LOG_FILE,
    };
  };

  function postPanelState(): void {
    if (!panel) return;
    try {
      panel.postMessage(buildPanelState());
    } catch {
      /* 面板没打开时 postMessage 可能失败，忽略 */
    }
  }

  const postPanelFeedback = (ok: boolean, text: string): void => {
    if (!panel) return;
    try {
      panel.postMessage({ type: "feedback", ok, text });
    } catch {
      /* ignore */
    }
    postPanelState();
  };

  const handlePanelMessage = async (message: any): Promise<void> => {
    const type = typeof message?.type === "string" ? message.type : "";
    if (type === "ready" || type === "refresh") {
      postPanelState();
      return;
    }
    if (type === "enable") {
      await runEnable();
      return;
    }
    if (type === "disable") {
      await runDisable();
      return;
    }
    if (type === "import") {
      const filePath = typeof message?.path === "string" ? message.path.trim() : "";
      if (filePath === "") {
        postPanelFeedback(false, "请填写导入文件的完整路径");
        return;
      }
      await runImport(filePath);
      return;
    }
    if (type === "export") {
      await runExport();
      return;
    }
    if (type === "add") {
      const term = validateTerm(message?.term);
      if (!term.ok) {
        postPanelFeedback(false, term.reason);
        return;
      }
      const weight = message?.weight === undefined ? { ok: true as const, value: DEFAULT_WEIGHT } : validateWeight(message.weight);
      if (!weight.ok) {
        postPanelFeedback(false, weight.reason);
        return;
      }
      const superHot = message?.superHot === true;
      let duplicate = false;
      try {
        await mutateGlossary((current: GlossaryEntry[]) => {
          if (current.some((entry) => termKey(entry.term) === termKey(term.value))) {
            duplicate = true;
            return current;
          }
          return addEntry(current, term.value, weight.value, superHot);
        });
      } catch (error) {
        postPanelFeedback(false, importError(error));
        return;
      }
      if (duplicate) {
        postPanelFeedback(false, `术语「${term.value}」已存在`);
        return;
      }
      postPanelFeedback(true, `已添加「${term.value}」`);
      return;
    }
    if (type === "update") {
      const rawTerm = typeof message?.term === "string" ? message.term.trim() : "";
      if (rawTerm === "") {
        postPanelFeedback(false, "术语为空");
        return;
      }
      const patch: Patch = {};
      if (message?.weight !== undefined) {
        const weight = validateWeight(message.weight);
        if (!weight.ok) {
          postPanelFeedback(false, weight.reason);
          return;
        }
        patch.weight = weight.value;
      }
      if (message?.superHot !== undefined) {
        if (typeof message.superHot !== "boolean") {
          postPanelFeedback(false, "超级热词开关必须是布尔值");
          return;
        }
        patch.superHot = message.superHot;
      }
      if (message?.enabled !== undefined) {
        if (typeof message.enabled !== "boolean") {
          postPanelFeedback(false, "启用状态必须是布尔值");
          return;
        }
        patch.enabled = message.enabled;
      }
      if (patch.weight === undefined && patch.superHot === undefined && patch.enabled === undefined) {
        postPanelFeedback(false, "没有要修改的字段");
        return;
      }
      let matched = false;
      try {
        await mutateGlossary((current: GlossaryEntry[]) => {
          matched = current.some((entry) => termKey(entry.term) === termKey(rawTerm));
          return patchEntry(current, rawTerm, patch);
        });
      } catch (error) {
        postPanelFeedback(false, importError(error));
        return;
      }
      postPanelFeedback(matched, matched ? `已更新「${rawTerm}」` : `未找到术语「${rawTerm}」，可能已被外部编辑器修改`);
      return;
    }
    if (type === "remove") {
      const rawTerm = typeof message?.term === "string" ? message.term.trim() : "";
      if (rawTerm === "") {
        postPanelFeedback(false, "术语为空");
        return;
      }
      let matched = false;
      try {
        await mutateGlossary((current: GlossaryEntry[]) => {
          matched = current.some((entry) => termKey(entry.term) === termKey(rawTerm));
          return deleteEntry(current, rawTerm);
        });
      } catch (error) {
        postPanelFeedback(false, importError(error));
        return;
      }
      postPanelFeedback(matched, matched ? `已删除「${rawTerm}」` : `未找到术语「${rawTerm}」`);
      return;
    }
    postPanelFeedback(false, `未知操作：${type}`);
  };

  const loadPanelHtml = (): string => {
    const extensionPath = typeof context?.extensionPath === "string" ? context.extensionPath : "";
    if (extensionPath !== "") {
      try {
        return fs.readFileSync(path.join(extensionPath, "panel.html"), "utf-8");
      } catch (error) {
        safeLog("warn", `读取 panel.html 失败：${describeError(error)}`);
      }
    }
    return "<!doctype html><html lang=\"zh-CN\"><body><p>panel.html 未找到</p></body></html>";
  };

  // -------------------------------------------------------------------------
  // activate 主体：先读设置与绑端口，再注册面板、命令与状态栏
  // -------------------------------------------------------------------------

  featureEnabled = (await readPrivate(SETTING_FEATURE_ENABLED, false)) === true;
  snapshot = (await readPrivate(SETTING_SNAPSHOT, null)) as SettingsSnapshot | null;
  localToken = String((await readPrivate(SETTING_LOCAL_TOKEN, "")) ?? "");
  resolveUpstream();

  const read = await readAlmaSettings();
  if (!read.ok) {
    // 读不到 Alma 设置时不监听端口
    state.onEnableFailure(STATUS_TEXT_SETTINGS_UNREADABLE);
    safeLog("warn", `激活时读不到 Alma 设置：${read.error}`);
  } else {
    const dirty = isLocalPointer(read.settings);
    apiKey = readApiKey(read.settings, process.env);

    if (featureEnabled) {
      if (!localToken) await persistToken(crypto.randomBytes(32).toString("hex"));
      const started = await server.start();
      if (!started.ok) {
        const reason = started.code === "EADDRINUSE" ? STATUS_TEXT_PORT_BUSY : `端口绑定失败（${started.code}）`;
        if (dirty) {
          await restoreFromSnapshot();
          await persistFeatureEnabled(false);
        }
        state.onEnableFailure(reason);
        safeLog("warn", `激活时${reason}`);
      } else {
        const healthy = await selfCheck();
        if (!healthy) {
          if (dirty) await restoreFromSnapshot();
          await server.stop();
          await persistFeatureEnabled(false);
          state.onEnableFailure("本地服务自检失败");
          safeLog("warn", "激活时本地服务自检失败");
        } else {
          const put = await writeAlmaSettings(buildEnablePatch(localToken));
          let verified = false;
          if (put.ok) {
            const after = await readAlmaSettings();
            verified = after.ok && verifyEnableSettings(after.settings, localToken).ok;
          }
          if (!verified) {
            if (dirty) await restoreFromSnapshot();
            await server.stop();
            await persistFeatureEnabled(false);
            state.onEnableFailure("写入 Alma 设置失败");
            safeLog("warn", "激活时对齐全局设置失败");
          } else {
            state.onEnabled();
          }
        }
      }
    } else {
      // 未启用：不监听端口；存在崩溃残留的脏指向就立即恢复快照
      if (dirty) {
        const restored = await restoreFromSnapshot();
        if (restored.ok) await persistSnapshot(null);
        safeLog("info", `启动时发现设置仍指向本插件，已恢复原设置：${restored.ok ? "ok" : restored.error ?? "失败"}`);
      }
      state.onDisabled();
    }
  }

  // 状态栏
  try {
    statusItem = context.ui.createStatusBarItem({ id: STATUS_BAR_ID, alignment: "right", priority: 10 });
    statusItem.command = `${PLUGIN_ID}.openPanel`;
    refreshStatus();
    statusItem.show();
  } catch (error) {
    safeLog("warn", `创建状态栏项失败：${describeError(error)}`);
  }

  // 面板
  try {
    panel = context.ui.createPanel({ id: PANEL_ID, title: "语音术语库", html: loadPanelHtml() });
    panelSub = panel.onMessage(async (message: any) => {
      try {
        await handlePanelMessage(message);
      } catch (error) {
        safeLog("warn", `面板消息处理失败：${describeError(error)}`);
        try {
          panel?.postMessage({ type: "feedback", ok: false, text: redactSummary(describeError(error)) });
        } catch {
          /* ignore */
        }
      }
    });
  } catch (error) {
    safeLog("warn", `创建面板失败：${describeError(error)}`);
  }

  // 命令
  const registerCommand = (id: string, title: string, handler: (...args: any[]) => Promise<unknown>) => {
    try {
      commandDisposables.push(context.commands.register(id, { title, handler }));
    } catch (error) {
      safeLog("warn", `注册命令 ${id} 失败：${describeError(error)}`);
    }
  };

  registerCommand("enable", "启用语音术语库增强", async () => runEnable());
  registerCommand("disable", "停用语音术语库增强", async () => runDisable());
  registerCommand("openPanel", "打开语音术语库面板", async () => {
    try {
      panel?.show();
    } catch {
      /* ignore */
    }
    return { ok: true };
  });
  registerCommand("import", "导入语音术语库", async (filePath?: unknown) => {
    let target = typeof filePath === "string" ? filePath.trim() : "";
    if (target === "") {
      try {
        const picked = await context.ui.showInputBox({
          title: "导入语音术语库",
          prompt: "输入 JSON 或每行一个词的纯文本文件的完整路径",
          placeholder: "C:\\Users\\you\\glossary.json",
        });
        target = typeof picked === "string" ? picked.trim() : "";
      } catch {
        target = "";
      }
    }
    if (target === "") return { ok: false, cancelled: true };
    return runImport(target);
  });
  registerCommand("export", "导出语音术语库", async () => runExport());

  // -------------------------------------------------------------------------
  // dispose：先恢复设置再关端口
  // -------------------------------------------------------------------------

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    // 1-2. 当前全局设置仍指向本插件时恢复快照（超时 1500 毫秒，失败记日志后继续）
    try {
      const latest = await readAlmaSettings();
      if ((latest.ok && isLocalPointer(latest.settings)) || !latest.ok) {
        const restored = await restoreFromSnapshot();
        if (restored.ok) await persistSnapshot(null);
        else safeLog("warn", `dispose 恢复设置失败：${restored.error ?? "未知原因"}`);
      }
    } catch (error) {
      safeLog("warn", `dispose 恢复设置异常：${describeError(error)}`);
    }
    // 3-4. 关端口：close → closeIdleConnections → 等在途最多 2000 毫秒 → closeAllConnections
    try {
      await server.stop();
    } catch (error) {
      safeLog("warn", `dispose 关闭本地服务异常：${describeError(error)}`);
    }
    // 5. 释放面板、命令与状态栏
    try {
      panelSub?.dispose?.();
    } catch {
      /* ignore */
    }
    try {
      panel?.dispose?.();
    } catch {
      /* ignore */
    }
    for (const disposable of commandDisposables) {
      try {
        disposable?.dispose?.();
      } catch {
        /* ignore */
      }
    }
    try {
      statusItem?.dispose?.();
    } catch {
      /* ignore */
    }
    safeLog("info", "已停用并释放资源");
  };

  return { dispose };
}
