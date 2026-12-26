// 实测 3 结果汇总：读 results.jsonl 与原始响应，打印逐次记录、分组统计、响应结构与 400 原文。
// 用法：node analyze.mjs   （需要 %TEMP%\vg-spike3\ 下的 results.jsonl 与 raw/）
import fs from "node:fs";

const RESULTS = "C:/Users/17480/AppData/Local/Temp/vg-spike3/results.jsonl";
const RAW = "C:/Users/17480/AppData/Local/Temp/vg-spike3/raw";
const IN = 0.113 / 1e6;
const OUT = 0.382 / 1e6;
const SEC = 0.000032;

const recs = fs.readFileSync(RESULTS, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

console.log("=== ROWS ===");
for (const r of recs) {
  const u = r.usage;
  let cost = null;
  let basis = "";
  if (u && r.model === "qwen-audio-3.1-asr-flash") {
    cost = u.input_tokens * IN + u.output_tokens * OUT;
    basis = u.input_tokens + "in/" + u.output_tokens + "out";
  } else if (u && r.model === "qwen3-asr-flash") {
    cost = (u.seconds ?? 0) * SEC;
    basis = u.seconds + "s";
  }
  console.log(JSON.stringify({
    id: r.id, attempt: r.attempt, status: r.status, ms: r.ms, vocab: r.vocabKeys,
    hints: r.languageHints, hits: r.hitCount ?? null, bodyKB: Math.round(r.bodyBytes / 1024),
    basis, costUSD: cost === null ? null : Number(cost.toExponential(4)),
    text: r.text ?? null, errorBody: r.errorBody ?? null, networkError: r.networkError ?? null,
    hitDetail: r.hits ? Object.entries(r.hits).map(([k, v]) => k + (v.hit ? "OK" : "MISS" + (v.cands.length ? "(" + v.cands.join("/") + ")" : ""))).join(" ") : null,
  }));
}

console.log("=== GROUPS ===");
const groups = {};
for (const r of recs) {
  if (r.status !== 200) continue;
  const key = r.model + " | vocab=" + r.vocabKeys + (r.superTargets ? " super" : "") + (r.languageHints === false ? " nohints" : "");
  (groups[key] ||= []).push(r);
}
for (const [k, v] of Object.entries(groups)) {
  const ms = v.map((r) => r.ms).sort((a, b) => a - b);
  const med = ms.length % 2 ? ms[(ms.length - 1) / 2] : Math.round((ms[ms.length / 2 - 1] + ms[ms.length / 2]) / 2);
  console.log(k + " | n=" + v.length + " | ms min=" + ms[0] + " med=" + med + " max=" + ms[ms.length - 1] +
    " | hits=" + v.map((r) => r.hitCount).join(",") +
    " | usage=" + JSON.stringify(v[0].usage) +
    " | bodyKB=" + v.map((r) => Math.round(r.bodyBytes / 1024)).join(","));
}

console.log("=== PRIMARY RAW SHAPE ===");
const p = JSON.parse(fs.readFileSync(RAW + "/A-hw50-1-attempt1.json", "utf8"));
console.log("topKeys=" + Object.keys(p).join(","));
console.log("topTextEqualsOutputText=" + (p.text === p.output?.text));
console.log("topSentenceEqualsOutputSentence=" + (JSON.stringify(p.sentence) === JSON.stringify(p.output?.sentence)));
console.log("outputKeys=" + Object.keys(p.output).join(","));
console.log("sentenceKeys=" + Object.keys(p.output.sentence).join(","));
console.log("sentenceTextEqualsOutputText=" + (p.output.sentence.text === p.output.text));
console.log("sentenceMeta=" + JSON.stringify({
  id: p.output.sentence.sentence_id, begin: p.output.sentence.begin_time, end: p.output.sentence.end_time,
  channel: p.output.sentence.channel_id, end_flag: p.output.sentence.sentence_end, words: p.output.sentence.words.length,
}));
console.log("wordSample=" + JSON.stringify(p.output.sentence.words.slice(0, 3)));
console.log("usage=" + JSON.stringify(p.usage));

console.log("=== FALLBACK RAW ===");
console.log(fs.readFileSync(RAW + "/E-fallback-1-attempt1.json", "utf8"));

console.log("=== 400 RAW ===");
console.log(fs.readFileSync(RAW + "/D-badvocab-4b-array-attempt1.json", "utf8"));
