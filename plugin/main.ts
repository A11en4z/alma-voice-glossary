// 生命周期编排：activate/dispose、面板、命令、状态栏、启用与停用流程。
// 不直接构造上游请求（在 upstream.ts），不解析 multipart（在 server.ts），
// 不改写全局设置以外的状态（设置在 settings-bridge.ts）。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  ALMA_BASE_URL,
  CANDIDATE_MIN_COUNT,
  CANDIDATES_FILE,
  CANDIDATES_MAX,
  DATA_DIR,
  DEFAULT_WEIGHT,
  DISMISSED_FILE,
  DISPOSE_BUDGET_MS,
  ENABLE_CHECK_WAV_MS,
  EXPORTS_DIR,
  GLOSSARY_FILE,
  HOST,
  LOG_FILE,
  MAX_HOTWORDS,
  MAX_SUPER_HOTWORDS,
  PANEL_ID,
  PANEL_MAX_ENTRIES,
  PLUGIN_ID,
  PORT,
  SETTINGS_TIMEOUT_MS,
  SETTING_FEATURE_ENABLED,
  SETTING_HEARD_FIX_ENABLED,
  SETTING_LOCAL_TOKEN,
  SETTING_SNAPSHOT,
  SETTING_SUGGEST_ENABLED,
  STARTUP_SETTINGS_ATTEMPT_TIMEOUT_MS,
  STARTUP_SETTINGS_RECHECK_MAX,
  STARTUP_SETTINGS_RECHECK_MS,
  STARTUP_SETTINGS_RETRY_MS,
  STARTUP_SETTINGS_WAIT_MS,
  STATUS_BAR_ID,
  STATUS_TEXT_GLOSSARY_CORRUPT,
  STATUS_TEXT_NO_KEY,
  STATUS_TEXT_SETTINGS_UNREADABLE,
  SUGGEST_MAX_PER_RUN,
  SUGGEST_MODEL,
  SUGGEST_TIMEOUT_MS,
  UPSTREAM_TIMEOUT_MS,
  WEIGHT_MAX,
  WEIGHT_MIN,
  portBusyText,
} from "./constants.ts";
import {
  dismissNames,
  isDismissed,
  loadCandidates,
  mergeCandidateIntoGlossary,
  mergeCandidates,
  mutateCandidates,
  readDismissed,
  removeCandidatesByName,
  selectPanelCandidates,
} from "./candidates.ts";
import type { Candidate } from "./candidates.ts";
import {
  addEntry,
  buildVocabulary,
  checkHeardSubmission,
  countInvalidSameTerm,
  deleteEntry,
  entryHeard,
  exportGlossary,
  mergeImported,
  mutateGlossary,
  normalizeHeard,
  parseImportText,
  patchEntry,
  readGlossary,
  termKey,
  validateTerm,
  validateWeight,
} from "./glossary.ts";
import type { GlossaryEntry, Patch } from "./glossary.ts";
import { createTranscriptionServer } from "./server.ts";
import type { TranscribedInfo } from "./server.ts";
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
import type { AlmaSettings, SettingsRead, SettingsSnapshot } from "./settings-bridge.ts";
import { StatusState, appendLogLine, redactSummary, suggestLogRecord } from "./state.ts";
import type { SuggestLogFields } from "./state.ts";
import { createSuggestRunner, extractJsonArray, selectSuggestTerms, validateSuggestItems } from "./suggest.ts";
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

/**
 * 失败收尾的四种结局，决定通知文案与本地服务/设置的最终状态：
 * - untouched：全局设置没动过（首次启用前几步失败），语音保持原通道。
 * - restored：已把全局设置恢复成启用前的原值，本地服务已关。
 * - kept-running：本地服务仍在监听、全局设置仍指向本插件（原本就启用着，关端口会把语音打断）。
 * - kept-stopped：全局设置恢复不了、本地服务也没在监听（端口占用导致启动失败又回滚不了），
 *   通知要说「本地服务未在监听」，不能说「继续运行」。
 */
type EnableOutcome = "untouched" | "restored" | "kept-running" | "kept-stopped";

/** 只给单测用的注入点；生产代码调用 activate(context) 时全部取默认值。 */
export type PluginDeps = {
  fetchImpl?: typeof fetch;
  almaBaseUrl?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  localPort?: number;
  settingsTimeoutMs?: number;
  disposeBudgetMs?: number;
  glossaryFile?: string;
  logFile?: string;
  exportsDir?: string;
  /** 候选文件与已忽略名单；单测注入临时目录，生产取 constants.ts 的默认路径。 */
  candidatesFile?: string;
  dismissedFile?: string;
  /** 候选提取的文本模型与单次超时（默认取 constants.ts）。 */
  suggestModel?: string;
  suggestTimeoutMs?: number;
  /** 启动期等 Alma 设置接口就绪的时长 / 重试间隔 / 后台复查间隔与次数（默认取 constants.ts）。 */
  startupWaitMs?: number;
  startupRetryMs?: number;
  startupRecheckMs?: number;
  startupRecheckMax?: number;
};

// 进程内只激活一次；重复调用返回同一个句柄。
let active: PluginRuntime | null = null;

/**
 * v2 两个开关的读盘口径：只有明确是 false（含手改成字符串 "false"）才关，
 * 缺省、true 或别的意外值都按开处理（默认开）。
 */
export function toSwitchValue(raw: unknown): boolean {
  return raw !== false && raw !== "false";
}

export async function activate(context: any, deps: PluginDeps = {}): Promise<{ dispose: () => Promise<void> }> {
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
    runtime = await boot(context, deps);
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

async function boot(context: any, deps: PluginDeps = {}): Promise<PluginRuntime> {
  const logger = context?.logger ?? console;
  const state = new StatusState();

  const fetchImpl = deps.fetchImpl ?? fetch;
  const almaBaseUrl = deps.almaBaseUrl ?? ALMA_BASE_URL;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const localPort = deps.localPort ?? PORT;
  const localBaseUrl = `http://127.0.0.1:${localPort}`;
  const settingsTimeoutMs = deps.settingsTimeoutMs ?? SETTINGS_TIMEOUT_MS;
  const disposeBudgetMs = deps.disposeBudgetMs ?? DISPOSE_BUDGET_MS;
  const startupWaitMs = deps.startupWaitMs ?? STARTUP_SETTINGS_WAIT_MS;
  const startupRetryMs = deps.startupRetryMs ?? STARTUP_SETTINGS_RETRY_MS;
  const startupRecheckMs = deps.startupRecheckMs ?? STARTUP_SETTINGS_RECHECK_MS;
  const startupRecheckMax = deps.startupRecheckMax ?? STARTUP_SETTINGS_RECHECK_MAX;
  const glossaryFile = deps.glossaryFile ?? GLOSSARY_FILE;
  const logFile = deps.logFile ?? LOG_FILE;
  const exportsDir = deps.exportsDir ?? EXPORTS_DIR;
  const candidatesFile = deps.candidatesFile ?? CANDIDATES_FILE;
  const dismissedFile = deps.dismissedFile ?? DISMISSED_FILE;
  const suggestModel = deps.suggestModel ?? SUGGEST_MODEL;
  const suggestTimeoutMs = deps.suggestTimeoutMs ?? SUGGEST_TIMEOUT_MS;
  const dataDir = typeof deps.glossaryFile === "string" ? path.dirname(glossaryFile) : DATA_DIR;

  let featureEnabled = false;
  let snapshot: SettingsSnapshot | null = null;
  let localToken = "";
  let apiKey: string | null = null;
  let disposed = false;
  let mutating = false;
  let envWarned = false;
  // v2 两个开关：默认开，面板可关，状态持久化在插件私有设置。
  let suggestEnabled = true;
  let heardFixEnabled = true;
  const suggestRunner = createSuggestRunner();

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
    const endpoint = resolveUpstreamEndpoint(env);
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
      return {
        localToken,
        apiKey,
        upstreamUrl: endpoint.url,
        upstreamLabel: endpoint.label,
        heardFixEnabled,
      };
    },
    onStateChange: refreshStatus,
    log: (message) => safeLog("warn", message),
    port: localPort,
    host: HOST,
    glossaryFile,
    logFile,
    // 候选提取在响应写出之后异步跑，不在响应路径上等待模型。
    onTranscribed: (info: TranscribedInfo) => {
      void handleTranscribed(info);
    },
  });

  // -------------------------------------------------------------------------
  // Alma 设置的读写（超时可注入，dispose 用它把耗时收进预算）
  // -------------------------------------------------------------------------

  const readSettings = (timeoutMs: number = settingsTimeoutMs) => readAlmaSettings(fetchImpl, almaBaseUrl, timeoutMs);

  const writeSettings = (patch: Record<string, unknown>, timeoutMs: number = settingsTimeoutMs) =>
    writeAlmaSettings(patch, fetchImpl, almaBaseUrl, timeoutMs);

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
  // 快照与恢复
  // -------------------------------------------------------------------------

  /**
   * 快照缺失时补抓一份：启用前的原始设置是停用命令唯一的恢复来源。
   * 当前全局设置已经指向本插件时抓不到原值，只能如实记一条日志。
   */
  const ensureSnapshot = async (settings: AlmaSettings, reason: string): Promise<boolean> => {
    if (snapshot) return true;
    if (isLocalPointer(settings, localBaseUrl)) {
      safeLog("warn", `${reason}：缺少设置快照，且当前全局设置已指向本插件，本次启用没有可恢复的原始设置`);
      return false;
    }
    await persistSnapshot(captureSnapshot(settings, now()));
    safeLog("info", `${reason}：缺少设置快照，已按当前全局设置补抓一份`);
    return true;
  };

  const restoreFromSnapshot = async (timeoutMs: number = settingsTimeoutMs): Promise<{ ok: boolean; error?: string }> => {
    const patch = buildRestorePatch(snapshot);
    if (!patch) return { ok: false, error: "缺少设置快照" };
    const result = await writeSettings(patch, timeoutMs);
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
      const result = await callUpstream({ url: endpoint.url, apiKey: key, body, signal: controller.signal, fetchImpl });
      const elapsedMs = Date.now() - started;
      const errorCode = result.ok ? null : result.kind === "http" ? result.status : result.kind;
      appendLogLine(
        {
          ts: now().toISOString(),
          event: "enableCheck",
          upstreamMs: elapsedMs,
          upstream: endpoint.label,
          errorCode,
          errorSummary: result.ok ? null : redactSummary(result.summary),
        },
        logFile,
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
          ts: now().toISOString(),
          event: "enableCheck",
          upstreamMs: Date.now() - started,
          upstream: endpoint.label,
          errorCode: "exception",
          errorSummary: redactSummary(describeError(error)),
        },
        logFile,
      );
      return { ok: false, reason: "上游不可达" };
    } finally {
      clearTimeout(timer);
    }
  };

  const selfCheck = async (): Promise<boolean> => {
    try {
      const response = await fetchImpl(`${localBaseUrl}/healthz`, { signal: AbortSignal.timeout(1500) });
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

  const failureNotice = (reason: string, outcome: EnableOutcome): string => {
    if (outcome === "restored") {
      return `启用失败：${reason}。已把 Alma 语音设置恢复为启用前的原值。`;
    }
    if (outcome === "kept-running") {
      return `启用失败：${reason}。本地服务继续运行，全局设置仍指向本插件，语音转写可能失败；可执行停用命令恢复原设置，或在 Alma 语音设置里把识别通道切回 dashscope。`;
    }
    if (outcome === "kept-stopped") {
      return `启用失败：${reason}。本地服务未在监听，语音转写会失败；若全局设置仍指向本插件，可执行停用命令恢复原设置，或在 Alma 语音设置里把识别通道切回 dashscope。`;
    }
    return `启用失败：${reason}。语音识别保持原通道；如需手动恢复，在 Alma 语音设置里把识别通道切回 dashscope。`;
  };

  /**
   * 回滚：优先恢复快照并关服务；原本就启用着且恢复不了时不关服务，免得语音停在打不通的端口上。
   * `serviceListening` 说明这条路径上本地服务在不在监听（端口占用时压根没起来），决定通知文案。
   */
  const rollbackEnable = async (wasEnabled: boolean, serviceListening: boolean = true): Promise<EnableOutcome> => {
    const restored = await restoreFromSnapshot();
    if (restored.ok) {
      await persistSnapshot(null);
      await server.stop();
      await persistFeatureEnabled(false);
      safeLog("info", wasEnabled ? "启用失败，已回滚到原设置" : "启用失败，已回滚");
      return "restored";
    }
    if (wasEnabled) {
      safeLog("warn", `启用失败且无法恢复原设置：${restored.error ?? "未知原因"}`);
      return serviceListening ? "kept-running" : "kept-stopped";
    }
    await server.stop();
    await persistFeatureEnabled(false);
    return "untouched";
  };

  const runEnable = async (): Promise<Record<string, unknown>> => {
    if (disposed) return { ok: false, reason: "disposed" };
    if (mutating) return { ok: false, reason: "busy" };
    mutating = true;
    // 用户手动启用优先于启动期的后台复查（两者互斥跑在 mutating 上）。
    cancelStartupRecheck();
    const wasEnabled = featureEnabled === true;
    const fail = (reason: string, code: string, outcome: EnableOutcome) => {
      state.onEnableFailure(reason);
      refreshStatus();
      notify(failureNotice(reason, outcome), "error");
      postPanelState();
      return { ok: false, reason: code, outcome };
    };
    try {
      const endpoint = resolveUpstream();

      // 1-2. 读全局设置与密钥
      const read = await readSettings();
      if (!read.ok) {
        return fail(STATUS_TEXT_SETTINGS_UNREADABLE, "settings_unreadable", wasEnabled ? "kept-running" : "untouched");
      }
      const key = readApiKey(read.settings, env);
      if (!key) {
        return fail(STATUS_TEXT_NO_KEY, "missing_api_key", wasEnabled ? "kept-running" : "untouched");
      }
      apiKey = key;

      // 3. 本地 token：生成或复用
      if (!localToken) {
        await persistToken(crypto.randomBytes(32).toString("hex"));
      }

      // 4. 绑定端口（失败时全局设置保持不变；原本启用着则回滚原设置，别把语音留在打不通的端口上）
      if (!server.isListening()) {
        const started = await server.start();
        if (!started.ok) {
          const reason = started.code === "EADDRINUSE" ? portBusyText(localPort) : `端口绑定失败（${started.code}）`;
          if (wasEnabled) {
            // 这条路径上本地服务压根没起来，回滚失败时不能通知「本地服务继续运行」。
            const outcome = await rollbackEnable(true, false);
            return fail(reason, started.code, outcome);
          }
          return fail(reason, started.code, "untouched");
        }
      }

      // 5. 上游连通校验（付费调用一次）
      const check = await checkUpstream(endpoint, key);
      if (!check.ok) {
        if (wasEnabled) {
          // 重新对齐时上游不通不该关本地服务：全局设置本来就指向本插件，关端口等于把语音打断。
          return fail(check.reason, "upstream_check_failed", "kept-running");
        }
        await server.stop();
        return fail(check.reason, "upstream_check_failed", "untouched");
      }

      // 6. 保存快照（featureEnabled 由 false 变 true 时存；重新对齐分支只在快照真的缺失时补抓）
      if (!wasEnabled) {
        const before = await readSettings();
        if (!before.ok) {
          await server.stop();
          return fail(STATUS_TEXT_SETTINGS_UNREADABLE, "settings_unreadable", "untouched");
        }
        // 当前全局设置仍指向本插件，说明上一次停用/激活的恢复没成功：
        // 这时读到的值是插件自己写的脏值，不是启用前的原值，绝不能覆盖已有快照（那会把唯一的原值弄丢）。
        if (isLocalPointer(before.settings, localBaseUrl)) {
          if (snapshot) {
            safeLog("warn", "启用：当前全局设置仍指向本插件且已有设置快照，保留旧快照（不把脏值写成原值）");
          } else {
            await ensureSnapshot(before.settings, "启用");
          }
        } else {
          await persistSnapshot(captureSnapshot(before.settings, now()));
        }
      } else {
        await ensureSnapshot(read.settings, "重新对齐启用");
      }

      // 7. 写全局设置
      const put = await writeSettings(buildEnablePatch(localToken, localBaseUrl));
      if (!put.ok) {
        const outcome = await rollbackEnable(wasEnabled);
        return fail(`写入 Alma 设置失败（${put.error}）`, "settings_write_failed", outcome);
      }

      // 8. 回读确认
      const after = await readSettings();
      if (!after.ok) {
        const outcome = await rollbackEnable(wasEnabled);
        return fail(`回读 Alma 设置失败（${after.error}）`, "settings_read_failed", outcome);
      }
      const verify = verifyEnableSettings(after.settings, localToken, localBaseUrl);
      if (!verify.ok) {
        const outcome = await rollbackEnable(wasEnabled);
        return fail(`设置未生效：${verify.problems.join("、")}`, "settings_verify_failed", outcome);
      }

      // 9. 持久化 + 状态栏 + 通知
      await persistFeatureEnabled(true);
      state.onEnabled();
      refreshStatus();
      notify("语音术语库增强已启用：语音输入现在按本地术语库注入热词。", "success");
      postPanelState();
      return { ok: true, featureEnabled: true, baseUrl: localBaseUrl, upstream: endpoint.label };
    } catch (error) {
      const outcome = await rollbackEnable(wasEnabled, server.isListening());
      return fail(`启用异常：${describeError(error)}`, "exception", outcome);
    } finally {
      mutating = false;
    }
  };

  const runDisable = async (): Promise<Record<string, unknown>> => {
    if (disposed) return { ok: false, reason: "disposed" };
    if (mutating) return { ok: false, reason: "busy" };
    mutating = true;
    cancelStartupRecheck();
    try {
      const read = await readSettings();
      // 读不到设置时无法判断是否被用户改道，按仍指向本插件处理，避免语音停在打不通的端口上。
      const shouldRestore = !read.ok || isLocalPointer(read.settings, localBaseUrl);
      let restored = false;
      let restoreError: string | null = null;
      if (shouldRestore) {
        const restore = await restoreFromSnapshot();
        restored = restore.ok;
        if (!restore.ok) restoreError = restore.error ?? "恢复失败";
      }
      await server.stop();
      await persistFeatureEnabled(false);
      // 只有全局设置已经恢复（或本来就没指向本插件）才能清快照；恢复失败要留着，下次停用/激活还能再试。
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
    } finally {
      mutating = false;
    }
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
      }, glossaryFile);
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
    const glossary = readGlossary(glossaryFile);
    if (!glossary.ok) {
      notify("导出失败：术语库文件损坏，请先修复文件。", "error");
      return { ok: false, error: "glossary_corrupt" };
    }
    try {
      const target = exportGlossary(glossary.entries, now(), exportsDir);
      notify(`已导出 ${glossary.entries.length} 条术语到 ${target}`, "success");
      return { ok: true, path: target, entries: glossary.entries.length };
    } catch (error) {
      notify(`导出失败：${redactSummary(describeError(error))}`, "error");
      return { ok: false, error: describeError(error) };
    }
  };

  // -------------------------------------------------------------------------
  // 转写后候选词提取：响应写出之后异步跑，失败只写一行 event=suggest 日志，
  // 不改状态栏、不弹通知、不影响已经写出的转写响应。转写文本只在进程内传递。
  // -------------------------------------------------------------------------

  const logSuggest = (fields: Partial<SuggestLogFields>): void => {
    appendLogLine(
      suggestLogRecord(now(), {
        model: suggestModel,
        upstreamMs: fields.upstreamMs ?? 0,
        inputTokens: fields.inputTokens ?? null,
        outputTokens: fields.outputTokens ?? null,
        candidates: fields.candidates ?? 0,
        merged: fields.merged ?? 0,
        errorCode: fields.errorCode ?? null,
        errorSummary: fields.errorSummary ?? null,
        upstream: fields.upstream ?? state.upstreamLabel,
      }),
      logFile,
    );
  };

  const handleTranscribed = async (info: TranscribedInfo): Promise<void> => {
    if (disposed || !suggestEnabled) return;
    try {
      const key = apiKey;
      if (!key) {
        logSuggest({ errorCode: "missing_api_key", errorSummary: "未配置百炼密钥" });
        return;
      }
      const endpoint = resolveUpstream();
      const glossary = readGlossary(glossaryFile);
      const entries = glossary.ok ? glossary.entries : [];
      const terms = selectSuggestTerms(entries);
      const outcome = await suggestRunner.run(
        { text: info.text, terms },
        { apiKey: key, endpointUrl: endpoint.suggestUrl, model: suggestModel, timeoutMs: suggestTimeoutMs, fetchImpl },
      );
      const usage = {
        upstreamMs: outcome.upstreamMs,
        inputTokens: outcome.inputTokens,
        outputTokens: outcome.outputTokens,
        upstream: endpoint.label,
      };
      // dispose 里已经中止了这次提取：不再写日志、不再碰候选文件。
      if (disposed) return;
      if (outcome.status !== "ok") {
        logSuggest({ ...usage, errorCode: outcome.errorCode ?? "error", errorSummary: outcome.errorSummary });
        return;
      }
      const parsed = extractJsonArray(outcome.rawText);
      if (!parsed.ok) {
        logSuggest({ ...usage, errorCode: parsed.reason });
        return;
      }
      const dismissed = readDismissed(dismissedFile);
      // text 是发给模型的那一段（同样截断到 2000 字符）：name 与 heard 都要在这段文本里出现。
      const items = validateSuggestItems(parsed.items, {
        text: info.text,
        existing: entries,
        dismissed,
        max: SUGGEST_MAX_PER_RUN,
      });
      if (items.length === 0) {
        logSuggest({ ...usage, errorCode: "empty" });
        return;
      }
      const seen = now().toISOString();
      const incoming: Candidate[] = items
        .filter((item) => !isDismissed(dismissed, item.name))
        .map((item) => ({
          name: item.name,
          note: item.note,
          heard: item.heard,
          count: 1,
          firstSeen: seen,
          lastSeen: seen,
        }));
      let merged = 0;
      await mutateCandidates(
        (current) => {
          const result = mergeCandidates(current, incoming, { max: CANDIDATES_MAX });
          merged = result.merged;
          return result.entries;
        },
        candidatesFile,
        now(),
      );
      logSuggest({ ...usage, candidates: items.length, merged });
      if (merged > 0) postPanelState();
    } catch (error) {
      safeLog("warn", `候选提取异常：${describeError(error)}`);
      logSuggest({ errorCode: "exception", errorSummary: describeError(error) });
    }
  };

  // -------------------------------------------------------------------------
  // 面板
  // -------------------------------------------------------------------------

  const buildPanelCandidates = () => {
    const loaded = loadCandidates(candidatesFile, now());
    // 面板只下发达标候选（出现 >= CANDIDATE_MIN_COUNT 次或带错写）；没到门槛的留在文件里累加次数。
    const selected = selectPanelCandidates(loaded.entries, CANDIDATE_MIN_COUNT);
    // entries 按 CANDIDATES_MAX 封顶；shown 跟着封顶后的条数走，免得外部编辑器把候选文件写超量时
    // 面板写「共 300 条达标」却只渲染 200 条。
    const shownEntries = selected.entries.slice(0, CANDIDATES_MAX);
    return {
      total: loaded.entries.length,
      shown: shownEntries.length,
      pending: selected.pending,
      minCount: CANDIDATE_MIN_COUNT,
      corrupt: loaded.corrupt,
      // 损坏原因给面板横幅用；没损坏时为 null。
      reason: loaded.reason,
      entries: shownEntries.map((candidate) => ({
        name: candidate.name,
        note: candidate.note,
        heard: candidate.heard,
        count: candidate.count,
        lastSeen: candidate.lastSeen,
      })),
    };
  };

  const buildPanelState = () => {
    const glossary = readGlossary(glossaryFile);
    const candidates = buildPanelCandidates();
    const settings = { suggestEnabled, heardFixEnabled };
    if (!glossary.ok) {
      return {
        type: "state",
        featureEnabled,
        status: { kind: state.kind, text: state.text, tooltip: state.tooltip },
        upstream: state.upstreamLabel,
        glossary: { state: "corrupt", reason: glossary.reason, total: 0, entries: [] },
        candidates,
        settings,
        limits: {
          maxEntries: PANEL_MAX_ENTRIES,
          maxHotwords: MAX_HOTWORDS,
          maxSuperHotwords: MAX_SUPER_HOTWORDS,
          weights: [WEIGHT_MIN, WEIGHT_MAX],
          defaultWeight: DEFAULT_WEIGHT,
        },
        dataDir,
        logFile,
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
          heard: entryHeard(entry),
          note: typeof entry.note === "string" ? entry.note : "",
        })),
      },
      candidates,
      settings,
      limits: {
        maxEntries: PANEL_MAX_ENTRIES,
        maxHotwords: MAX_HOTWORDS,
        maxSuperHotwords: MAX_SUPER_HOTWORDS,
        weights: [WEIGHT_MIN, WEIGHT_MAX],
        defaultWeight: DEFAULT_WEIGHT,
      },
      dataDir,
      logFile,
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

  /** 面板传来的易听成写法数组：未传表示不改，传了就必须是字符串数组且逐项通过校验。 */
  const parseHeardInput = (raw: unknown, term: string): { ok: true; value: string[] } | { ok: false; reason: string } => {
    if (raw === undefined) return { ok: true, value: [] };
    const normalized = normalizeHeard(raw, term);
    if (!normalized.ok) return { ok: false, reason: normalized.reason };
    return { ok: true, value: normalized.value };
  };

  /** 面板传来的候选名字数组，去空去重；没有可用名字时返回 null。 */
  const messageNames = (raw: unknown): string[] | null => {
    if (!Array.isArray(raw)) return null;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      const key = termKey(trimmed);
      if (key === "" || seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out.length > 0 ? out : null;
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
      const heard = parseHeardInput(message?.heard, term.value);
      if (!heard.ok) {
        postPanelFeedback(false, heard.reason);
        return;
      }
      const currentRead = readGlossary(glossaryFile);
      const conflict = checkHeardSubmission(currentRead.ok ? currentRead.entries : [], term.value, heard.value);
      if (conflict) {
        postPanelFeedback(false, conflict.reason);
        return;
      }
      let duplicate = false;
      try {
        await mutateGlossary((current: GlossaryEntry[]) => {
          if (current.some((entry) => termKey(entry.term) === termKey(term.value))) {
            duplicate = true;
            return current;
          }
          return addEntry(current, term.value, weight.value, superHot, { heard: heard.value });
        }, glossaryFile);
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
      if (message?.heard !== undefined) {
        const heard = parseHeardInput(message.heard, rawTerm);
        if (!heard.ok) {
          postPanelFeedback(false, heard.reason);
          return;
        }
        const heardRead = readGlossary(glossaryFile);
        const conflict = checkHeardSubmission(heardRead.ok ? heardRead.entries : [], rawTerm, heard.value);
        if (conflict) {
          postPanelFeedback(false, conflict.reason);
          return;
        }
        patch.heard = heard.value;
      }
      if (message?.note !== undefined) {
        if (typeof message.note !== "string") {
          postPanelFeedback(false, "说明必须是字符串");
          return;
        }
        patch.note = message.note;
      }
      if (
        patch.weight === undefined &&
        patch.superHot === undefined &&
        patch.enabled === undefined &&
        patch.heard === undefined &&
        patch.note === undefined
      ) {
        postPanelFeedback(false, "没有要修改的字段");
        return;
      }
      let matched = false;
      try {
        await mutateGlossary((current: GlossaryEntry[]) => {
          matched = current.some((entry) => termKey(entry.term) === termKey(rawTerm));
          return patchEntry(current, rawTerm, patch);
        }, glossaryFile);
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
        }, glossaryFile);
      } catch (error) {
        postPanelFeedback(false, importError(error));
        return;
      }
      if (!matched) {
        postPanelFeedback(false, `未找到术语「${rawTerm}」`);
        return;
      }
      // 同名的违规条目按「不删别人写的东西」原样留盘（读盘照样跳过），面板要如实说明，别让人以为删干净了。
      const leftover = countInvalidSameTerm(glossaryFile, rawTerm);
      postPanelFeedback(
        true,
        leftover > 0 ? `已删除「${rawTerm}」（另有 ${leftover} 条同名条目因违规被读盘跳过，原样留在文件里）` : `已删除「${rawTerm}」`,
      );
      return;
    }
    if (type === "candidateAdd") {
      const names = messageNames(message?.names);
      if (names === null) {
        postPanelFeedback(false, "请先勾选要加入的候选词");
        return;
      }
      const loaded = loadCandidates(candidatesFile, now());
      const byKey = new Map(loaded.entries.map((candidate) => [termKey(candidate.name), candidate]));
      const picked: Candidate[] = [];
      const missing: string[] = [];
      for (const name of names) {
        const candidate = byKey.get(termKey(name));
        if (candidate) picked.push(candidate);
        else missing.push(name);
      }
      if (picked.length === 0) {
        postPanelFeedback(false, "所选候选词已不在候选列表里");
        return;
      }
      // 跨词条冲突整次拒绝并提示原因，不做部分写入。
      // 检查放在写队列里（与面板 add 同口径）：两次并发提交不会都通过检查、落到文件里共享同一个写法。
      let added = 0;
      let updated = 0;
      let rejection: string | null = null;
      try {
        await mutateGlossary((current: GlossaryEntry[]) => {
          let next = current;
          let localAdded = 0;
          let localUpdated = 0;
          for (const candidate of picked) {
            const checked = validateTerm(candidate.name);
            if (!checked.ok) {
              rejection = checked.reason;
              return current;
            }
            const conflict = checkHeardSubmission(next, candidate.name, candidate.heard);
            if (conflict) {
              rejection = `加入失败：候选「${candidate.name}」${conflict.reason}`;
              return current;
            }
            const result = mergeCandidateIntoGlossary(next, candidate);
            next = result.entries;
            if (result.added) localAdded += 1;
            if (result.updated) localUpdated += 1;
          }
          added = localAdded;
          updated = localUpdated;
          return next;
        }, glossaryFile);
      } catch (error) {
        postPanelFeedback(false, importError(error));
        return;
      }
      if (rejection !== null) {
        postPanelFeedback(false, rejection);
        return;
      }
      try {
        await mutateCandidates(
          (current) => removeCandidatesByName(current, picked.map((candidate) => candidate.name)),
          candidatesFile,
          now(),
        );
      } catch (error) {
        safeLog("warn", `清理已加入的候选失败：${describeError(error)}`);
      }
      const extra = missing.length > 0 ? `（另有 ${missing.length} 条已不在候选列表里）` : "";
      if (added + updated === 0) {
        // 词库本来就有这些名字和写法：写盘被跳过，如实说没有改动，别报「新增 0 条」让人以为出了错。
        postPanelFeedback(true, `所选候选没有带来新内容，词库未改动${extra}`);
        return;
      }
      postPanelFeedback(true, `已加入 ${picked.length} 条词条：新增 ${added} 条，补充已有词条 ${updated} 条${extra}`);
      return;
    }
    if (type === "candidateDismiss") {
      const names = messageNames(message?.names);
      if (names === null) {
        postPanelFeedback(false, "请先勾选要忽略的候选词");
        return;
      }
      try {
        await dismissNames(names, dismissedFile);
        await mutateCandidates((current) => removeCandidatesByName(current, names), candidatesFile, now());
      } catch (error) {
        postPanelFeedback(false, `忽略失败：${redactSummary(describeError(error))}`);
        return;
      }
      postPanelFeedback(true, `已忽略 ${names.length} 条候选，之后不再推荐`);
      return;
    }
    if (type === "setSuggestEnabled" || type === "setHeardFixEnabled") {
      if (typeof message?.enabled !== "boolean") {
        postPanelFeedback(false, "开关必须是布尔值");
        return;
      }
      if (type === "setSuggestEnabled") {
        const previous = suggestEnabled;
        suggestEnabled = message.enabled;
        // 私有设置写不进去时把内存里的开关退回原值，并如实说没保存，别回「已开启/已关闭」。
        const saved = await writePrivate(SETTING_SUGGEST_ENABLED, suggestEnabled);
        if (!saved) {
          suggestEnabled = previous;
          postPanelFeedback(false, "开关没能保存，请重试");
          return;
        }
        postPanelFeedback(true, suggestEnabled ? "已开启转写后自动推荐候选词" : "已关闭转写后自动推荐候选词");
      } else {
        const previous = heardFixEnabled;
        heardFixEnabled = message.enabled;
        const saved = await writePrivate(SETTING_HEARD_FIX_ENABLED, heardFixEnabled);
        if (!saved) {
          heardFixEnabled = previous;
          postPanelFeedback(false, "开关没能保存，请重试");
          return;
        }
        postPanelFeedback(true, heardFixEnabled ? "已开启用易听成写法纠正转写文本" : "已关闭用易听成写法纠正转写文本");
      }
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
  // v2 两个开关默认开，只有明确存了 false（含手改成字符串 "false"）才关。
  suggestEnabled = toSwitchValue(await readPrivate(SETTING_SUGGEST_ENABLED, true));
  heardFixEnabled = toSwitchValue(await readPrivate(SETTING_HEARD_FIX_ENABLED, true));
  resolveUpstream();

  let lastSettings: AlmaSettings | null = null;
  /** 启动期没读到 Alma 设置，等后台复查（读到后再走同一套启动对齐）。 */
  let startupPending = false;
  let recheckTimer: ReturnType<typeof setTimeout> | null = null;
  let recheckAttempts = 0;

  /**
   * 绑定失败、自检失败、对齐失败时的收尾：存在脏指向就把设置恢复回去并关掉 featureEnabled。
   * 端口冲突且设置本来就没指向本插件时不改 featureEnabled（设计只要求脏指向时置 false），只把状态栏点亮。
   */
  const abandonActivate = async (reason: string, disableFeature: boolean = true): Promise<void> => {
    let dirty = false;
    try {
      dirty = lastSettings !== null && isLocalPointer(lastSettings, localBaseUrl);
    } catch {
      dirty = false;
    }
    if (dirty) {
      const restored = await restoreFromSnapshot();
      if (restored.ok) await persistSnapshot(null);
      else safeLog("warn", `激活失败后恢复设置失败：${restored.error ?? "未知原因"}`);
    }
    await server.stop();
    if (disableFeature || dirty) await persistFeatureEnabled(false);
    state.onEnableFailure(reason);
    safeLog("warn", `激活时${reason}`);
  };

  /**
   * 读到 Alma 设置后的启动对齐：featureEnabled=true 时绑端口、自检、对齐设置；
   * false 时不监听端口、恢复崩溃残留的脏指向。
   * 激活时第一次读到设置走它；启动期 API 未就绪的后台复查读到设置后也走同一套。
   */
  const applyStartupSettings = async (settings: AlmaSettings): Promise<void> => {
    // 后台复查可能和 dispose 撞在一起：已经开始释放就直接放弃，别在 dispose 之后再绑端口。
    if (disposed) return;
    lastSettings = settings;
    const dirty = isLocalPointer(settings, localBaseUrl);
    apiKey = readApiKey(settings, env);

    if (featureEnabled) {
      if (!localToken) await persistToken(crypto.randomBytes(32).toString("hex"));
      const started = await server.start();
      if (!started.ok) {
        const reason = started.code === "EADDRINUSE" ? portBusyText(localPort) : `端口绑定失败（${started.code}）`;
        await abandonActivate(reason, false);
      } else {
        const healthy = await selfCheck();
        if (!healthy) {
          await abandonActivate("本地服务自检失败");
        } else {
          // 快照是停用命令唯一的恢复来源：刷新或「停用插件后重新启用」都可能留下 featureEnabled=true 而快照缺失，
          // 所以在写 buildEnablePatch 之前兜底补抓一次（已有快照时不覆盖）。
          await ensureSnapshot(settings, "激活时");
          const previousProvider = (settings.whisper as Record<string, unknown> | undefined)?.provider;
          const put = await writeSettings(buildEnablePatch(localToken, localBaseUrl));
          let verified = false;
          if (put.ok) {
            const after = await readSettings();
            verified = after.ok && verifyEnableSettings(after.settings, localToken, localBaseUrl).ok;
          }
          if (!verified) {
            await abandonActivate("写入 Alma 设置失败");
          } else {
            if (previousProvider !== "openai-compatible") {
              safeLog(
                "info",
                `启动对齐：whisper.provider 由 ${redactSummary(String(previousProvider ?? "未知"))} 改为 openai-compatible`,
              );
            }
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
    // 对齐过程中被 dispose 打断：刚绑上的端口（或刚写的设置）要收回去，别留一个没人管的监听。
    if (disposed) {
      await server.stop();
      return;
    }
    refreshStatus();
    postPanelState();
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });

  /**
   * 启动期读 /api/settings 的有界等待。Alma 重启时先起插件激活链、后让 HTTP API 监听起来
   * （server.mjs 里插件激活是后台链，与 API 监听并发），所以第一次读设置很可能被拒（ECONNREFUSED）。
   * 这里按短间隔重试到 startupWaitMs 为止；仍没读到就保持错误状态、不监听端口，并交给后台复查。
   * 有界是为了不把 Alma 的串行激活链拖太久（Alma 逐个 await 激活插件）。
   */
  const readSettingsAtStartup = async (): Promise<SettingsRead> => {
    const deadline = Date.now() + Math.max(0, startupWaitMs);
    const attemptTimeout = () => {
      const remaining = deadline - Date.now();
      return Math.max(1, Math.min(STARTUP_SETTINGS_ATTEMPT_TIMEOUT_MS, remaining > 0 ? remaining : 1));
    };
    let result = await readSettings(attemptTimeout());
    while (!result.ok && Date.now() + startupRetryMs <= deadline) {
      await sleep(startupRetryMs);
      result = await readSettings(attemptTimeout());
    }
    return result;
  };

  const stopStartupRecheck = (): void => {
    if (recheckTimer !== null) {
      clearTimeout(recheckTimer);
      recheckTimer = null;
    }
  };

  /** 用户手动启用/停用后不再需要启动期的后台复查（两者互斥跑在 mutating 上）。 */
  const cancelStartupRecheck = (): void => {
    startupPending = false;
    stopStartupRecheck();
  };

  const scheduleStartupRecheck = (): void => {
    if (disposed || recheckTimer !== null) return;
    if (recheckAttempts >= startupRecheckMax) {
      safeLog(
        "warn",
        `启动期复查 Alma 设置 ${recheckAttempts} 次仍未就绪，保持错误状态（端口未监听）：${STATUS_TEXT_SETTINGS_UNREADABLE}`,
      );
      return;
    }
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      void runStartupRecheck();
    }, Math.max(1, startupRecheckMs));
    // 别让复查定时器拖住进程退出；Alma 长期运行，dispose 时也会清掉它。
    (recheckTimer as { unref?: () => void }).unref?.();
  };

  const runStartupRecheck = async (): Promise<void> => {
    if (disposed) return;
    recheckAttempts += 1;
    // 用户的启用/停用命令正在跑时让路，下一次再来。
    if (mutating) {
      scheduleStartupRecheck();
      return;
    }
    mutating = true;
    try {
      const read = await readSettings();
      if (disposed) return;
      if (!read.ok) {
        safeLog("warn", `启动期复查仍读不到 Alma 设置（第 ${recheckAttempts} 次）：${read.error}`);
        scheduleStartupRecheck();
        return;
      }
      startupPending = false;
      safeLog("info", `启动期复查读到了 Alma 设置（第 ${recheckAttempts} 次），补上启动对齐`);
      await applyStartupSettings(read.settings);
    } catch (error) {
      safeLog("warn", `启动期复查异常：${describeError(error)}`);
      scheduleStartupRecheck();
    } finally {
      mutating = false;
    }
  };

  const read = await readSettingsAtStartup();
  if (!read.ok) {
    // 读不到 Alma 设置时不监听端口；若只是 API 还没就绪，后台复查会补上对齐（见下方 scheduleStartupRecheck）。
    state.onEnableFailure(STATUS_TEXT_SETTINGS_UNREADABLE);
    safeLog("warn", `激活时读不到 Alma 设置：${read.error}`);
    startupPending = true;
  } else {
    await applyStartupSettings(read.settings);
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

  // 启动期没读到 Alma 设置（多半是 Alma 的 HTTP API 还没监听起来）：后台有界复查，
  // 读到后补上同一套启动对齐。状态栏/面板/命令已注册好，复查成功时它们都能被刷新到。
  if (startupPending) scheduleStartupRecheck();

  // -------------------------------------------------------------------------
  // dispose：先恢复设置再关端口，整段耗时收在 DISPOSE_BUDGET_MS 内
  // -------------------------------------------------------------------------

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    // 先停掉启动期的后台复查，免得它在释放过程中又去读设置或绑端口。
    stopStartupRecheck();
    // 中止在途的候选提取（超时 8 秒，别把 dispose 拖过预算）。
    suggestRunner.abort();
    const deadline = Date.now() + disposeBudgetMs;
    const remaining = () => Math.max(0, deadline - Date.now());
    const budgetFor = (cap: number) => Math.max(1, Math.min(cap, remaining()));

    // 1-2. 当前全局设置仍指向本插件时恢复快照（超时按剩余预算收紧，失败记日志后继续）。
    // 这里不清空快照：dispose 不改 featureEnabled，插件刷新后 activate 会重新对齐（快照要继续留着），
    // 用户「停用插件后再重新启用」时，停用命令还得靠它恢复原设置。
    try {
      const latest = await readSettings(budgetFor(settingsTimeoutMs));
      if ((latest.ok && isLocalPointer(latest.settings, localBaseUrl)) || !latest.ok) {
        const restored = await restoreFromSnapshot(budgetFor(settingsTimeoutMs));
        if (!restored.ok) safeLog("warn", `dispose 恢复设置失败：${restored.error ?? "未知原因"}`);
      }
    } catch (error) {
      safeLog("warn", `dispose 恢复设置异常：${describeError(error)}`);
    }
    // 3-4. 关端口：close → closeIdleConnections → 等在途（受剩余预算约束）→ closeAllConnections
    try {
      await server.stop({ budgetMs: Math.max(200, remaining()) });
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
