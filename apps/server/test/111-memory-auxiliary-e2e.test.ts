/** Authenticated API + PostgreSQL/Redis + real SDK against a local failure-recording model server. */
import './unit-env.js';
import assert from 'node:assert/strict';
import { before, after, describe, it } from 'node:test';
import http from 'node:http';
import { and, eq, sql } from 'drizzle-orm';
import { db, pool, schema } from '../src/db/index.js';
import { redis } from '../src/lib/redis.js';
import { selectRelevantContext } from '../src/lib/memory-selector.js';
import { Client, newTeam } from './helpers.js';
import { newId } from '../src/lib/id.js';
describe('auxiliary model routing and shared cooldown', () => {
  let c: Client, bot: typeof schema.bots.$inferSelect, providerId: string, server: http.Server, conversationId: string;
  const requests: any[] = [];
  before(async () => {
    server = http.createServer(async (req,res) => {
      const chunks=[]; for await (const chunk of req) chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks).toString()); requests.push(body);
      if (body.model==='deepseek-flash') { res.writeHead(404,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'model unavailable'}})); return; }
      const expanding=String(body.messages[0].content).startsWith('Rewrite');
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id:`chat-${requests.length}`,model:body.model,object:'chat.completion',created:1,choices:[{index:0,message:{role:'assistant',content:expanding?'{"queries":["报销"]}':'{"memoryIds":["mem_aux"],"episodeIds":[]}'},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}}));
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    ({c}=await newTeam('辅助模型路由'));
    const provider=await c.ok<any>('POST','/api/providers',{name:'Auxiliary failure recorder',kind:'openai-compatible',baseUrl:`http://127.0.0.1:${(server.address() as any).port}/v1`,apiKey:'local-only',models:['deepseek-v4-pro','deepseek-flash','gpt-5.4-mini']});
    providerId=provider.id;
    const created=await c.ok<any>('POST','/api/bots',{name:'主模型仍用 Pro',providerId,modelId:'deepseek-v4-pro'});
    [bot]=await db.select().from(schema.bots).where(eq(schema.bots.id,created.id));
    conversationId=newId('conv'); await db.insert(schema.conversations).values({id:conversationId,botId:bot.id});
  });
  after(async()=>{server?.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));redis.disconnect();await pool.end();});
  it('selects Flash, cools down its failed request, reranks with the next cheap model and exposes state across processes',async()=>{
    assert.equal((await c.ok<any>('GET',`/api/bots/${bot.id}/memory-model`)).selected.modelId,'deepseek-flash');
    const selected=await selectRelevantContext({bot,conversationId,runId:'run_aux_parent',query:'报销发票找谁处理',overflowMemories:[{id:'mem_aux',title:'报销联系人',content:'报销交给刘芳'}],episodes:[]});
    assert.deepEqual(selected.memories.map(m=>m.id),['mem_aux']);
    assert.deepEqual(requests.map(r=>r.model),['deepseek-flash','gpt-5.4-mini']);
    const status=await c.ok<any>('GET',`/api/bots/${bot.id}/memory-model`);
    assert.equal(status.selected.modelId,'gpt-5.4-mini');
    assert.ok(status.candidates.find((v:any)=>v.modelId==='deepseek-flash').coolingUntil);
    const [unchanged]=await db.select().from(schema.bots).where(eq(schema.bots.id,bot.id));
    assert.equal(unchanged.modelId,'deepseek-v4-pro');
    const recorded=await db.select().from(schema.runs).where(and(eq(schema.runs.botId,bot.id),sql`${schema.runs.usage}->>'background' = 'memory-auxiliary'`));
    assert.equal(recorded.length,1);assert.equal(recorded[0].modelId,'gpt-5.4-mini');assert.equal(recorded[0].providerId,providerId);assert.equal(recorded[0].inputTokens,100);
  });
  it('validates explicit choices and disabled mode through the API',async()=>{
    assert.equal((await c.patch(`/api/bots/${bot.id}`,{agentConfig:{memoryAuxiliaryModel:{providerId,modelId:'unregistered'}}})).status,400);
    await c.ok('PATCH',`/api/bots/${bot.id}`,{agentConfig:{memoryAuxiliaryModel:{providerId,modelId:'gpt-5.4-mini'}}});
    assert.equal((await c.ok<any>('GET',`/api/bots/${bot.id}/memory-model`)).selection,'explicit');
    await c.ok('PATCH',`/api/bots/${bot.id}`,{agentConfig:{memoryAuxiliaryEnabled:false}});
    const disabled=await c.ok<any>('GET',`/api/bots/${bot.id}/memory-model`);
    assert.equal(disabled.selected,null);assert.equal(disabled.reason,'disabled');
  });
  it('does not inherit host credentials for a configured remote provider without its own key',async()=>{
    const teamId=newId('team'),id=newId('prov');
    await db.insert(schema.teams).values({id:teamId,name:'无密钥模型不可自动选择'});
    await db.insert(schema.providers).values({id,teamId,name:'No key remote',kind:'anthropic',baseUrl:'https://api.anthropic.com/v1',models:['claude-haiku-5-5']});
    const status=await (await import('../src/lib/memory-auxiliary.js')).memoryAuxiliaryStatus({...bot,teamId,providerId:id,agentConfig:{}});
    assert.equal(status.selected,null);assert.equal(status.reason,'no-eligible-registered-model');
  });
});
