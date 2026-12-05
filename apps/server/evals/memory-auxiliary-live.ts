/** Real auto-routing probes in a disposable DB/Redis namespace. Encrypted configured credentials
 * are copied only into the disposable DB, never printed or put in result artifacts. */
import pg from 'pg';
import { Redis } from 'ioredis';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CASES, corpus } from './memory-retrieval-fixtures.js';
const originalUrl = process.env.DATABASE_URL!;
const admin = new pg.Pool({connectionString:originalUrl});
const ids = ['prov_9562hryw7336580t','prov_9kttrofpurxvi5no','prov_emnodkuzx3so514v'];
const sources=(await admin.query('select id,name,kind,base_url,api_key_enc,models from providers where id = any($1::text[])',[ids])).rows;
if(sources.length!==3) throw new Error('Need the three existing real providers');
const dbName=`openbot_auxiliary_live_${Date.now()}`;
const out=path.resolve('evals/results',`memory-auxiliary-${new Date().toISOString().replace(/[:.]/g,'-')}`);
mkdirSync(path.join(out,'calls'),{recursive:true});
const save=(file:string,data:unknown)=>writeFileSync(path.join(out,file),JSON.stringify(data,null,2));
let redisDb = -1;
for (const index of [8,9,10,11,12,13,14,15]) {
  const probe = new Redis(`redis://localhost:6380/${index}`);
  const count = await probe.dbsize(); probe.disconnect();
  if (!count) { redisDb = index; break; }
}
if (redisDb < 0) throw new Error('No empty evaluation Redis namespace; refusing to clear existing state');
const tempRedis=new Redis(`redis://localhost:6380/${redisDb}`);
await admin.query(`CREATE DATABASE ${dbName}`);
const url=new URL(originalUrl);url.pathname=`/${dbName}`;process.env.DATABASE_URL=url.toString();process.env.REDIS_URL=`redis://localhost:6380/${redisDb}`;
process.env.MEMORY_EMBEDDING_DISABLED='1';
const calls:any[]=[],results:any[]=[];let tag:any={};
const realFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
  const row:any={id:calls.length+1,tag:{...tag},request:JSON.parse(String(init?.body??'{}')),startedAt:new Date().toISOString()};calls.push(row);const started=Date.now();
  try{const response=await realFetch(input,init);row.status=response.status;try{row.response=await response.clone().json();}catch{}return response;}
  catch(error){row.error=String(error);throw error;}
  finally{row.elapsedMs=Date.now()-started;save(`calls/${String(row.id).padStart(4,'0')}.json`,row);}
};
console.log(`OUT ${out}`);
const {db,pool,schema}=await import('../src/db/index.js');
const {redis}=await import('../src/lib/redis.js');
try{
  await (await import('../src/db/migrate.js')).runMigrations();
  const {memoryAuxiliaryStatus}=await import('../src/lib/memory-auxiliary.js');
  const {selectRelevantContext}=await import('../src/lib/memory-selector.js');
  const {eq}=await import('drizzle-orm');
  const variants=[{name:'deepseek-pro-main',source:ids[0],main:'deepseek-v4-pro'},{name:'openai-without-flash',source:ids[1],main:'gpt-6-astra'},{name:'claude-without-flash',source:ids[2],main:'claude-opus-5-5'}];
  save('protocol.json',{at:new Date().toISOString(),variants:variants.map(v=>({name:v.name,main:v.main})),purpose:'Production automatic helper resolver + real SDK calls; no main-model requests. Disposable DB and a verified empty Redis namespace. Reference prices do not establish reseller actual billing.',queries:CASES.filter(c=>['synonym-finance','synonym-release','english-orion'].includes(c.id)),timeoutPerStageMs:{flash:2500,otherAutomaticAuxiliary:6000}});
  for(const [index,v] of variants.entries()){
    const source=sources.find(s=>s.id===v.source);const teamId=`team_aux_${index}`,providerId=`prov_aux_${index}`,botId=`bot_aux_${index}`,convId=`conv_aux_${index}`;
    await db.insert(schema.teams).values({id:teamId,name:v.name});
    await db.insert(schema.providers).values({id:providerId,teamId,name:source.name,kind:source.kind,baseUrl:source.base_url,apiKeyEnc:source.api_key_enc,models:source.models});
    await db.insert(schema.bots).values({id:botId,teamId,name:v.name,providerId,modelId:v.main});
    await db.insert(schema.conversations).values({id:convId,botId});
    const [bot]=await db.select().from(schema.bots).where(eq(schema.bots.id,botId));
    const before=await memoryAuxiliaryStatus(bot);
    for(const test of CASES.filter(c=>['synonym-finance','synonym-release','english-orion'].includes(c.id))){
      tag={variant:v.name,caseId:test.id};const start=Date.now(),from=calls.length;
      const selected=await selectRelevantContext({bot,conversationId:convId,runId:`parent_${index}_${test.id}`,query:test.query,overflowMemories:corpus(301),episodes:[]});
      const after=await memoryAuxiliaryStatus(bot);
      results.push({variant:v.name,main:v.main,caseId:test.id,before:before.selected,after:after.selected,cooling:after.candidates.filter(c=>c.coolingUntil),selectedIds:selected.memories.map(m=>m.id),target:test.target,pass:selected.memories.some(m=>m.id===test.target),fallback:selected.usedFallback,elapsedMs:Date.now()-start,calls:calls.slice(from).map(c=>({id:c.id,requestedModel:c.request.model,returnedModel:c.response?.model,status:c.status,error:c.error}))});
      save('results.json',results);console.log(`${v.name} ${test.id}: ${results.at(-1).pass?'PASS':'FAIL'} requested=${calls.slice(from).map(c=>c.request.model).join(',')||'none'} ${Date.now()-start}ms`);
    }
  }
  const recorded=await db.select({model:schema.runs.modelId,provider:schema.runs.providerId,input:schema.runs.inputTokens,output:schema.runs.outputTokens,usage:schema.runs.usage}).from(schema.runs);
  save('recorded-background-usage.json',recorded);
  save('summary.json',{calls:calls.length,passed:results.filter(r=>r.pass).length,total:results.length,mainModelNeverCalled:calls.every(c=>!['deepseek-v4-pro','gpt-6-astra','claude-opus-5-5'].includes(c.request.model)),returnedModels:[...new Set(calls.map(c=>c.response?.model).filter(Boolean))]});
}finally{
  globalThis.fetch=realFetch;await pool.end();await redis.flushdb();redis.disconnect();tempRedis.disconnect();
  await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);await admin.end();
  save('cleanup.json',{databaseDropped:dbName,redisDbCleared:redisDb,at:new Date().toISOString()});
}
console.log(`COMPLETE ${out}`);
