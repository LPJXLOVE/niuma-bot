import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const dirs = process.argv.slice(2).map(p => path.resolve(p));
if (!dirs.length) throw new Error('Pass retrieval evaluation result directories');
const median = (xs: number[]) => { const a = xs.filter(Number.isFinite).sort((a,b)=>a-b); return a.length ? a.length % 2 ? a[(a.length-1)/2] : (a[a.length/2-1]+a[a.length/2])/2 : null; };
const p95 = (xs: number[]) => { const a = xs.filter(Number.isFinite).sort((a,b)=>a-b); return a.length ? a[Math.ceil(a.length*.95)-1] : null; };
function tokens(calls: any[]) {
  let input=0, cached=0, output=0, estimatedUsd=0, coldNormalizedUsd=0;
  for (const c of calls) {
    const u=c.usage; if (!u) continue;
    const i=u.prompt_tokens ?? 0, hit=u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0, o=u.completion_tokens ?? 0;
    const d=new Date(c.startedAt), h=d.getUTCHours(), day=d.getUTCDay();
    const multiplier=day>=1 && day<=5 && ((h>=1&&h<4)||(h>=6&&h<10)) ? 2 : 1;
    input+=i; cached+=hit; output+=o;
    estimatedUsd+=((i-hit)*.15+hit*.003+o*.6)/1e6*multiplier;
    coldNormalizedUsd+=(i*.15+o*.6)/1e6*multiplier;
  }
  return { calls:calls.length, usageReported:calls.filter(c=>!!c.usage).length, input, cached, output, estimatedUsd, coldNormalizedUsd, errors:calls.filter(c=>c.error||c.status!==200).length, returnedModels:[...new Set(calls.map(c=>c.returnedModel).filter(Boolean))] };
}
const groups: any[]=[];
for (const dir of dirs) {
  const data=JSON.parse(readFileSync(path.join(dir,'results.json'),'utf8'));
  const calls=readdirSync(path.join(dir,'calls')).filter(f=>f.endsWith('.json')).map(f=>JSON.parse(readFileSync(path.join(dir,'calls',f),'utf8')));
  const embedding=JSON.parse(readFileSync(path.join(dir,'embedding-calls.json'),'utf8'));
  for (const mode of [...new Set(data.results.map((r:any)=>r.mode))]) {
    const rs=data.results.filter((r:any)=>r.mode===mode), positive=rs.filter((r:any)=>r.expectedId!==null), negative=rs.filter((r:any)=>r.expectedId===null);
    const cs=calls.filter(c=>c.tag.mode===mode);
    const system=(c:any)=>String(c.request.messages?.find((m:any)=>m.role==='system')?.content ?? '');
    const queryEmbed=embedding.filter((e:any)=>e.tag.stage==='query'&&e.tag.mode===mode);
    const categories=Object.fromEntries([...new Set(rs.map((r:any)=>r.category))].map(category=>{ const xs=rs.filter((r:any)=>r.category===category); return [category,{pass:xs.filter((r:any)=>r.answerPass).length,total:xs.length}]; }));
    groups.push({mode,embeddingModel:mode==='hybrid'?data.protocol.embeddingModel:null,source:dir,total:rs.length,answerPass:rs.filter((r:any)=>r.answerPass).length,
      positiveTotal:positive.length,candidateRecall:positive.filter((r:any)=>r.candidateHit).length,selectedRecall:positive.filter((r:any)=>r.selectedHit).length,
      negativeTotal:negative.length,abstentionPass:negative.filter((r:any)=>r.answerPass).length,negativeOverRecall:negative.filter((r:any)=>r.selectedIds?.length).length,
      fallbackCount:rs.filter((r:any)=>r.usedFallback).length,expansionFallbackCount:rs.filter((r:any)=>r.candidates?.expansionFallback).length,executionErrors:rs.filter((r:any)=>r.error).length,
      medianCandidates:median(rs.map((r:any)=>r.candidates?.memoryIds.length)),medianRetrievalMs:median(rs.map((r:any)=>r.retrievalMs)),medianTotalMs:median(rs.map((r:any)=>r.totalMs)),p95TotalMs:p95(rs.map((r:any)=>r.totalMs)),
      remote:tokens(cs),retrievalRemote:tokens(cs.filter(c=>!system(c).startsWith('Answer using'))),answerRemote:tokens(cs.filter(c=>system(c).startsWith('Answer using'))),
      localQueryEmbedding:queryEmbed.length?{calls:queryEmbed.length,medianMs:median(queryEmbed.map((e:any)=>e.elapsedMs)),p95Ms:p95(queryEmbed.map((e:any)=>e.elapsedMs))}:null,
      categories,failures:rs.filter((r:any)=>!r.answerPass).map((r:any)=>({caseId:r.caseId,rep:r.rep,candidateHit:r.candidateHit,selectedHit:r.selectedHit,error:r.error})),
    });
  }
}
groups.sort((a,b) => ['full','lexical','expanded','hybrid'].indexOf(a.mode) - ['full','lexical','expanded','hybrid'].indexOf(b.mode) || String(a.embeddingModel).localeCompare(String(b.embeddingModel)));
const out=dirs[0];
writeFileSync(path.join(out,'comparison.json'),JSON.stringify({generatedAt:new Date().toISOString(),groups,note:'Synthetic 24-case, repeated controlled retrieval/answer ablation. Local embedding resource cost excluded from remote API estimate; not free. Different embedding models are separate experiments.'},null,2));
const lines=['| 路径 | 正确回答 | 候选召回 / 正例 | 召回后命中 / 正例 | 检索中位 ms | 总耗时中位 ms | 远程费用估算 USD | 冷输入归一估算 USD |','|---|---:|---:|---:|---:|---:|---:|---:|',...groups.map(g=>`| ${g.mode}${g.embeddingModel?' / '+g.embeddingModel:''} | ${g.answerPass}/${g.total} | ${g.candidateRecall}/${g.positiveTotal} | ${g.selectedRecall}/${g.positiveTotal} | ${Math.round(g.medianRetrievalMs)} | ${Math.round(g.medianTotalMs)} | ${g.remote.estimatedUsd.toFixed(6)} | ${g.remote.coldNormalizedUsd.toFixed(6)} |`)];
writeFileSync(path.join(out,'comparison.md'),lines.join('\n')+'\n');
console.log(JSON.stringify(groups.map(g=>({mode:g.mode,embeddingModel:g.embeddingModel,pass:`${g.answerPass}/${g.total}`,retrievalMs:g.medianRetrievalMs,totalMs:g.medianTotalMs,remoteUsd:g.remote.estimatedUsd,calls:g.remote.calls,errors:g.executionErrors})),null,2));
