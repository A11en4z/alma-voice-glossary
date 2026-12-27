// 上游客户端纯逻辑：端点覆盖、baseUrl 拼接、音频格式与 WAV 头、请求体、响应文本提取、语言、usage、错误摘要、调用分类。
import assert from "node:assert/strict";
import test from "node:test";

import {
  buildFallbackBody,
  buildPrimaryBody,
  buildSilentWav,
  callUpstream,
  canonicalMime,
  detectAudioFormat,
  extractLanguage,
  extractText,
  extractUsage,
  joinSegments,
  parseWavHeader,
  resolveLanguage,
  resolveTranscriptionUrl,
  resolveUpstreamEndpoint,
  summarizeHttpError,
  wavAudioMs,
} from "../plugin/upstream.ts";
import {
  MODEL_FALLBACK,
  MODEL_PRIMARY,
  SUGGEST_PATH,
  SUGGEST_URL,
  UPSTREAM_PATH,
  UPSTREAM_URL,
} from "../plugin/constants.ts";

// ---------------------------------------------------------------------------
// 端点覆盖与 baseUrl 拼接
// ---------------------------------------------------------------------------

test("resolveUpstreamEndpoint：未设置时用百炼北京端点，回环桩覆盖生效，其他值被忽略", () => {
  assert.deepEqual(resolveUpstreamEndpoint({}), {
    url: UPSTREAM_URL,
    suggestUrl: SUGGEST_URL,
    label: "dashscope",
    ignoredReason: null,
  });

  // 覆盖生效时两条链路都把各自的标准路径接到裸 origin 后面，桩服务按路径与 model 区分
  const stub = resolveUpstreamEndpoint({ ALMA_VOICE_GLOSSARY_UPSTREAM: "http://127.0.0.1:23999" });
  assert.equal(stub.url, `http://127.0.0.1:23999${UPSTREAM_PATH}`);
  assert.equal(stub.suggestUrl, `http://127.0.0.1:23999${SUGGEST_PATH}`);
  assert.equal(stub.label, "stub");
  assert.equal(stub.ignoredReason, null);

  const localhost = resolveUpstreamEndpoint({ ALMA_VOICE_GLOSSARY_UPSTREAM: "http://localhost:23999" });
  assert.equal(localhost.label, "stub");
  assert.equal(localhost.url, `http://localhost:23999${UPSTREAM_PATH}`);
  assert.equal(localhost.suggestUrl, `http://localhost:23999${SUGGEST_PATH}`);

  for (const bad of ["https://example.com", "http://example.invalid:23999", "http://127.0.0.1:23999/path", "not a url"]) {
    const result = resolveUpstreamEndpoint({ ALMA_VOICE_GLOSSARY_UPSTREAM: bad });
    assert.equal(result.url, UPSTREAM_URL, `${bad} 应被忽略`);
    assert.equal(result.suggestUrl, SUGGEST_URL);
    assert.equal(result.label, "dashscope");
    assert.ok(result.ignoredReason, "被忽略时带上说明");
  }

  // 设了变量但值是空串或纯空白：按「不匹配回环规则」处理并带上说明，方便发现设错变量名
  for (const empty of ["", "   "]) {
    const result = resolveUpstreamEndpoint({ ALMA_VOICE_GLOSSARY_UPSTREAM: empty });
    assert.equal(result.url, UPSTREAM_URL);
    assert.equal(result.suggestUrl, SUGGEST_URL);
    assert.equal(result.label, "dashscope");
    assert.ok(result.ignoredReason, `空值 ${JSON.stringify(empty)} 也要给说明`);
  }
});

test("resolveTranscriptionUrl：去尾斜杠、已以 /audio/transcriptions 结尾则原样、非法返回 null", () => {
  assert.equal(resolveTranscriptionUrl("http://127.0.0.1:23901"), "http://127.0.0.1:23901/audio/transcriptions");
  assert.equal(resolveTranscriptionUrl("http://127.0.0.1:23901///"), "http://127.0.0.1:23901/audio/transcriptions");
  assert.equal(resolveTranscriptionUrl("http://127.0.0.1:23901/"), "http://127.0.0.1:23901/audio/transcriptions");
  assert.equal(
    resolveTranscriptionUrl("http://127.0.0.1:23901/audio/transcriptions"),
    "http://127.0.0.1:23901/audio/transcriptions",
  );
  assert.equal(
    resolveTranscriptionUrl("https://example.com/openai/v1/audio/transcriptions/"),
    "https://example.com/openai/v1/audio/transcriptions",
  );
  assert.equal(resolveTranscriptionUrl(""), null);
  assert.equal(resolveTranscriptionUrl(null), null);
  assert.equal(resolveTranscriptionUrl("127.0.0.1:23901"), null);
  assert.equal(resolveTranscriptionUrl("ftp://127.0.0.1/audio"), null);
});

// ---------------------------------------------------------------------------
// 音频：格式判定、WAV 头解析、audioMs
// ---------------------------------------------------------------------------

test("buildSilentWav + parseWavHeader：1 秒 16 kHz 单声道 16 bit 静音 WAV", () => {
  const wav = buildSilentWav(1000, 16000, 1);
  assert.equal(wav.length, 44 + 32000);
  const info = parseWavHeader(wav);
  assert.deepEqual(info, { audioFormat: 1, channels: 1, sampleRate: 16000, bitsPerSample: 16, dataBytes: 32000 });
  assert.equal(wavAudioMs(info), 1000);
});

test("wavAudioMs：9075 毫秒的 16 kHz 单声道 16 bit WAV 读出 9075", () => {
  const wav = buildSilentWav(9075, 16000, 1);
  const info = parseWavHeader(wav);
  assert.ok(info);
  assert.equal(wavAudioMs(info), 9075);

  const stereo = parseWavHeader(buildSilentWav(1000, 44100, 2));
  assert.equal(wavAudioMs(stereo), 1000);
  assert.equal(stereo?.sampleRate, 44100);
  assert.equal(stereo?.channels, 2);
});

test("parseWavHeader：跳过额外块、容忍 data 长度越界，非法输入返回 null", () => {
  const base = Buffer.from(buildSilentWav(500, 16000, 1));
  // 在 fmt 与 data 之间插入一个 LIST 块
  const listChunk = Buffer.alloc(8 + 6);
  listChunk.write("LIST", 0, "ascii");
  listChunk.writeUInt32LE(6, 4);
  const withList = Buffer.concat([base.subarray(0, 36), listChunk, base.subarray(36)]);
  const info = parseWavHeader(withList);
  assert.ok(info);
  assert.equal(info.sampleRate, 16000);
  assert.equal(wavAudioMs(info), 500);

  // data 块声明长度超出实际字节时按实际长度算
  const shortData = Buffer.from(withList);
  const dataIndex = shortData.indexOf("data");
  shortData.writeUInt32LE(0xffffffff, dataIndex + 4);
  const shortInfo = parseWavHeader(shortData);
  assert.ok(shortInfo);
  assert.equal(shortInfo.dataBytes, shortData.length - (dataIndex + 8));

  assert.equal(parseWavHeader(new Uint8Array(4)), null);
  assert.equal(parseWavHeader(Buffer.from("not a wav file at all")), null);
  assert.equal(parseWavHeader(Buffer.alloc(64)), null);
  assert.equal(wavAudioMs(null), null);
});

test("detectAudioFormat：RIFF/WAVE 优先，其次 mime，不支持返回 null", () => {
  const wav = buildSilentWav(100, 16000, 1);
  assert.equal(detectAudioFormat(wav, "audio/mpeg"), "wav");
  assert.equal(detectAudioFormat(Buffer.from("ID3xxxx"), "audio/mpeg"), "mp3");
  assert.equal(detectAudioFormat(Buffer.from("ID3xxxx"), "audio/mp3"), "mp3");
  assert.equal(detectAudioFormat(Buffer.from("OggSxxxx"), "audio/ogg"), "opus");
  assert.equal(detectAudioFormat(Buffer.from("OggSxxxx"), "audio/opus"), "opus");
  assert.equal(detectAudioFormat(Buffer.from("weird"), "application/octet-stream"), null);
  assert.equal(detectAudioFormat(Buffer.from("weird"), ""), null);
  assert.equal(canonicalMime("wav"), "audio/wav");
  assert.equal(canonicalMime("mp3"), "audio/mpeg");
  assert.equal(canonicalMime("opus"), "audio/ogg");
});

// ---------------------------------------------------------------------------
// 请求体
// ---------------------------------------------------------------------------

test("buildPrimaryBody：带热词与语言时的请求体形态", () => {
  const body = buildPrimaryBody({
    audioBase64: "QUJD",
    mime: "audio/wav",
    format: "wav",
    sampleRate: 16000,
    language: "zh",
    vocabulary: { Magpie: 4, 祺元: 50 },
  }) as any;
  assert.equal(body.model, MODEL_PRIMARY);
  const content = body.input.messages[0].content[0];
  assert.equal(body.input.messages[0].role, "user");
  assert.equal(content.type, "input_audio");
  assert.equal(content.input_audio.data, "data:audio/wav;base64,QUJD");
  assert.deepEqual(body.parameters, {
    format: "wav",
    sample_rate: "16000",
    language_hints: ["zh"],
    vocabulary: { Magpie: 4, 祺元: 50 },
  });
});

test("buildPrimaryBody：无热词、无语言时整字段省略；mp3 不带 sample_rate", () => {
  const body = buildPrimaryBody({
    audioBase64: "QUJD",
    mime: "audio/mpeg",
    format: "mp3",
    sampleRate: null,
    language: null,
    vocabulary: null,
  }) as any;
  assert.deepEqual(body.parameters, { format: "mp3" });
  assert.equal("vocabulary" in body.parameters, false);
  assert.equal("language_hints" in body.parameters, false);
  assert.equal("sample_rate" in body.parameters, false);

  const empty = buildPrimaryBody({
    audioBase64: "QUJD",
    mime: "audio/wav",
    format: "wav",
    sampleRate: 44100,
    language: "",
    vocabulary: {},
  }) as any;
  assert.equal("vocabulary" in empty.parameters, false);
  assert.equal("language_hints" in empty.parameters, false);
  assert.equal(empty.parameters.sample_rate, "44100");

  const noSampleRate = buildPrimaryBody({
    audioBase64: "QUJD",
    mime: "audio/wav",
    format: "wav",
    sampleRate: null,
    language: "zh",
    vocabulary: null,
  }) as any;
  assert.equal(noSampleRate.parameters.sample_rate, "16000", "WAV 头解析失败时回落到 16000");
});

test("buildFallbackBody：直连降级请求不带热词，enable_itn 为 false", () => {
  const body = buildFallbackBody({ audioBase64: "QUJD", mime: "audio/wav", language: "zh" }) as any;
  assert.equal(body.model, MODEL_FALLBACK);
  assert.equal(body.input.messages[0].content[0].audio, "data:audio/wav;base64,QUJD");
  assert.deepEqual(body.parameters, { asr_options: { enable_itn: false, language: "zh" } });
  assert.equal(JSON.stringify(body).includes("vocabulary"), false);

  const noLanguage = buildFallbackBody({ audioBase64: "QUJD", mime: "audio/wav", language: null }) as any;
  assert.deepEqual(noLanguage.parameters, { asr_options: { enable_itn: false } });
});

// ---------------------------------------------------------------------------
// 响应文本提取
// ---------------------------------------------------------------------------

test("extractText：优先 output.choices[0].message.content 数组拼接", () => {
  const payload = {
    output: {
      choices: [{ message: { content: [{ text: "你好" }, { text: "世界" }] } }],
      text: "不该取到这里",
    },
  };
  assert.equal(extractText(payload), "你好世界");
});

test("extractText：content 数组每段先 trim，段间按中日韩规则决定是否插空格", () => {
  assert.equal(
    extractText({ output: { choices: [{ message: { content: [{ text: " Hello " }, { text: " world " }] } }] } }),
    "Hello world",
  );
  assert.equal(
    extractText({ output: { choices: [{ message: { content: [{ text: " 你好" }, { text: " 世界 " }] } }] } }),
    "你好世界",
  );
  assert.equal(
    extractText({ output: { choices: [{ message: { content: [{ text: "第一条" }, { text: "two" }, { text: "第三条" }] } }] } }),
    "第一条two第三条",
  );
});

test("extractText：其次 output.text 字符串（主链路真实响应）", () => {
  const payload = {
    output: {
      text: "帮我核对一下 Magpie 和 Alma 的配置",
      sentence: { sentence_id: 1, text: "帮我核对一下 Magpie 和 Alma 的配置", sentence_end: true },
    },
  };
  assert.equal(extractText(payload), "帮我核对一下 Magpie 和 Alma 的配置");
});

test("extractText：output.sentence 对象取 text，数组按 jG 规则拼接", () => {
  assert.equal(extractText({ output: { sentence: { text: "对象兜底" } } }), "对象兜底");
  assert.equal(
    extractText({
      output: { sentence: [{ text: " 你好" }, { text: "世界 " }, { text: "" }] },
    }),
    "你好世界",
  );
  assert.equal(
    extractText({
      output: { sentence: [{ text: "一条" }, { text: "two" }, { text: "三条" }] },
    }),
    "一条two三条",
  );
});

test("extractText：空内容、缺字段、空文本都返回空字符串", () => {
  assert.equal(extractText({ output: {} }), "");
  assert.equal(extractText({ output: { choices: [{ message: { content: [] } }] } }), "");
  assert.equal(extractText({ output: { text: "" } }), "");
  assert.equal(extractText({}), "");
  assert.equal(extractText(null), "");
  assert.equal(extractText("nope"), "");
});

test("joinSegments：中日韩字符相邻不插空格，其他情况插一个空格", () => {
  assert.equal(joinSegments(["你好", "世界"]), "你好世界");
  assert.equal(joinSegments(["hello", "world"]), "hello world");
  assert.equal(joinSegments(["Alma", "的配置"]), "Alma的配置");
  assert.equal(joinSegments(["  前后  ", "", "  "]), "前后");
  assert.equal(joinSegments(["one", "two", "three"]), "one two three");
});

// ---------------------------------------------------------------------------
// 语言与 usage
// ---------------------------------------------------------------------------

test("extractLanguage / resolveLanguage：降级链路取 annotations，主链路回填请求语言或 zh", () => {
  const fallbackPayload = {
    output: { choices: [{ message: { annotations: [{ emotion: "neutral", language: "zh", type: "audio_info" }] } }] },
  };
  assert.equal(extractLanguage(fallbackPayload), "zh");
  assert.equal(extractLanguage({ output: { text: "主链路没有 choices" } }), null);
  assert.equal(extractLanguage({ output: { choices: [{ message: { annotations: [{ language: "中文" }] } }] } }), null);

  assert.equal(resolveLanguage("zh", "en"), "zh");
  assert.equal(resolveLanguage(null, "zh"), "zh");
  assert.equal(resolveLanguage(null, "en-US"), "en-US");
  assert.equal(resolveLanguage(null, null), "zh");
  assert.equal(resolveLanguage("", ""), "zh");
});

test("extractUsage：主链路与降级链路的 token 字段，缺失时为 null", () => {
  const primary = extractUsage({ usage: { duration: 9, input_tokens: 923, output_tokens: 28, total_tokens: 951 } });
  assert.deepEqual(primary, { inputTokens: 923, outputTokens: 28, durationSeconds: 9, audioTokens: null });

  const fallback = extractUsage({
    usage: {
      audio_tokens: 226,
      input_tokens: 229,
      input_tokens_details: { audio_tokens: 226, text_tokens: 3 },
      output_tokens: 35,
      seconds: 9,
      total_tokens: 264,
    },
  });
  assert.deepEqual(fallback, { inputTokens: 229, outputTokens: 35, durationSeconds: 9, audioTokens: 226 });

  assert.equal(extractUsage({ output: {} }), null);
  assert.equal(extractUsage(null), null);
  assert.deepEqual(extractUsage({ usage: {} }), {
    inputTokens: null,
    outputTokens: null,
    durationSeconds: null,
    audioTokens: null,
  });
});

// ---------------------------------------------------------------------------
// 错误摘要与调用分类
// ---------------------------------------------------------------------------

test("summarizeHttpError：取 error / message / detail，纯文本回显，空体只有状态码", () => {
  assert.equal(summarizeHttpError(401, JSON.stringify({ error: { message: "Invalid API-key" } })), "HTTP 401 Invalid API-key");
  assert.equal(summarizeHttpError(400, JSON.stringify({ error: "bad request" })), "HTTP 400 bad request");
  assert.equal(
    summarizeHttpError(400, JSON.stringify({ request_id: "r1", code: "CLIENT_ERROR", message: "CLIENT_ERROR" })),
    "HTTP 400 CLIENT_ERROR",
  );
  assert.equal(summarizeHttpError(502, "upstream sent a bad gateway page"), "HTTP 502 upstream sent a bad gateway page");
  assert.equal(summarizeHttpError(500, ""), "HTTP 500");
  const long = summarizeHttpError(500, "x".repeat(500));
  assert.equal(long.length, 300);
});

function fakeFetch(handler: (url: string, init: RequestInit) => Promise<any>): typeof fetch {
  return (async (url: any, init: any) => handler(String(url), init)) as unknown as typeof fetch;
}

function jsonResponse(status: number, payload: unknown): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    },
    async text() {
      return JSON.stringify(payload);
    },
  };
}

test("callUpstream：200 返回文本、语言、usage、requestId；请求带 Bearer 与 JSON 头", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | null = null;
  const result = await callUpstream({
    url: "http://127.0.0.1:23999/x",
    apiKey: "test-key",
    body: { hello: 1 },
    signal: new AbortController().signal,
    fetchImpl: fakeFetch(async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return jsonResponse(200, {
        request_id: "req-1",
        output: { text: "命中五词", choices: [{ message: { annotations: [{ language: "zh" }] } }] },
        usage: { duration: 9, input_tokens: 923, output_tokens: 28 },
      });
    }),
  });
  assert.equal(seenUrl, "http://127.0.0.1:23999/x");
  assert.equal(seenInit?.method, "POST");
  assert.equal((seenInit?.headers as Record<string, string>).Authorization, "Bearer test-key");
  assert.equal((seenInit?.headers as Record<string, string>)["Content-Type"], "application/json");
  assert.equal(seenInit?.body, JSON.stringify({ hello: 1 }));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.text, "命中五词");
  assert.equal(result.language, "zh");
  assert.equal(result.usage?.inputTokens, 923);
  assert.equal(result.usage?.outputTokens, 28);
  assert.equal(result.requestId, "req-1");
});

test("callUpstream：非 2xx 归为 http 并带状态码与摘要，不抛错", async () => {
  const result = await callUpstream({
    url: "http://127.0.0.1:23999/x",
    apiKey: "k",
    body: {},
    signal: new AbortController().signal,
    fetchImpl: fakeFetch(async () => jsonResponse(401, { error: { message: "Invalid API-key" } })),
  });
  assert.deepEqual(result, { ok: false, kind: "http", status: 401, summary: "HTTP 401 Invalid API-key" });
});

test("callUpstream：网络错误归为 network，信号中止归为 aborted", async () => {
  const network = await callUpstream({
    url: "http://127.0.0.1:23999/x",
    apiKey: "k",
    body: {},
    signal: new AbortController().signal,
    fetchImpl: fakeFetch(async () => {
      throw new Error("fetch failed");
    }),
  });
  assert.equal(network.ok, false);
  if (network.ok) return;
  assert.equal(network.kind, "network");
  assert.equal(network.summary, "fetch failed");

  const controller = new AbortController();
  controller.abort("timeout");
  const aborted = await callUpstream({
    url: "http://127.0.0.1:23999/x",
    apiKey: "k",
    body: {},
    signal: controller.signal,
    fetchImpl: fakeFetch(async () => {
      throw new Error("The operation was aborted");
    }),
  });
  assert.equal(aborted.ok, false);
  if (aborted.ok) return;
  assert.equal(aborted.kind, "aborted");
});
