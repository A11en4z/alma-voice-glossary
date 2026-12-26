import fs from "node:fs";
const recs = fs.readFileSync("C:/Users/17480/AppData/Local/Temp/vg-spike3/results.jsonl","utf8").split("\n").filter(l=>l.trim()).map(l=>JSON.parse(l));
const IN=0.113/1e6, OUT=0.382/1e6, SEC=0.000032, RATE=7.1;
let total=0, billed=0, n=0;
for (const r of recs){
  n++;
  const u=r.usage;
  if(!u) continue;
  let c = r.model==="qwen3-asr-flash" ? (u.seconds??0)*SEC : u.input_tokens*IN + u.output_tokens*OUT;
  total+=c; billed++;
}
console.log("calls="+n+" billed="+billed+" totalUSD="+total.toFixed(8)+" totalCNY="+(total*RATE).toFixed(6));
const ts=recs.map(r=>r.ts).sort();
console.log("first="+ts[0]+" last="+ts[ts.length-1]);
// 10s 估算
const base=114, perSec=114/9.075, outBase=28, outPerSec=28/9.075;
const vocabTok={0:0,50:201,200:809,500:2108,2000:2147};
for (const [k,v] of Object.entries(vocabTok)){
  const inTok=Math.round(perSec*10+v), outTok=Math.round(outPerSec*10);
  const c=inTok*IN+outTok*OUT;
  console.log("10s hw"+k+": in="+inTok+" out="+outTok+" usd="+c.toFixed(8)+" cny="+(c*RATE).toFixed(6));
}
const fb=10*SEC;
console.log("10s fallback: usd="+fb.toFixed(8)+" cny="+(fb*RATE).toFixed(6));
// 每 1000 次（10 秒、200 热词）
const c200=(Math.round(perSec*10+809))*IN+Math.round(outPerSec*10)*OUT;
console.log("1000x 10s@200hw usd="+(c200*1000).toFixed(4)+" cny="+(c200*1000*RATE).toFixed(4));
