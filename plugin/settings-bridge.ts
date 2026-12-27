// 设置桥：GET / PUT /api/settings、快照保存与恢复、脏指向判定、密钥读取。
// 不做业务判断（启用/停用流程在 main.ts）。快照只写插件私有设置，不进日志、不进仓库。
import { ALMA_BASE_URL, HOST, LOCAL_BASE_URL, PORT, SETTINGS_TIMEOUT_MS } from "./constants.ts";
import { describeError } from "./upstream.ts";

export type AlmaSettings = Record<string, unknown>;

export type SettingsSnapshot = {
  /** 启用前的 whisper 子树。 */
  whisper: Record<string, unknown> | null;
  /** 启用前的 speechProviders['openai-compatible'] 原对象；原对象不存在时为 null。 */
  openaiCompatible: Record<string, unknown> | null;
  capturedAt: string;
};

export type SettingsRead = { ok: true; settings: AlmaSettings } | { ok: false; status?: number; error: string };
export type SettingsWrite = { ok: true; status: number } | { ok: false; status?: number; error: string };

export const OPENAI_COMPATIBLE_KEY = "openai-compatible";
export const DASHSCOPE_KEY = "dashscope";
export const AI_PROVIDER = "openai-compatible";
export const ORIGINAL_PROVIDER = "dashscope";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function whisperOf(settings: AlmaSettings | null | undefined): Record<string, unknown> | null {
  if (!isPlainObject(settings)) return null;
  const whisper = settings.whisper;
  return isPlainObject(whisper) ? whisper : null;
}

function providersOf(settings: AlmaSettings | null | undefined): Record<string, unknown> | null {
  if (!isPlainObject(settings)) return null;
  const providers = settings.speechProviders;
  return isPlainObject(providers) ? providers : null;
}

export function openAiCompatibleOf(settings: AlmaSettings | null | undefined): unknown {
  const providers = providersOf(settings);
  return providers ? providers[OPENAI_COMPATIBLE_KEY] : undefined;
}

// ---------------------------------------------------------------------------
// 本地 token 相关的指向判定
// ---------------------------------------------------------------------------

/** 本插件本地服务的等价写法（127.0.0.1 与 localhost 两种主机名）。 */
function localHostVariants(localBaseUrl: string): string[] {
  const normalized = localBaseUrl.trim().replace(/\/+$/, "").toLowerCase();
  const match = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)$/.exec(normalized);
  if (match) return [`http://127.0.0.1:${match[2]}`, `http://localhost:${match[2]}`];
  return [normalized];
}

/** baseUrl 是否指向本插件的本地服务（去尾斜杠、去 /audio/transcriptions 后比对）。 */
export function pointsAtLocal(baseUrl: unknown, localBaseUrl: string = LOCAL_BASE_URL): boolean {
  if (typeof baseUrl !== "string") return false;
  const normalized = baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/audio\/transcriptions$/i, "")
    .toLowerCase();
  if (normalized === "") return false;
  return localHostVariants(localBaseUrl).includes(normalized);
}

/** 全局设置是否指向本插件：whisper.provider 是 openai-compatible 且 baseUrl 指向本端口。 */
export function isLocalPointer(settings: AlmaSettings | null | undefined, localBaseUrl: string = LOCAL_BASE_URL): boolean {
  const whisper = whisperOf(settings);
  if (!whisper || whisper.provider !== AI_PROVIDER) return false;
  const oc = openAiCompatibleOf(settings);
  return isPlainObject(oc) && pointsAtLocal(oc.baseUrl, localBaseUrl);
}

// ---------------------------------------------------------------------------
// 读写 /api/settings
// ---------------------------------------------------------------------------

export async function readAlmaSettings(
  fetchImpl: typeof fetch = fetch,
  baseUrl: string = ALMA_BASE_URL,
  timeoutMs: number = SETTINGS_TIMEOUT_MS,
): Promise<SettingsRead> {
  try {
    const response = await fetchImpl(`${baseUrl}/api/settings`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, status: response.status, error: `HTTP ${response.status}` };
    const json: unknown = await response.json();
    if (!isPlainObject(json)) return { ok: false, error: "设置响应不是对象" };
    return { ok: true, settings: json };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

export async function writeAlmaSettings(
  patch: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  baseUrl: string = ALMA_BASE_URL,
  timeoutMs: number = SETTINGS_TIMEOUT_MS,
): Promise<SettingsWrite> {
  try {
    const response = await fetchImpl(`${baseUrl}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, status: response.status, error: `HTTP ${response.status}` };
    return { ok: true, status: response.status };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

// ---------------------------------------------------------------------------
// 快照
// ---------------------------------------------------------------------------

/**
 * 快照内容是启用前的 whisper 子树与 speechProviders['openai-compatible'] 原对象。
 * 原对象存在时补齐 baseUrl 与 apiKey 的 null 占位，这样恢复时能把插件写入的值覆盖回 null
 * （PUT /api/settings 是深合并，只能覆盖键、不能删键）。
 */
export function captureSnapshot(settings: AlmaSettings, now: Date = new Date()): SettingsSnapshot {
  const whisper = whisperOf(settings);
  const oc = openAiCompatibleOf(settings);
  return {
    whisper: whisper ? { ...whisper } : null,
    openaiCompatible: isPlainObject(oc) ? { ...oc, baseUrl: oc.baseUrl ?? null, apiKey: oc.apiKey ?? null } : null,
    capturedAt: now.toISOString(),
  };
}

/** 恢复补丁：whisper 子树整体写回，openai-compatible 写回原对象或 null。快照缺 whisper 时返回 null。 */
export function buildRestorePatch(snapshot: SettingsSnapshot | null | undefined): Record<string, unknown> | null {
  if (!snapshot || !isPlainObject(snapshot.whisper)) return null;
  return {
    whisper: { ...snapshot.whisper },
    speechProviders: { [OPENAI_COMPATIBLE_KEY]: snapshot.openaiCompatible ?? null },
  };
}

/** 启用补丁：只写 provider 与 openai-compatible 的 baseUrl / apiKey，深合并保留其他键。 */
export function buildEnablePatch(localToken: string, localBaseUrl: string = LOCAL_BASE_URL): Record<string, unknown> {
  return {
    whisper: { provider: AI_PROVIDER },
    speechProviders: {
      [OPENAI_COMPATIBLE_KEY]: { baseUrl: localBaseUrl, apiKey: localToken },
    },
  };
}

export function verifyEnableSettings(
  settings: AlmaSettings,
  localToken: string,
  localBaseUrl: string = LOCAL_BASE_URL,
): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const whisper = whisperOf(settings);
  if (!whisper || whisper.provider !== AI_PROVIDER) problems.push("whisper.provider");
  const oc = openAiCompatibleOf(settings);
  if (!isPlainObject(oc)) {
    problems.push("speechProviders.openai-compatible");
  } else {
    if (!pointsAtLocal(oc.baseUrl, localBaseUrl)) problems.push("speechProviders.openai-compatible.baseUrl");
    if (oc.apiKey !== localToken) problems.push("speechProviders.openai-compatible.apiKey");
  }
  return { ok: problems.length === 0, problems };
}

/**
 * 百炼密钥：环境变量 DASHSCOPE_API_KEY 优先，其次 speechProviders.dashscope.apiKey。
 * 只返回给调用方放进内存，调用方不得写入日志、响应或文件。
 */
export function readApiKey(
  settings: AlmaSettings | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const fromEnv = (env?.DASHSCOPE_API_KEY ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  const providers = providersOf(settings);
  const dashscope = providers?.[DASHSCOPE_KEY];
  if (!isPlainObject(dashscope)) return null;
  const key = dashscope.apiKey;
  if (typeof key !== "string") return null;
  const trimmed = key.trim();
  return trimmed !== "" ? trimmed : null;
}

/** 供面板/日志显示用的本地服务基址（不含 token）。 */
export const LOCAL_ENDPOINT = `http://${HOST}:${PORT}`;
