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

export const UPSTREAM_TIMEOUT_MS = 9000;
export const UPSTREAM_TIMEOUT_CAP_MS = 15000;
export const TOTAL_BUDGET_MS = 15000;
export const MIN_FALLBACK_BUDGET_MS = 3000;

export const SETTINGS_TIMEOUT_MS = 1500;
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

export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const PANEL_MAX_ENTRIES = 500;

export const DATA_DIR = path.join(os.homedir(), ".config", "alma", "voice-glossary");
export const GLOSSARY_DIR = DATA_DIR;
export const GLOSSARY_FILE = path.join(DATA_DIR, "glossary.json");
export const EXPORTS_DIR = path.join(DATA_DIR, "exports");
export const LOGS_DIR = path.join(DATA_DIR, "logs");
export const LOG_FILE = path.join(LOGS_DIR, "voice-glossary.log");

export const UPSTREAM_URL =
  "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation";
export const UPSTREAM_TEST_ENV = "ALMA_VOICE_GLOSSARY_UPSTREAM";
export const UPSTREAM_TEST_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;

export const MODEL_PRIMARY = "qwen-audio-3.1-asr-flash";
export const MODEL_FALLBACK = "qwen3-asr-flash";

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
export const STATUS_TEXT_PORT_BUSY = "端口 23901 被占用";
export const STATUS_TEXT_SETTINGS_UNREADABLE = "读不到 Alma 设置";
export const STATUS_TEXT_UPSTREAM_TIMEOUT = "上游超时";
export const STATUS_TEXT_BUSY = "本地服务繁忙";
export const STATUS_TEXT_AUDIO_TOO_LONG = "录音过长";
export const STATUS_TEXT_UNSUPPORTED_AUDIO = "不支持的音频格式";

export const SETTING_FEATURE_ENABLED = "featureEnabled";
export const SETTING_SNAPSHOT = "settingsSnapshot";
export const SETTING_LOCAL_TOKEN = "localToken";

export const PROTECTED_FIELDS = ["term", "weight", "superHot", "enabled"];
