// 实测 3 探针：向百炼识别端点发真实请求，记录响应结构、usage、耗时与目标词命中。
// 密钥只在进程内存里使用：优先读环境变量 DASHSCOPE_API_KEY，其次读本机 Alma 设置接口。
// 任何输出、结果文件都不写密钥、请求头与音频字节。
// 用法：node probe.mjs <plan>   plan 取值见 plan()
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENDPOINT = "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation";
const PRIMARY = "qwen-audio-3.1-asr-flash";
const FALLBACK = "qwen3-asr-flash";
const AUDIO = path.join(HERE, "T1.wav");
const RESULTS = process.env.SPIKE3_RESULTS || "C:/Users/17480/AppData/Local/Temp/vg-spike3/results.jsonl";
const RAW_DIR = process.env.SPIKE3_RAW_DIR || "C:/Users/17480/AppData/Local/Temp/vg-spike3/raw";
const MAX_CALLS = 25;
const TARGETS = ["Magpie", "Alma", "祺元", "洛柯", "璇枢"];

async function getKey() {
  if (process.env.DASHSCOPE_API_KEY && process.env.DASHSCOPE_API_KEY.trim()) {
    return process.env.DASHSCOPE_API_KEY.trim();
  }
  const r = await fetch("http://127.0.0.1:23001/api/settings");
  const j = await r.json();
  const k = j?.speechProviders?.dashscope?.apiKey;
  if (!k) throw new Error("no dashscope key available");
  return k;
}

function readWavInfo(file) {
  const buf = fs.readFileSync(file);
  let off = 12;
  let fmt = null;
  let dataBytes = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") {
      fmt = {
        audioFormat: buf.readUInt16LE(off + 8),
        channels: buf.readUInt16LE(off + 10),
        sampleRate: buf.readUInt32LE(off + 12),
        bitsPerSample: buf.readUInt16LE(off + 22),
      };
    } else if (id === "data") {
      dataBytes = size;
      break;
    }
    off += 8 + size + (size % 2);
  }
  const durationMs = fmt && dataBytes ? Math.round((dataBytes / (fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8))) * 1000) : null;
  return { bytes: buf.length, ...fmt, dataBytes, durationMs };
}

function isCjk(ch) {
  return /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/.test(ch);
}

function joinSegments(segs) {
  let out = "";
  for (const raw of segs) {
    const t = String(raw ?? "").trim();
    if (!t) continue;
    if (!out) { out = t; continue; }
    const prev = out[out.length - 1];
    out += isCjk(prev) || isCjk(t[0]) ? t : " " + t;
  }
  return out;
}

function extractText(j) {
  const out = j?.output;
  const shape = {
    topLevelKeys: Object.keys(j ?? {}),
    topLevelSentenceType: j?.sentence === undefined ? "absent" : Array.isArray(j.sentence) ? "array" : typeof j.sentence,
    topLevelTextType: j?.text === undefined ? "absent" : typeof j.text,
    sentenceText: out?.sentence && !Array.isArray(out.sentence) && typeof out.sentence === "object" ? out.sentence.text ?? null : null,
    sentenceWordsCount: out?.sentence && Array.isArray(out.sentence.words) ? out.sentence.words.length : null,
    outputKeys: out ? Object.keys(out) : null,
    sentenceType: out?.sentence === undefined ? "absent" : Array.isArray(out.sentence) ? "array" : typeof out.sentence,
    sentenceKeys: out?.sentence && !Array.isArray(out.sentence) && typeof out.sentence === "object" ? Object.keys(out.sentence) : null,
    sentenceLen: Array.isArray(out?.sentence) ? out.sentence.length : null,
    hasChoices: Array.isArray(out?.choices) ? out.choices.length : null,
    choicesContentType: out?.choices?.[0]?.message?.content === undefined ? "absent" : Array.isArray(out.choices[0].message.content) ? "array" : typeof out.choices[0].message.content,
    annotations: out?.choices?.[0]?.message?.annotations ?? null,
    textType: out?.text === undefined ? "absent" : typeof out.text,
  };
  let segments = null;
  let textPath = null;
  let text = "";
  const c = out?.choices?.[0]?.message?.content;
  if (Array.isArray(c)) {
    segments = c.map((s) => (typeof s === "string" ? s : s?.text ?? ""));
    textPath = "output.choices[0].message.content[].text";
  } else if (typeof out?.text === "string") {
    segments = [out.text];
    textPath = "output.text";
  } else if (Array.isArray(out?.sentence)) {
    segments = out.sentence.map((s) => (typeof s === "string" ? s : s?.text ?? ""));
    textPath = "output.sentence[].text";
  } else if (out?.sentence && typeof out.sentence === "object" && typeof out.sentence.text === "string") {
    segments = [out.sentence.text];
    textPath = "output.sentence.text";
  }
  if (segments) text = joinSegments(segments);
  return { text, textPath, segments, shape };
}

function probeVariants(text) {
  const res = {};
  for (const t of TARGETS) {
    const hit = text.includes(t);
    const cands = [];
    if (!hit) {
      if (/^[\x20-\x7e]+$/.test(t)) {
        const stem = t.slice(0, 3).toLowerCase();
        const lower = text.toLowerCase();
        let idx = lower.indexOf(stem);
        while (idx >= 0 && cands.length < 4) {
          cands.push(text.slice(Math.max(0, idx - 2), idx + t.length + 3));
          idx = lower.indexOf(stem, idx + 1);
        }
      } else {
        const second = t[1];
        let idx = text.indexOf(second);
        while (idx >= 0 && cands.length < 4) {
          cands.push(text.slice(Math.max(0, idx - 2), idx + 3));
          idx = text.indexOf(second, idx + 1);
        }
      }
    }
    res[t] = { hit, cands };
  }
  return res;
}

function plan(name) {
  const prim = (id, vocab, extra = {}) => ({ id, model: PRIMARY, vocab, hints: true, ...extra });
  switch (name) {
    case "probe": return [prim("A-hw0-1", null)];
    case "matrix0": return [prim("A-hw0-2", null), prim("A-hw0-3", null)];
    case "matrix50": return [1, 2, 3].map((n) => prim("A-hw50-" + n, "vocab-50.json"));
    case "matrix200": return [1, 2, 3].map((n) => prim("A-hw200-" + n, "vocab-200.json"));
    case "matrix500": return [1, 2, 3].map((n) => prim("A-hw500-" + n, "vocab-500.json"));
    case "super200": return [prim("B-hw200-super", "vocab-200.json", { superTargets: true })];
    case "nohints200": return [prim("C-hw200-nohints", "vocab-200.json", { hints: false })];
    case "bad": return [prim("D-badvocab-1", "BAD")];
    case "bad2": return [prim("D-badvocab-2", "BAD2")];
    case "bad3": return [prim("D-badvocab-3-2001", "BAD3")];
    case "bad4": return [prim("D-badvocab-4-array", "BAD4")];
    case "bad4b": return [prim("D-badvocab-4b-array", "BAD4")];
    case "bad5": return [prim("D-badvocab-5-strweight", "BAD5")];
    case "tail": return [prim("G-hw2000-tail", "TAIL")];
    case "fallback": return [1, 2, 3].map((n) => ({ id: "E-fallback-" + n, model: FALLBACK, vocab: null, hints: false }));
    case "big2000": return [prim("F-hw2000-1", "vocab-2000.json")];
    default: throw new Error("unknown plan " + name);
  }
}

function loadVocab(spec) {
  if (!spec.vocab) return null;
  if (spec.vocab === "BAD") {
    return { "这是一个明显超出十五字符上限的热词词条": 4, "Magpie": 4 };
  }
  if (spec.vocab === "BAD2") {
    return { "Magpie": 100, "Alma": 0 };
  }
  if (spec.vocab === "BAD3") {
    const obj = JSON.parse(fs.readFileSync(path.join(HERE, "vocab-2000.json"), "utf8"));
    obj["额外补充词条"] = 4;
    return obj;
  }
  if (spec.vocab === "BAD4") {
    return ["Magpie", "Alma"];
  }
  if (spec.vocab === "BAD5") {
    return { "Magpie": "4", "Alma": 4 };
  }
  if (spec.vocab === "TAIL") {
    const obj = JSON.parse(fs.readFileSync(path.join(HERE, "vocab-2000.json"), "utf8"));
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (!TARGETS.includes(k)) out[k] = v;
    }
    for (const t of TARGETS) out[t] = 4;
    return out;
  }
  const obj = JSON.parse(fs.readFileSync(path.join(HERE, spec.vocab), "utf8"));
  if (spec.superTargets) {
    for (const t of TARGETS) obj[t] = 50;
  }
  return obj;
}

function buildBody(spec, b64, vocabObj) {
  const dataUrl = "data:audio/wav;base64," + b64;
  if (spec.model === FALLBACK) {
    return {
      model: FALLBACK,
      input: { messages: [{ role: "user", content: [{ audio: dataUrl }] }] },
      parameters: { asr_options: { enable_itn: false, language: "zh" } },
    };
  }
  const parameters = { format: "wav", sample_rate: "16000" };
  if (spec.hints) parameters.language_hints = ["zh"];
  if (vocabObj) parameters.vocabulary = vocabObj;
  return {
    model: PRIMARY,
    input: { messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: dataUrl } }] }] },
    parameters,
  };
}

function countCalls() {
  if (!fs.existsSync(RESULTS)) return 0;
  return fs.readFileSync(RESULTS, "utf8").split("\n").filter((l) => l.trim()).length;
}

async function oneCall(spec, key, b64, audioInfo, attempt) {
  const vocabObj = loadVocab(spec);
  const body = buildBody(spec, b64, vocabObj);
  const bodyStr = JSON.stringify(body);
  const rec = {
    id: spec.id,
    attempt,
    model: spec.model,
    vocabFile: spec.vocab,
    vocabKeys: vocabObj ? Object.keys(vocabObj).length : 0,
    superTargets: !!spec.superTargets,
    languageHints: spec.model === PRIMARY ? spec.hints : null,
    bodyBytes: Buffer.byteLength(bodyStr, "utf8"),
    base64Chars: b64.length,
    audioBytes: audioInfo.bytes,
    audioMs: audioInfo.durationMs,
    ts: new Date().toISOString(),
  };
  const t0 = performance.now();
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: bodyStr,
      signal: AbortSignal.timeout(30000),
    });
    const bodyText = await res.text();
    fs.mkdirSync(RAW_DIR, { recursive: true });
    fs.writeFileSync(path.join(RAW_DIR, rec.id + "-attempt" + attempt + ".json"), bodyText, "utf8");
    rec.ms = Math.round(performance.now() - t0);
    rec.status = res.status;
    rec.ok = res.ok;
    let j = null;
    try { j = JSON.parse(bodyText); } catch { j = null; }
    if (j) {
      rec.responseKeys = Object.keys(j);
      rec.requestId = j.request_id ?? null;
      rec.code = j.code ?? null;
      rec.message = j.message ?? null;
      try {
        const ex = extractText(j);
        rec.textPath = ex.textPath;
        rec.text = ex.text;
        rec.segments = ex.segments;
        rec.shape = ex.shape;
      } catch (e) {
        rec.extractError = String(e?.message ?? e).slice(0, 200);
      }
      rec.usage = j.usage ?? null;
      rec.usageKeys = j.usage ? Object.keys(j.usage) : null;
      if (typeof rec.text === "string") {
        rec.hits = probeVariants(rec.text);
        rec.hitCount = TARGETS.filter((t) => rec.hits[t].hit).length;
      }
    } else {
      rec.rawBody = bodyText.slice(0, 2000);
    }
    if (!res.ok) rec.errorBody = bodyText.slice(0, 4000);
  } catch (e) {
    rec.ms = Math.round(performance.now() - t0);
    if (rec.status === undefined) { rec.status = null; rec.ok = false; }
    rec.networkError = String(e?.message ?? e).slice(0, 300);
  }
  return rec;
}

async function main() {
  const planName = process.argv[2];
  if (!planName) throw new Error("usage: node probe.mjs <plan>");
  const specs = plan(planName);
  const audioInfo = readWavInfo(AUDIO);
  const b64 = fs.readFileSync(AUDIO).toString("base64");
  const key = await getKey();
  fs.mkdirSync(path.dirname(RESULTS), { recursive: true });

  for (const spec of specs) {
    const before = countCalls();
    if (before >= MAX_CALLS) {
      console.log("ABORT call cap reached: " + before);
      break;
    }
    let rec = await oneCall(spec, key, b64, audioInfo, 1);
    if (rec.networkError && before + 1 < MAX_CALLS) {
      fs.appendFileSync(RESULTS, JSON.stringify(rec) + "\n", "utf8");
      console.log("RETRY " + spec.id + " after network error: " + rec.networkError);
      rec = await oneCall(spec, key, b64, audioInfo, 2);
    }
    fs.appendFileSync(RESULTS, JSON.stringify(rec) + "\n", "utf8");
    const total = countCalls();
    console.log(
      [
        "id=" + rec.id,
        "attempt=" + rec.attempt,
        "status=" + rec.status,
        "ms=" + rec.ms,
        "vocab=" + rec.vocabKeys,
        "hits=" + (rec.hitCount ?? "n/a"),
        "path=" + (rec.textPath ?? "none"),
        "usage=" + (rec.usage ? JSON.stringify(rec.usage) : "none"),
        "calls=" + total,
      ].join(" | ")
    );
    console.log("TEXT[" + rec.id + "]= " + (rec.text ?? rec.errorBody ?? rec.networkError ?? ""));
  }
}

main().catch((e) => {
  console.error("FATAL " + String(e?.message ?? e));
  process.exit(1);
});
