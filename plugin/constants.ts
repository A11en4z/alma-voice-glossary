// 常量与路径。不含逻辑，不产生副作用（只有读环境变量与拼路径）。
// 路径一律用 node:os 的 homedir() 拼，插件源码里不出现 CommonJS 的目录变量（Alma 见到会生成包装文件）。
import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "voice-glossary";
export const HOST = "127.0.0.1";
export const PORT = 23901;

export const LOCAL_BASE_URL = `http://${HOST}:${PORT}`;
export const ALMA_PORT = process.env.ALMA_PORT ?? "23001";
export const ALMA_BASE_URL = `http://127.0.0.1:${ALMA_PORT}`;

export const MAX_BODY_BYTES = 25 * 1024 * 1024;
export const MAX_CONCURRENT = 2;
export const MAX_QUEUE = 4;

// 超时取默认档（客户端转写超时 T ≥ 20 秒）：单次上游超时 9000 毫秒，总预算 15000 毫秒。
// 设计里的按 T 分档表等桌面端量到 T 之后再收紧，单次超时任何情况下不超过 UPSTREAM_TIMEOUT_CAP_MS。
export const UPSTREAM_TIMEOUT_MS = 9000;
export const UPSTREAM_TIMEOUT_CAP_MS = 15000;
export const TOTAL_BUDGET_MS = 15000;
export const MIN_FALLBACK_BUDGET_MS = 3000;

export const SETTINGS_TIMEOUT_MS = 1500;

// 启动期读 /api/settings 的就绪等待。Alma 先起插件激活链、后把 HTTP API 监听起来，
// 所以重启后第一次读设置可能被拒（ECONNREFUSED）。激活里按短间隔有界重试，不无限阻塞激活链；
// 仍没读到就交给后台复查（每 2 秒一次，最多 15 次，dispose 时清掉）。
export const STARTUP_SETTINGS_WAIT_MS = 3000;
export const STARTUP_SETTINGS_ATTEMPT_TIMEOUT_MS = 1000;
export const STARTUP_SETTINGS_RETRY_MS = 200;
export const STARTUP_SETTINGS_RECHECK_MS = 2000;
export const STARTUP_SETTINGS_RECHECK_MAX = 15;

export const DISPOSE_BUDGET_MS = 4000;
export const DISPOSE_INFLIGHT_MS = 2000;
export const SERVER_KEEP_ALIVE_TIMEOUT_MS = 5000;
export const SERVER_HEADERS_TIMEOUT_MS = 10000;
export const ENABLE_CHECK_WAV_MS = 1000;
export const DRAIN_POLL_MS = 20;

export const MAX_HOTWORDS = 2000;
export const MAX_SUPER_HOTWORDS = 50;
export const SUPER_WEIGHT = 50;

export const TERM_MAX_CHARS = 15;
export const TERM_MAX_ASCII_SEGMENTS = 7;
export const WEIGHT_MIN = 1;
export const WEIGHT_MAX = 5;
export const DEFAULT_WEIGHT = 4;

// v2：易听成写法与候选词
export const HEARD_MAX_PER_TERM = 8;
export const NOTE_MAX_CHARS = 60;

export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const PANEL_MAX_ENTRIES = 500;

export const GLOSSARY_DIR = path.join(os.homedir(), ".config", "alma", "voice-glossary");
export const DATA_DIR = GLOSSARY_DIR;
export const GLOSSARY_FILE = path.join(GLOSSARY_DIR, "glossary.json");
export const CANDIDATES_FILE = path.join(GLOSSARY_DIR, "candidates.json");
export const DISMISSED_FILE = path.join(GLOSSARY_DIR, "glossary-dismissed.json");
export const EXPORTS_DIR = path.join(GLOSSARY_DIR, "exports");
export const LOGS_DIR = path.join(GLOSSARY_DIR, "logs");
export const LOG_FILE = path.join(LOGS_DIR, "voice-glossary.log");

const DASHSCOPE_HOST = "https://dashscope.aliyuncs.com";
/** 识别端点与文本生成端点的路径；桩上游按路径区分两条链路，覆盖时把路径接到裸 origin 后面。 */
export const UPSTREAM_PATH = "/api/v1/services/aigc/multimodal-generation/generation";
export const SUGGEST_PATH = "/api/v1/services/aigc/text-generation/generation";
export const UPSTREAM_URL = `${DASHSCOPE_HOST}${UPSTREAM_PATH}`;
export const SUGGEST_URL = `${DASHSCOPE_HOST}${SUGGEST_PATH}`;
export const UPSTREAM_TEST_ENV = "ALMA_VOICE_GLOSSARY_UPSTREAM";
export const UPSTREAM_TEST_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;

export const MODEL_PRIMARY = "qwen-audio-3.1-asr-flash";
export const MODEL_FALLBACK = "qwen3-asr-flash";

// 候选词提取（百炼文本生成端点，与识别端点同账号、同密钥、同 region）
// 2026-12-27 实测：qwen-turbo 在该账号返回 404 Model not exist；qwen-flash（0.70 秒）与 qwen-plus（1.45 秒）可用。
export const SUGGEST_MODEL = "qwen-flash";
export const SUGGEST_TIMEOUT_MS = 8000;
export const SUGGEST_TEXT_MAX_CHARS = 2000;
export const SUGGEST_TERMS_MAX = 200;
export const SUGGEST_TERM_NOTE_MAX_CHARS = 30;
export const SUGGEST_MAX_PER_RUN = 5;
export const CANDIDATES_MAX = 200;
/** 候选出现在面板的最小出现次数；`heard` 非空（只可能是词库术语的错写）的候选不受它限制。 */
export const CANDIDATE_MIN_COUNT = 3;

export const STATUS_BAR_ID = "voice-glossary-status";
export const PANEL_ID = "glossary";

export const STATUS_TEXT = {
  off: "未启用",
  enhanced: "术语库增强",
  fallback: "直连降级（无热词）",
  errorPrefix: "错误：",
} as const;

export const STATUS_TEXT_GLOSSARY_CORRUPT = "术语库文件损坏";
export const STATUS_TEXT_NO_KEY = "未配置百炼密钥";
/** 端口冲突文案。生产固定 PORT=23901，单测注入别的端口时用它生成同一格式的文案。 */
export function portBusyText(port: number = PORT): string {
  return `端口 ${port} 被占用`;
}
export const STATUS_TEXT_SETTINGS_UNREADABLE = "读不到 Alma 设置";
export const STATUS_TEXT_UPSTREAM_TIMEOUT = "上游超时";
export const STATUS_TEXT_BUSY = "本地服务繁忙";
export const STATUS_TEXT_AUDIO_TOO_LONG = "录音过长";
export const STATUS_TEXT_UNSUPPORTED_AUDIO = "不支持的音频格式";

export const SETTING_FEATURE_ENABLED = "featureEnabled";
export const SETTING_SNAPSHOT = "settingsSnapshot";
export const SETTING_LOCAL_TOKEN = "localToken";
export const SETTING_SUGGEST_ENABLED = "suggestEnabled";
export const SETTING_HEARD_FIX_ENABLED = "heardFixEnabled";
