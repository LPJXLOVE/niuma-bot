import { generateText } from 'ai';
import { db, pool, schema } from '../src/db/index.js';
import { eq } from 'drizzle-orm';
import { buildModel } from '../src/models/registry.js';
import { selectorModelSettings } from '../src/lib/memory-selector.js';
import { mkdirSync, writeFileSync } from 'node:fs';
const out=`evals/results/memory-auxiliary-preflight-${new Date().toISOString().replace(/[:.]/g,'-')}`;
mkdirSync(out,{recursive:true});
const tests=[{provider:'prov_9kttrofpurxvi5no',model:'gpt-6-luna'},{provider:'prov_emnodkuzx3so514v',model:'claude-haiku-4-5-20251001'}];
const results:any[]=[];
for(const test of tests){
  const [p]=await db.select().from(schema.providers).where(eq(schema.providers.id,test.provider));
  const model=buildModel(p,test.model,null,{maxNetworkRetries:0});
  const start=Date.now();const row:any={providerId:p.id,modelId:test.model};
  try{const r=await generateText({model,system:'Return JSON only: {"ready":true}.',prompt:'Return the readiness JSON.',temperature:0,...selectorModelSettings(model),maxRetries:0,abortSignal:AbortSignal.timeout(15_000)});row.text=r.text;row.usage=r.totalUsage;row.valid=/"ready"\s*:\s*true/.test(r.text);}
  catch(error:any){row.error={name:error.name,message:error.message,statusCode:error.statusCode};}
  row.elapsedMs=Date.now()-start;results.push(row);writeFileSync(`${out}/results.json`,JSON.stringify(results,null,2));console.log(row.modelId,row.elapsedMs,row.valid??false,row.error?.message??'');
}
await pool.end();console.log(out);
